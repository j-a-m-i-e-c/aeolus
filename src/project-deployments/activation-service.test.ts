// src/project-deployments/activation-service.test.ts — the F2-D2 activation authority on a
// migrated database, with the real deployment store and a real engine whose sandbox
// records which compiled source each execution ran and finishes on demand.
//
//   reconcile  registers exactly the active deployment, with its generation, or fails
//              closed with a visible reason and no fallback to an older source.
//   startup    the same for every automation, adopting a pointer only when unambiguous,
//              and firing nothing.
//   drain      stops intake, drops queued work and waits for running executions, with an
//              explicit, clamped timeout.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { EventEmitter } from "node:events";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import { AutomationEngine } from "../automations/automation-engine.js";
import type { Sandbox } from "../automations/sandbox.js";
import { DEVICE_STATE_CHANGE } from "../core/event-bus.js";
import type { NormalizedEvent, Rule } from "../core/types.js";
import { createDeploymentStore, type DeploymentStore } from "./deployment-store.js";
import { encodeDeployment, readDeploymentContent } from "./deployment-content.js";
import {
  createActivationService,
  DEFAULT_DRAIN_TIMEOUT_MS,
  MAX_DRAIN_TIMEOUT_MS,
  RestoreInProgressError,
  type ActivationRow,
  type ActivationServiceDeps,
  type EmittingRun,
  type RegistrationExtras,
} from "./activation-service.js";

vi.mock("../logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn() },
}));

interface Row extends ActivationRow {
  name: string;
  trigger_topic: string | null;
  compiled_js: string | null;
}

/** A sandbox that records which compiled source each execution ran and finishes on demand. */
function controlledSandbox() {
  const ran: string[] = [];
  const releases: Array<() => void> = [];
  const sandbox = {
    execute: vi.fn((code: string) => {
      ran.push(code);
      return new Promise((resolve) => releases.push(() => resolve({ success: true })));
    }),
  };
  return { sandbox: sandbox as unknown as Sandbox, ran, releaseNext: () => releases.shift()?.(), pending: () => releases.length };
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
const event = (level: number): NormalizedEvent => ({ deviceId: "tank", deviceType: "sensor", topic: "sensor/tank", state: { level }, timestamp: Date.now() });

let db: DatabaseType;
let bus: EventEmitter;
let engine: AutomationEngine;
let control: ReturnType<typeof controlledSandbox>;
let deployments: DeploymentStore;

/** Build the engine rule for a stored row, as registerUiRule does for a script. */
const registerRow = (row: Row, generation: number | undefined, extras?: RegistrationExtras) => engine.register({
  id: row.id, name: row.name, topic: row.trigger_topic ?? "",
  triggerType: (row.trigger_type ?? "mqtt") as Rule["triggerType"],
  ...(row.cron_expression ? { cronExpression: row.cron_expression } : {}),
  ...(row.compiled_js ? { compiled_js: row.compiled_js } : {}),
  action: () => undefined,
  ...(generation !== undefined ? { deploymentGeneration: generation } : {}),
  ...(extras ? { activationId: extras.activationId } : {}),
} as Rule);

function service(overrides: Partial<ActivationServiceDeps<Row>> = {}) {
  return createActivationService<Row>({ db, engine, deployments, register: registerRow, now: () => 1_000, ...overrides });
}

function migrated(upTo = Infinity): DatabaseType {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  runMigrations(database, migrations.filter((m) => m.id <= upTo), { skipCheckpoint: true });
  return database;
}

/** A script automation whose stored projection is `marker`, without recording a deployment. */
function insertScript(id: string, marker: string, options: { enabled?: number; cron?: string } = {}): void {
  db.prepare(`INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, created_at, trigger_type, cron_expression, script_source, compiled_js)
    VALUES (?, ?, ?, 'script', ?, ?, ?, ?, ?, ?)`)
    .run(id, id, options.cron ? "" : "sensor/tank", options.enabled ?? 1, Date.now(), options.cron ? "cron" : "mqtt", options.cron ?? null, marker, `COMPILED_${marker}`);
  db.prepare("INSERT INTO automation_projects (automation_id, logic_entry, ui_entry, created_at, updated_at) VALUES (?, 'logic/index.ts', NULL, 1, 1)").run(id);
  db.prepare("INSERT INTO automation_project_files (automation_id, path, content, created_at, updated_at) VALUES (?, 'logic/index.ts', ?, 1, 1)").run(id, marker);
}

/** Write a new projection, as a save does, without recording a deployment. */
function writeSource(id: string, marker: string): void {
  db.prepare("UPDATE automation_rules SET script_source = ?, compiled_js = ?, revision = revision + 1 WHERE id = ?").run(marker, `COMPILED_${marker}`, id);
  db.prepare("UPDATE automation_project_files SET content = ? WHERE automation_id = ? AND path = 'logic/index.ts'").run(marker, id);
}

/** What a save route does: projection and deployment in one transaction, then reconcile. */
function save(activation: ReturnType<typeof service>, id: string, marker: string, origin: "created" | "source" = "source") {
  db.transaction(() => {
    writeSource(id, marker);
    activation.commit(id, { origin, actor: "u-admin" });
  })();
  return activation.reconcile(id);
}

function create(activation: ReturnType<typeof service>, id: string, marker: string, options: { enabled?: number; cron?: string } = {}) {
  db.transaction(() => {
    insertScript(id, marker, options);
    activation.commit(id, { origin: "created", actor: "u-admin" });
  })();
  return activation.reconcile(id);
}

/** What an execution of `id` started now would capture: the registered rule's generation and activation. */
function runOf(id: string): EmittingRun {
  const rule = engine.getRule(id);
  return {
    ...(rule?.deploymentGeneration !== undefined ? { generation: rule.deploymentGeneration } : {}),
    ...(rule?.activationId !== undefined ? { activationId: rule.activationId } : {}),
  };
}
const pointer = (id: string) => (db.prepare("SELECT active_deployment_id AS id FROM automation_rules WHERE id = ?").get(id) as { id: string | null }).id;
const deploymentRows = () => db.prepare("SELECT * FROM project_deployments ORDER BY automation_id, generation").all();
const generationOfPointer = (id: string) =>
  (db.prepare("SELECT d.generation FROM automation_rules r JOIN project_deployments d ON d.id = r.active_deployment_id WHERE r.id = ?").get(id) as { generation: number } | undefined)?.generation;

beforeEach(() => {
  db = migrated();
  bus = new EventEmitter();
  control = controlledSandbox();
  engine = new AutomationEngine(bus, { sandbox: control.sandbox });
  deployments = createDeploymentStore(db);
});
afterEach(() => {
  engine.dispose();
  vi.useRealTimers();
  db.close();
});

describe("activation service: reconcile", () => {
  it("registers the active deployment with its generation, and moves the pointer with each deployable save", () => {
    const activation = service();
    expect(create(activation, "water", "v1")).toEqual({ state: "running", generation: 1, since: 1_000 });
    expect(generationOfPointer("water")).toBe(1);
    expect(engine.getRule("water")).toMatchObject({ compiled_js: "COMPILED_v1", deploymentGeneration: 1 });

    expect(save(activation, "water", "v2")).toMatchObject({ state: "running", generation: 2 });
    expect(generationOfPointer("water")).toBe(2);
    expect(pointer("water")).toBe(deployments.newest("water")!.id);
    expect(engine.getRule("water")).toMatchObject({ compiled_js: "COMPILED_v2", deploymentGeneration: 2 });
    expect(activation.status("water")).toMatchObject({ state: "running", generation: 2 });
    expect(activation.activeGeneration("water")).toBe(2);
  });

  it("keeps the active deployment when a save changes nothing deployable", () => {
    const activation = service();
    create(activation, "water", "v1");
    const before = pointer("water");
    const result = db.transaction(() => activation.commit("water", { origin: "source", actor: "u-admin" }))();
    expect(result).toMatchObject({ created: false, generation: 1, deploymentId: before });
    expect(activation.reconcile("water")).toMatchObject({ state: "running", generation: 1 });
    expect(deploymentRows()).toHaveLength(1);
  });

  it("stops a disabled automation, keeping its generation, and forgets a deleted one", () => {
    const activation = service();
    create(activation, "water", "v1");
    db.prepare("UPDATE automation_rules SET enabled = 0 WHERE id = 'water'").run();
    expect(activation.reconcile("water")).toEqual({ state: "stopped", generation: 1, since: 1_000 });
    expect(engine.getRule("water")).toBeUndefined();

    db.prepare("DELETE FROM automation_rules WHERE id = 'water'").run();
    expect(activation.reconcile("water")).toBeNull();
    expect(activation.status("water")).toBeNull();
    expect(activation.activeGeneration("water")).toBeNull();
    expect(deploymentRows()).toEqual([]);
  });

  it("fails closed when the stored source does not match the active deployment, with no fallback to an older one", () => {
    const activation = service();
    create(activation, "water", "v1");
    save(activation, "water", "v2");
    const history = deploymentRows();
    // The projection changes without a deployment: a direct write, a partial restore.
    writeSource("water", "tampered");
    const status = activation.reconcile("water");
    expect(status).toMatchObject({ state: "not-running", reason: "projection-mismatch", generation: 2 });
    expect(status && "message" in status ? status.message : "").toMatch(/^Active source not running/);
    expect(engine.getRule("water")).toBeUndefined();
    expect(deploymentRows()).toEqual(history);
    expect(generationOfPointer("water")).toBe(2);

    // Nothing runs until the stored source is a deployment again.
    bus.emit(DEVICE_STATE_CHANGE, event(1));
    expect(control.ran).toEqual([]);
    expect(save(activation, "water", "v3")).toMatchObject({ state: "running", generation: 3 });
  });

  it("fails closed when the pointer is missing, dangling or names another automation's deployment", () => {
    const activation = service();
    create(activation, "water", "v1");
    create(activation, "other", "o1");

    db.prepare("UPDATE automation_rules SET active_deployment_id = NULL WHERE id = 'water'").run();
    expect(activation.reconcile("water")).toMatchObject({ state: "not-running", reason: "no-active-deployment", generation: null });

    db.prepare("UPDATE automation_rules SET active_deployment_id = 'gone' WHERE id = 'water'").run();
    expect(activation.reconcile("water")).toMatchObject({ state: "not-running", reason: "active-deployment-missing", generation: null });

    db.prepare("UPDATE automation_rules SET active_deployment_id = ? WHERE id = 'water'").run(pointer("other"));
    expect(activation.reconcile("water")).toMatchObject({ state: "not-running", reason: "active-deployment-missing" });
    expect(engine.getRule("water")).toBeUndefined();
    expect(engine.getRule("other")).toBeDefined();
  });

  it("reports a registration failure, with its cause, and leaves nothing registered", () => {
    create(service(), "water", "v1");
    engine.unregister("water");
    const throwing = service({ register: () => { throw new Error("compile cache unavailable"); } });
    const failed = throwing.reconcile("water");
    expect(failed).toMatchObject({ state: "not-running", reason: "registration-failed", generation: 1 });
    expect(failed && "message" in failed ? failed.message : "").toContain("compile cache unavailable");
    expect(engine.getRule("water")).toBeUndefined();

    const silent = service({ register: () => undefined });
    const unregistered = silent.reconcile("water");
    expect(unregistered).toMatchObject({ state: "not-running", reason: "registration-failed" });
    expect(unregistered && "message" in unregistered ? unregistered.message : "").toContain("The engine did not register it.");
  });

  it("reports a schedule that did not start, and runs one that did", () => {
    const activation = service();
    expect(create(activation, "nightly", "n1", { cron: "*/5 * * * *" })).toMatchObject({ state: "running", generation: 1 });
    expect(engine.hasCronTimer("nightly")).toBe(true);

    const noTimer = service({ engine: { ...pick(engine), hasCronTimer: () => false } });
    expect(noTimer.reconcile("nightly")).toMatchObject({ state: "not-running", reason: "cron-not-started", generation: 1 });
    expect(engine.getRule("nightly")).toBeUndefined();
    expect(engine.hasCronTimer("nightly")).toBe(false);
  });

  it("registers a form rule from its row, with no verification and no generation", () => {
    const activation = service();
    db.prepare("INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, created_at, action_type, action_target, action_params) VALUES ('lamp', 'lamp', 'sensor/tank', 'form', 1, 1, 'toggle', 'light/x', '{}')").run();
    expect(activation.reconcile("lamp")).toEqual({ state: "running", generation: null, since: 1_000 });
    expect(engine.getRule("lamp")?.deploymentGeneration).toBeUndefined();
    expect(db.transaction(() => activation.commit("lamp", { origin: "source", actor: "u-admin" }))()).toBeNull();
    expect(pointer("lamp")).toBeNull();
  });

  it("without deployment history (a test composition) registers what is stored, unverified", () => {
    const activation = service({ deployments: undefined });
    insertScript("water", "v1");
    expect(activation.commit("water", { origin: "created", actor: "u-admin" })).toBeNull();
    expect(activation.reconcile("water")).toEqual({ state: "running", generation: null, since: 1_000 });
    expect(engine.getRule("water")?.deploymentGeneration).toBeUndefined();
  });

  it("drops requests queued for the replaced source; the running execution finishes on its own", async () => {
    const activation = service();
    create(activation, "water", "v1");
    bus.emit(DEVICE_STATE_CHANGE, event(1));
    await tick();
    bus.emit(DEVICE_STATE_CHANGE, event(2));
    save(activation, "water", "v2");
    control.releaseNext();
    await tick();
    await tick();
    expect(control.ran).toEqual(["COMPILED_v1"]);
    expect(control.pending()).toBe(0);
    bus.emit(DEVICE_STATE_CHANGE, event(3));
    await tick();
    expect(control.ran).toEqual(["COMPILED_v1", "COMPILED_v2"]);
    control.releaseNext();
  });
});

describe("activation service: startup", () => {
  it("registers each enabled automation from its verified active deployment and fires nothing", () => {
    const first = service();
    create(first, "water", "v1");
    create(first, "paused", "p1", { enabled: 0 });
    create(first, "tampered", "t1");
    writeSource("tampered", "t-direct");
    db.prepare("INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, created_at, action_type, action_target, action_params) VALUES ('lamp', 'lamp', 'sensor/tank', 'form', 1, 1, 'toggle', 'light/x', '{}')").run();
    for (const id of ["water", "paused", "tampered", "lamp"]) engine.unregister(id);

    // A restart: a new service over the same database and engine.
    const restarted = service();
    expect(restarted.startup()).toEqual({ running: 2, notRunning: 1, stopped: 1 });
    expect(restarted.status("water")).toMatchObject({ state: "running", generation: 1 });
    expect(restarted.status("paused")).toMatchObject({ state: "stopped", generation: 1 });
    expect(restarted.status("tampered")).toMatchObject({ state: "not-running", reason: "projection-mismatch", generation: 1 });
    expect(restarted.status("lamp")).toMatchObject({ state: "running", generation: null });
    expect(engine.listRules().map((r) => r.id).sort()).toEqual(["lamp", "water"]);
    expect(control.sandbox.execute).not.toHaveBeenCalled();
  });

  it("gives an automation without a pointer one only when that is unambiguous", () => {
    const activation = service();
    // Never recorded: its baseline is what it stores now.
    insertScript("unrecorded", "u1");
    // Recorded, pointer lost, stored source is its newest deployment.
    create(activation, "matching", "m1");
    db.prepare("UPDATE automation_rules SET active_deployment_id = NULL WHERE id = 'matching'").run();
    // Recorded, pointer lost, stored source is something else: no guess.
    create(activation, "diverged", "d1");
    db.prepare("UPDATE automation_rules SET active_deployment_id = NULL WHERE id = 'diverged'").run();
    writeSource("diverged", "d-direct");
    for (const id of ["matching", "diverged"]) engine.unregister(id);

    const restarted = service();
    expect(restarted.startup()).toEqual({ running: 2, notRunning: 1, stopped: 0 });

    expect(deployments.list("unrecorded")).toEqual([expect.objectContaining({ generation: 1, origin: "baseline", createdBy: "startup" })]);
    expect(deployments.newest("unrecorded")!.fingerprint).toBe(encodeDeployment(readDeploymentContent(db, "unrecorded")!).fingerprint);
    expect(restarted.status("unrecorded")).toMatchObject({ state: "running", generation: 1 });

    expect(pointer("matching")).toBe(deployments.newest("matching")!.id);
    expect(restarted.status("matching")).toMatchObject({ state: "running", generation: 1 });

    expect(pointer("diverged")).toBeNull();
    expect(deployments.list("diverged")).toHaveLength(1);
    expect(restarted.status("diverged")).toMatchObject({ state: "not-running", reason: "no-active-deployment" });
    expect(engine.getRule("diverged")).toBeUndefined();
  });

  it("on a schema before migration 027 registers what is stored, as before D2", () => {
    engine.dispose();
    db.close();
    db = migrated(26);
    engine = new AutomationEngine(bus, { sandbox: control.sandbox });
    deployments = createDeploymentStore(db);
    insertScript("water", "v1");
    const activation = service();
    expect(activation.startup()).toEqual({ running: 1, notRunning: 0, stopped: 0 });
    expect(activation.status("water")).toMatchObject({ state: "running", generation: null });
    expect(activation.activeGenerations()).toEqual(new Map());
    expect(activation.activeGeneration("water")).toBeNull();
  });
});

describe("activation service: drain", () => {
  it("stops intake, drops queued requests, and waits for the running execution", async () => {
    const activation = service();
    create(activation, "water", "v1");
    bus.emit(DEVICE_STATE_CHANGE, event(1));
    await tick();
    bus.emit(DEVICE_STATE_CHANGE, event(2));

    const drained = activation.drain("water", 5_000);
    expect(activation.status("water")).toEqual({ state: "paused", generation: 1, reason: "draining", running: 1, since: 1_000 });
    control.releaseNext();
    await expect(drained).resolves.toEqual({ ok: true, running: 0 });
    expect(activation.status("water")).toMatchObject({ state: "paused", reason: "drained", running: 0 });
    expect(control.ran).toEqual(["COMPILED_v1"]);

    // Intake stays stopped until the next reconcile.
    bus.emit(DEVICE_STATE_CHANGE, event(3));
    await tick();
    expect(control.ran).toEqual(["COMPILED_v1"]);
    expect(activation.resume("water")).toMatchObject({ state: "running", generation: 1 });
    bus.emit(DEVICE_STATE_CHANGE, event(4));
    await tick();
    expect(control.ran).toEqual(["COMPILED_v1", "COMPILED_v1"]);
    control.releaseNext();
  });

  it("returns at once for an idle automation, and reports an unknown one", async () => {
    const activation = service();
    create(activation, "water", "v1");
    await expect(activation.drain("water")).resolves.toEqual({ ok: true, running: 0 });
    await expect(activation.drain("missing")).resolves.toEqual({ ok: false, reason: "not-found", running: 0 });
    expect(activation.status("missing")).toBeNull();
  });

  it("reports a timeout with the executions still running, and does not resume intake", async () => {
    const activation = service();
    create(activation, "water", "v1");
    bus.emit(DEVICE_STATE_CHANGE, event(1));
    await tick();
    await expect(activation.drain("water", 20)).resolves.toEqual({ ok: false, reason: "drain-timeout", running: 1, timeoutMs: 20 });
    expect(activation.status("water")).toMatchObject({ state: "paused", reason: "drain-timeout", running: 1 });
    control.releaseNext();
    await tick();
    expect(activation.status("water")).toMatchObject({ state: "paused", reason: "drain-timeout" });
    expect(engine.getRule("water")).toBeUndefined();
  });

  it("defaults to 40 s, clamps to 120 s, and treats a negative limit as none", async () => {
    const activation = service();
    create(activation, "water", "v1");
    bus.emit(DEVICE_STATE_CHANGE, event(1));
    await tick();
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const byDefault = activation.drain("water");
    await vi.advanceTimersByTimeAsync(DEFAULT_DRAIN_TIMEOUT_MS);
    await expect(byDefault).resolves.toMatchObject({ ok: false, timeoutMs: 40_000 });

    let settled = false;
    const clamped = activation.drain("water", 10 * MAX_DRAIN_TIMEOUT_MS).then((r) => { settled = true; return r; });
    await vi.advanceTimersByTimeAsync(MAX_DRAIN_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    await expect(clamped).resolves.toMatchObject({ ok: false, reason: "drain-timeout", timeoutMs: 120_000 });

    const none = activation.drain("water", -5);
    await vi.advanceTimersByTimeAsync(0);
    await expect(none).resolves.toEqual({ ok: false, reason: "drain-timeout", running: 1, timeoutMs: 0 });
    vi.useRealTimers();
    control.releaseNext();
  });
});

describe("activation service: restore lease (F2-D3)", () => {
  /** A restore as the route makes it: hold, drain, write and commit, release. */
  async function restore(activation: ReturnType<typeof service>, id: string, marker: string, options: { timeoutMs?: number; failInTransaction?: boolean } = {}) {
    const lease = activation.beginRestore(id);
    try {
      const drained = await lease.drain(options.timeoutMs);
      if (!drained.idle) return { drained, status: lease.end() };
      db.transaction(() => {
        writeSource(id, marker);
        lease.commit({ origin: "restored", actor: "u-admin", restoredFromGeneration: 1 });
        if (options.failInTransaction) throw new Error("refused inside the transaction");
      })();
      return { drained, status: lease.end() };
    } catch (error) {
      return { error, status: lease.end() };
    }
  }

  it("drains, commits the restored deployment and registers it, with nothing overlapping", async () => {
    const activation = service();
    create(activation, "water", "v1");
    save(activation, "water", "v2");
    bus.emit(DEVICE_STATE_CHANGE, event(1));
    await tick();
    const restoring = restore(activation, "water", "v1-restored");
    await tick();
    expect(activation.restoring("water")).toBe(true);
    expect(activation.status("water")).toMatchObject({ state: "paused", reason: "restoring", running: 1, generation: 2 });
    // Intake is stopped: a trigger during the drain is not run, then or later.
    bus.emit(DEVICE_STATE_CHANGE, event(2));
    control.releaseNext();
    const result = await restoring;
    expect(result.status).toMatchObject({ state: "running", generation: 3 });
    expect(activation.restoring("water")).toBe(false);
    expect(control.ran).toEqual(["COMPILED_v2"]);
    expect(deployments.newest("water")).toMatchObject({ generation: 3, origin: "restored", restoredFromGeneration: 1 });
    bus.emit(DEVICE_STATE_CHANGE, event(3));
    await tick();
    expect(control.ran).toEqual(["COMPILED_v2", "COMPILED_v1-restored"]);
    control.releaseNext();
  });

  it("refuses every other activation while it holds the automation, and registers nothing from another reconcile", async () => {
    const activation = service();
    create(activation, "water", "v1");
    save(activation, "water", "v2");
    const lease = activation.beginRestore("water");
    await lease.drain();
    expect(() => activation.beginRestore("water")).toThrow(RestoreInProgressError);
    expect(() => save(activation, "water", "concurrent")).toThrow(RestoreInProgressError);
    // The refused save rolled back: the stored source is still generation 2.
    expect(deployments.currentContent("water")!.fingerprint).toBe(deployments.newest("water")!.fingerprint);
    expect(deployments.newest("water")!.generation).toBe(2);
    await expect(activation.drain("water")).rejects.toThrow(RestoreInProgressError);
    expect(() => activation.resume("water")).toThrow(RestoreInProgressError);
    // An enable or any other path's reconcile registers nothing while held.
    expect(activation.reconcile("water")).toMatchObject({ state: "paused", reason: "restoring" });
    expect(engine.getRule("water")).toBeUndefined();
    // Other automations are not held.
    create(activation, "other", "o1");
    expect(engine.getRule("other")).toBeDefined();
    expect(lease.end()).toMatchObject({ state: "running", generation: 2 });
    expect(lease.end()).toMatchObject({ state: "running", generation: 2 });
    expect(() => save(activation, "water", "after")).not.toThrow();
  });

  it("after a drain timeout runs the current version again instead of leaving it paused", async () => {
    const activation = service();
    create(activation, "water", "v1");
    save(activation, "water", "v2");
    bus.emit(DEVICE_STATE_CHANGE, event(1));
    await tick();
    const result = await restore(activation, "water", "v1-restored", { timeoutMs: 10 });
    expect(result.drained).toEqual({ idle: false, running: 1, timeoutMs: 10 });
    expect(result.status).toMatchObject({ state: "running", generation: 2 });
    expect(engine.getRule("water")?.deploymentGeneration).toBe(2);
    expect(deployments.newest("water")!.generation).toBe(2);
    control.releaseNext();
  });

  it("after a refusal inside the transaction runs the current version again", async () => {
    const activation = service();
    create(activation, "water", "v1");
    save(activation, "water", "v2");
    const result = await restore(activation, "water", "v1-restored", { failInTransaction: true });
    expect(result.error).toBeInstanceOf(Error);
    expect(result.status).toMatchObject({ state: "running", generation: 2 });
    expect(deployments.newest("water")!.generation).toBe(2);
    expect(engine.getRule("water")).toMatchObject({ compiled_js: "COMPILED_v2", deploymentGeneration: 2 });
  });

  it("leaves the runtime untouched when released before draining, and drains nothing for a disabled automation", async () => {
    const activation = service();
    create(activation, "water", "v1");
    bus.emit(DEVICE_STATE_CHANGE, event(1));
    await tick();
    bus.emit(DEVICE_STATE_CHANGE, event(2));
    // A restore refused before its drain (a compile error, say): queued work survives.
    activation.beginRestore("water").end();
    control.releaseNext();
    await tick();
    await tick();
    expect(control.ran).toEqual(["COMPILED_v1", "COMPILED_v1"]);
    control.releaseNext();

    create(activation, "paused", "p1", { enabled: 0 });
    const lease = activation.beginRestore("paused");
    await expect(lease.drain()).resolves.toEqual({ idle: true });
    expect(lease.end()).toMatchObject({ state: "stopped" });
  });

  it("forgets an automation deleted while it was held", async () => {
    const activation = service();
    create(activation, "water", "v1");
    const lease = activation.beginRestore("water");
    await lease.drain();
    db.prepare("DELETE FROM automation_rules WHERE id = 'water'").run();
    expect(activation.reconcile("water")).toBeNull();
    expect(lease.end()).toBeNull();
    expect(activation.status("water")).toBeNull();
  });
});

describe("activation service: generations", () => {
  it("lists each script automation's active generation and none for form rules", () => {
    const activation = service();
    create(activation, "water", "v1");
    save(activation, "water", "v2");
    create(activation, "other", "o1");
    db.prepare("INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, created_at) VALUES ('lamp', 'lamp', 't', 'form', 1, 1)").run();
    expect(activation.activeGenerations()).toEqual(new Map([["water", 2], ["other", 1]]));
    expect(activation.activeGeneration("lamp")).toBeNull();
    expect(activation.activeGeneration("missing")).toBeNull();
  });
});

/** The engine methods the service uses, bound, so a test can replace one. */
function pick(e: AutomationEngine): ActivationServiceDeps<Row>["engine"] {
  return {
    unregister: (id) => e.unregister(id),
    getRule: (id) => e.getRule(id),
    hasCronTimer: (id) => e.hasCronTimer(id),
    waitForIdle: (id, ms) => e.waitForIdle(id, ms),
    runningCount: (id) => e.runningCount(id),
  };
}

describe("activation service: event contracts and emission eligibility (F3-E1)", () => {
  const contractsFile = (version: number) =>
    JSON.stringify({ formatVersion: 1, publishes: [{ name: "tank.low", version, schema: { type: "object" } }] });
  /** Write contracts/events.json into the projection, as part of a save. */
  function writeContracts(id: string, content: string): void {
    db.prepare(`INSERT INTO automation_project_files (automation_id, path, content, created_at, updated_at) VALUES (?, 'contracts/events.json', ?, 1, 1)
      ON CONFLICT(automation_id, path) DO UPDATE SET content = excluded.content`).run(id, content);
  }
  /** Records the contracts each registration received, then registers the row. */
  function recording() {
    const received: Array<{ generation: number | undefined; version: number | undefined }> = [];
    const activation = service({
      register: (row, generation, extras) => {
        received.push({ generation, version: extras.eventContracts?.publishes.get("tank.low")?.version });
        registerRow(row, generation, extras);
      },
    });
    return { activation, received };
  }

  it("registers each generation with the contracts of exactly that verified deployment", () => {
    const { activation, received } = recording();
    db.transaction(() => {
      insertScript("water", "v1");
      writeContracts("water", contractsFile(1));
      activation.commit("water", { origin: "created", actor: "u-admin" });
    })();
    activation.reconcile("water");
    db.transaction(() => {
      writeContracts("water", contractsFile(2));
      activation.commit("water", { origin: "source", actor: "u-admin" });
    })();
    // A contract-only change is deployable: it is a new generation.
    expect(activation.reconcile("water")).toMatchObject({ state: "running", generation: 2 });
    expect(received).toEqual([{ generation: 1, version: 1 }, { generation: 2, version: 2 }]);
  });

  it("registers a project without contracts with none", () => {
    const { activation, received } = recording();
    create(activation, "water", "v1");
    expect(received).toEqual([{ generation: 1, version: undefined }]);
  });

  it("fails closed when the active deployment's contracts are invalid, and registers nothing", () => {
    const { activation, received } = recording();
    // Saves validate contracts first; this is a deployment that reached storage another way.
    db.transaction(() => {
      insertScript("water", "v1");
      writeContracts("water", "{ not json");
      activation.commit("water", { origin: "created", actor: "u-admin" });
    })();
    const status = activation.reconcile("water");
    expect(status).toMatchObject({ state: "not-running", reason: "registration-failed", generation: 1 });
    expect(status && "message" in status ? status.message : "").toContain("Its event contracts are invalid: contracts/events.json is not valid JSON");
    expect(received).toEqual([]);
    expect(engine.getRule("water")).toBeUndefined();
    expect(activation.eventEmissionEligibility("water", { generation: 1 })).toEqual({ ok: false, reason: "not-running" });
  });

  it("without deployment history reads the contracts of the stored projection", () => {
    const received: Array<{ generation: number | undefined; version: number | undefined }> = [];
    const untracked = service({ deployments: undefined, register: (row, generation, extras) => {
      received.push({ generation, version: extras.eventContracts?.publishes.get("tank.low")?.version });
      registerRow(row, generation, extras);
    } });
    insertScript("water", "v1");
    writeContracts("water", contractsFile(3));
    expect(untracked.reconcile("water")).toMatchObject({ state: "running" });
    expect(received).toEqual([{ generation: undefined, version: 3 }]);
    expect(untracked.eventEmissionEligibility("water", runOf("water"))).toEqual({ ok: true });
  });

  it("allows only an execution of the active, running generation and activation", () => {
    const activation = service();
    create(activation, "water", "v1");
    const first = runOf("water");
    expect(first).toMatchObject({ generation: 1, activationId: expect.any(Number) });
    expect(activation.eventEmissionEligibility("water", first)).toEqual({ ok: true });
    save(activation, "water", "v2");
    const second = runOf("water");
    expect(activation.eventEmissionEligibility("water", second)).toEqual({ ok: true });
    // An execution that started on generation 1 and is still finishing.
    expect(activation.eventEmissionEligibility("water", first)).toEqual({ ok: false, reason: "superseded" });
    expect(activation.eventEmissionEligibility("water", {})).toEqual({ ok: false, reason: "superseded" });
    // The right generation is not enough: the run must carry the current activation.
    expect(activation.eventEmissionEligibility("water", { generation: 2 })).toEqual({ ok: false, reason: "superseded" });
    expect(activation.eventEmissionEligibility("water", { generation: 2, activationId: first.activationId! })).toEqual({ ok: false, reason: "superseded" });
    // Nor is the right activation: both must match.
    expect(activation.eventEmissionEligibility("water", { generation: 1, activationId: second.activationId! })).toEqual({ ok: false, reason: "superseded" });
  });

  it("gives every registration a new activation, even of the same generation", () => {
    const activation = service();
    create(activation, "water", "v1");
    const ids = [runOf("water").activationId];
    activation.reconcile("water");
    ids.push(runOf("water").activationId);
    activation.resume("water");
    ids.push(runOf("water").activationId);
    create(activation, "other", "o1");
    ids.push(runOf("other").activationId);
    expect(new Set(ids).size).toBe(4);
    expect(runOf("water").generation).toBe(1);
  });

  it("refuses after disable, during and after a drain, and after delete", async () => {
    const activation = service();
    create(activation, "water", "v1");
    bus.emit(DEVICE_STATE_CHANGE, event(1));
    await tick();
    const held = runOf("water");
    const drained = activation.drain("water", 5_000);
    expect(activation.eventEmissionEligibility("water", held)).toEqual({ ok: false, reason: "paused" });
    control.releaseNext();
    await drained;
    expect(activation.eventEmissionEligibility("water", held)).toEqual({ ok: false, reason: "paused" });
    activation.resume("water");
    expect(activation.eventEmissionEligibility("water", runOf("water"))).toEqual({ ok: true });
    // Resuming registers the same generation again: the run from before the drain stays refused.
    expect(activation.eventEmissionEligibility("water", held)).toEqual({ ok: false, reason: "superseded" });

    const beforeDisable = runOf("water");
    db.prepare("UPDATE automation_rules SET enabled = 0 WHERE id = 'water'").run();
    activation.reconcile("water");
    expect(activation.eventEmissionEligibility("water", beforeDisable)).toEqual({ ok: false, reason: "disabled" });

    db.prepare("UPDATE automation_rules SET enabled = 1 WHERE id = 'water'").run();
    activation.reconcile("water");
    expect(activation.eventEmissionEligibility("water", beforeDisable)).toEqual({ ok: false, reason: "superseded" });
    const fresh = runOf("water");
    expect(fresh.generation).toBe(beforeDisable.generation);
    expect(activation.eventEmissionEligibility("water", fresh)).toEqual({ ok: true });
    db.prepare("DELETE FROM automation_rules WHERE id = 'water'").run();
    // Deleted but not reconciled yet: the row is gone, so it may not emit.
    expect(activation.eventEmissionEligibility("water", fresh)).toEqual({ ok: false, reason: "not-running" });
    activation.reconcile("water");
    expect(activation.eventEmissionEligibility("water", fresh)).toEqual({ ok: false, reason: "not-running" });
    expect(activation.eventEmissionEligibility("never-existed", {})).toEqual({ ok: false, reason: "not-running" });
  });

  it("refuses while a restore lease holds the automation, and allows the restored generation after", async () => {
    const activation = service();
    create(activation, "water", "v1");
    save(activation, "water", "v2");
    const before = runOf("water");
    const lease = activation.beginRestore("water");
    expect(activation.eventEmissionEligibility("water", before)).toEqual({ ok: false, reason: "paused" });
    await lease.drain();
    db.transaction(() => {
      writeSource("water", "v1-restored");
      lease.commit({ origin: "restored", actor: "u-admin", restoredFromGeneration: 1 });
    })();
    expect(activation.eventEmissionEligibility("water", before)).toEqual({ ok: false, reason: "paused" });
    lease.end();
    expect(runOf("water").generation).toBe(3);
    expect(activation.eventEmissionEligibility("water", runOf("water"))).toEqual({ ok: true });
    expect(activation.eventEmissionEligibility("water", before)).toEqual({ ok: false, reason: "superseded" });
  });

  it("after a restore whose drain timed out, refuses the run that outlived it and allows a fresh one", async () => {
    const activation = service();
    create(activation, "water", "v1");
    save(activation, "water", "v2");
    bus.emit(DEVICE_STATE_CHANGE, event(1));
    await tick();
    const held = runOf("water");
    const lease = activation.beginRestore("water");
    expect(await lease.drain(10)).toMatchObject({ idle: false, running: 1 });
    // The restore gives up; the same generation is registered again.
    expect(lease.end()).toMatchObject({ state: "running", generation: 2 });
    expect(runOf("water").generation).toBe(held.generation);
    expect(activation.eventEmissionEligibility("water", held)).toEqual({ ok: false, reason: "superseded" });
    expect(activation.eventEmissionEligibility("water", runOf("water"))).toEqual({ ok: true });
    control.releaseNext();
  });

  it("refuses an automation left not running by a failed verification or registration", () => {
    const activation = service();
    create(activation, "water", "v1");
    const before = runOf("water");
    writeSource("water", "tampered");
    activation.reconcile("water");
    expect(activation.eventEmissionEligibility("water", before)).toEqual({ ok: false, reason: "not-running" });
    // A registration that fails after the activation id was allocated leaves none current.
    save(activation, "water", "v2");
    const throwing = service({ register: () => { throw new Error("compile cache unavailable"); } });
    throwing.reconcile("water");
    expect(throwing.eventEmissionEligibility("water", { generation: 2 })).toEqual({ ok: false, reason: "not-running" });
  });

  it("allows a rule with no generation while its activation is current", () => {
    const activation = service();
    db.prepare("INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, created_at) VALUES ('lamp', 'lamp', 't', 'form', 1, 1)").run();
    activation.reconcile("lamp");
    expect(activation.eventEmissionEligibility("lamp", runOf("lamp"))).toEqual({ ok: true });
  });
});
