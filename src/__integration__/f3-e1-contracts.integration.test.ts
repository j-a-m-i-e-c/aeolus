// src/__integration__/f3-e1-contracts.integration.test.ts — F3-E1 declared event contracts
// behind the real routes, in a real isolated-vm sandbox, with events.emit wired as in
// src/index.ts and its broker publishes recorded.
//
//   save          contracts/events.json is validated at save time (400, nothing changes)
//                 and is part of the deployment fingerprint.
//   host checks   a declared payload is validated on the host, with its size counted in
//                 UTF-8 bytes, and strict mode refuses undeclared names. A non-strict
//                 project and a project without contracts keep the legacy behaviour.
//   eligibility   an execution of an older generation, or one still running after a
//                 disable, a restore drain or a delete, cannot emit a declared event
//                 (amendment A).
//   restore       restoring an earlier deployment restores its contracts.
import { describe, it, expect, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { EventEmitter } from "node:events";
import request from "supertest";
import type { Express } from "express";
import { createTestApp, createAuthToken, cleanup } from "../__test-helpers__/index.js";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import { DEVICE_STATE_CHANGE } from "../core/event-bus.js";
import type { AutomationEngine } from "../automations/automation-engine.js";
import type { CommandService } from "../automations/command-service.js";
import type { AutomationStateStore } from "../automations/automation-state-store.js";
import type { DeviceRegistry } from "../core/device-registry.js";
import type { ActivationService } from "../project-deployments/activation-service.js";
import type { ActionDescriptor, ActionResult, NormalizedEvent } from "../core/types.js";

vi.mock("../db/database.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../db/database.js")>();
  return { ...original, getDatabase: () => testDb };
});
let testDb: DatabaseType;

vi.mock("../logger.js", () => ({
  default: {
    info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn(),
    child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn() }),
  },
}));

let isolatedVmAvailable = true;
try {
  await import("isolated-vm");
} catch {
  isolatedVmAvailable = false;
}
const realIt = isolatedVmAvailable ? it : it.skip;

type File = { path: string; content: string };
const admin = () => `Bearer ${createAuthToken({ userId: "u-admin", username: "admin", role: "admin" })}`;
const logicFile = (body: string): File => ({ path: "logic/index.ts", content: `export default async function run() {\n${body}\n}\n` });
const tankLowSchema = { type: "object", properties: { level: { type: "number" }, note: { type: "string" } }, required: ["level"], additionalProperties: false };
const contracts = (options: { version?: number; strict?: boolean; description?: string } = {}): File => ({
  path: "contracts/events.json",
  content: JSON.stringify({
    formatVersion: 1,
    ...(options.strict !== undefined ? { strict: options.strict } : {}),
    publishes: [{ name: "tank.low", version: options.version ?? 1, ...(options.description ? { description: options.description } : {}), schema: tankLowSchema }],
  }),
});
/** Logic that emits each call in order and records every result in state "results". */
const emits = (...calls: string[]): File =>
  logicFile(`  const results = [];\n${calls.map((call) => `  results.push(events.emit(${call}));`).join("\n")}\n  state.set("results", results);`);
/** Logic that sends one held command, then emits a declared event and records the result. */
const heldThenEmit = (marker: string): File => logicFile([
  `  await devices.action("pump-a", "on", { marker: "${marker}" });`,
  `  const result = events.emit("tank.low", { level: 1 });`,
  `  state.set("late", result);`,
].join("\n"));
const event = (level: number): NormalizedEvent => ({ deviceId: "tank", deviceType: "sensor", topic: "sensor/tank", state: { level }, timestamp: Date.now() });

/** A simulated actuator: records each command and holds the next one open when asked. */
function simulatedActuator() {
  const received: string[] = [];
  const held: Array<() => void> = [];
  let holdNext = false;
  return {
    received,
    holdNext: () => { holdNext = true; },
    release: () => held.shift()?.(),
    handler: async (action: ActionDescriptor): Promise<ActionResult> => {
      const params = action.params as { actionType?: string; marker?: string };
      received.push(`${action.target}:${params.actionType}:${params.marker ?? ""}`);
      if (holdNext) {
        holdNext = false;
        await new Promise<void>((resolve) => held.push(resolve));
      }
      return { success: true, lifecycleState: "DISPATCHED" };
    },
  };
}

async function until(check: () => boolean, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const settle = () => new Promise((r) => setTimeout(r, 50));

function freshInstallation(): DatabaseType {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db, migrations, { skipCheckpoint: true });
  db.exec(`
    INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u-admin', 'admin', 'x', 'admin', 1);
    INSERT INTO devices (id, name, type, capabilities, state, integration, last_seen) VALUES
      ('pump-a', 'Bore pump', 'pump', '["on/off"]', '{}', 'mqtt', 1);
  `);
  return db;
}

describe("F3-E1 declared event contracts, behind the real routes", () => {
  let db: DatabaseType;
  let app: Express;
  let bus: EventEmitter;
  let engine: AutomationEngine;
  let activation: ActivationService;
  let stateStore: AutomationStateStore;
  let actuator: ReturnType<typeof simulatedActuator>;
  let publishes: Array<{ topic: string; payload: string }>;

  function boot() {
    db = freshInstallation();
    testDb = db;
    bus = new EventEmitter();
    app = createTestApp(db, bus, { runLogic: true });
    engine = app.locals.engine as AutomationEngine;
    activation = app.locals.activation as ActivationService;
    stateStore = app.locals.stateStore as AutomationStateStore;
    publishes = app.locals.eventPublishes as Array<{ topic: string; payload: string }>;
    (app.locals.registry as DeviceRegistry).loadFromDb();
    actuator = simulatedActuator();
    (app.locals.commandService as CommandService).registerHandler("device_action", actuator.handler);
  }

  afterEach(() => {
    for (let i = 0; i < 5; i++) actuator?.release();
    cleanup({ engines: engine ? [engine] : [], databases: db ? [db] : [] });
  });

  const revisionOf = (id: string) => (db.prepare("SELECT revision FROM automation_rules WHERE id = ?").get(id) as { revision: number }).revision;
  const createRes = (files: File[]) =>
    request(app).post("/api/automations").set("Authorization", admin())
      .send({ name: "Tank", ruleType: "script", triggerType: "mqtt", triggerTopic: "sensor/tank", project: { files } });
  const create = async (files: File[]) => {
    const res = await createRes(files);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.id as string;
  };
  const putProject = (id: string, files: File[]) =>
    request(app).put(`/api/automations/${id}/project`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send({ files });
  const toggle = (id: string, enabled: boolean) =>
    request(app).patch(`/api/automations/${id}/toggle`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send({ enabled });
  const remove = (id: string) => request(app).delete(`/api/automations/${id}`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`);
  const restore = (id: string, generation: number) =>
    request(app).post(`/api/automations/${id}/deployments/${generation}/restore`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send({});
  const executions = (id: string) => db.prepare("SELECT COUNT(*) FROM execution_history WHERE rule_id = ?").pluck().get(id) as number;
  const generations = (id: string) => db.prepare("SELECT generation FROM project_deployments WHERE automation_id = ? ORDER BY generation").pluck().all(id);
  const fire = (level: number) => bus.emit(DEVICE_STATE_CHANGE, event(level));
  /** Fire once and wait for the execution to finish. */
  async function run(id: string): Promise<void> {
    const before = executions(id);
    fire(1);
    await until(() => executions(id) === before + 1, "the execution to finish");
  }
  const envelopes = () => publishes.map((p) => JSON.parse(p.payload) as { name: string; payload: unknown });

  realIt("refuses a save with invalid contracts with 400, naming the file, and changes nothing", async () => {
    boot();
    const bad = await createRes([emits(`"tank.low", { level: 1 }`), { path: "contracts/events.json", content: "{ not json" }]);
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toContain("contracts/events.json");
    expect(db.prepare("SELECT COUNT(*) FROM automation_rules").pluck().get()).toBe(0);

    const id = await create([emits(`"tank.low", { level: 1 }`), contracts()]);
    const revision = revisionOf(id);
    for (const content of [
      JSON.stringify({ formatVersion: 1, publishes: [{ name: "Tank/Low", version: 1, schema: { type: "object" } }] }),
      JSON.stringify({ formatVersion: 1, publishes: [{ name: "tank.low", version: 1, schema: { type: "string", pattern: "^a+$" } }] }),
      JSON.stringify({ formatVersion: 1, subscribes: [{ alias: "low", event: "tank.low", version: 1, producer: "other-automation" }] }),
    ]) {
      const res = await putProject(id, [emits(`"tank.low", { level: 1 }`), { path: "contracts/events.json", content }]);
      expect(res.status, content).toBe(400);
      expect(JSON.stringify(res.body)).toContain("contracts/events.json");
    }
    expect(revisionOf(id)).toBe(revision);
    expect(generations(id)).toEqual([1]);
    expect(activation.status(id)).toMatchObject({ state: "running", generation: 1 });
  });

  realIt("makes the contracts part of the deployment: a contract change is a new generation, a description change is too", async () => {
    boot();
    const logic = emits(`"tank.low", { level: 1 }`);
    const id = await create([logic, contracts()]);
    expect((await putProject(id, [logic, contracts({ version: 2 })])).body.runtime).toMatchObject({ state: "running", generation: 2 });
    // The file is deployed content; only the contract digest ignores documentation.
    expect((await putProject(id, [logic, contracts({ version: 2, description: "Tank level is low" })])).body.runtime).toMatchObject({ generation: 3 });
    expect((await putProject(id, [logic, contracts({ version: 2, description: "Tank level is low" })])).body.runtime).toMatchObject({ generation: 3 });
    expect(generations(id)).toEqual([1, 2, 3]);
  });

  realIt("validates a declared payload on the host, counting UTF-8 bytes, and sends the validated value", async () => {
    boot();
    // 8,000 two-byte characters fit in 16 KiB; 8,200 do not, though they are 8,200 UTF-16 units.
    const id = await create([emits(
      `"tank.low", { level: 18, note: "é".repeat(8000) }`,
      `"tank.low", { level: 18, note: "é".repeat(8200) }`,
      `"tank.low", { level: "low" }`,
      `"tank.low", { level: 18, extra: true }`,
      `"tank.low", { level: 18, when: undefined }`,
    ), contracts()]);
    await run(id);
    expect(stateStore.get(id, "results")).toMatchObject([
      { published: true, declared: true, contract: { name: "tank.low", version: 1 } },
      { published: false, reason: "payload-too-large", declared: true },
      { published: false, reason: "invalid-payload", declared: true },
      { published: false, reason: "invalid-payload", declared: true },
      { published: true, declared: true },
    ]);
    expect(envelopes().map((e) => e.payload)).toEqual([{ level: 18, note: "é".repeat(8000) }, { level: 18 }]);
    expect(publishes.every((p) => p.topic === `aeolus/events/${id}/tank.low`)).toBe(true);
  });

  realIt("in strict mode refuses an undeclared name; with strict false or no contracts, keeps the legacy behaviour", async () => {
    boot();
    const logic = emits(`"tank.low", { level: 1 }`, `"pump.started", { any: "shape" }`, `"Legacy_Name", "text"`);
    const strict = await create([logic, contracts()]);
    await run(strict);
    expect(stateStore.get(strict, "results")).toMatchObject([
      { published: true, declared: true },
      { published: false, reason: "undeclared" },
      { published: false, reason: "undeclared" },
    ]);

    const lax = await create([logic, contracts({ strict: false })]);
    await run(lax);
    const laxResults = stateStore.get(lax, "results") as Array<Record<string, unknown>>;
    expect(laxResults).toMatchObject([{ published: true, declared: true }, { published: true }, { published: true }]);
    expect(laxResults[1]).not.toHaveProperty("declared");

    const legacy = await create([logic]);
    await run(legacy);
    const legacyResults = stateStore.get(legacy, "results") as Array<Record<string, unknown>>;
    expect(legacyResults).toMatchObject([{ published: true }, { published: true }, { published: true }]);
    for (const result of legacyResults) expect(result).not.toHaveProperty("declared");
    // Without contracts, the payload is not checked against anything.
    expect(envelopes().filter((_, i) => publishes[i].topic.startsWith(`aeolus/events/${legacy}/`)).map((e) => e.payload))
      .toEqual([{ level: 1 }, { any: "shape" }, "text"]);
  });

  realIt("refuses a declared emit from an execution that started on an older generation (amendment A)", async () => {
    boot();
    const id = await create([heldThenEmit("v1"), contracts({ version: 1 })]);
    actuator.holdNext();
    fire(1);
    await until(() => actuator.received.length === 1, "the held command");
    expect((await putProject(id, [heldThenEmit("v2"), contracts({ version: 2 })])).body.runtime).toMatchObject({ state: "running", generation: 2 });
    actuator.release();
    await until(() => stateStore.get(id, "late") !== undefined, "the old execution to emit");
    expect(stateStore.get(id, "late")).toMatchObject({ published: false, reason: "superseded", declared: true, contract: { version: 1 } });
    expect(publishes).toEqual([]);
    // The new generation emits under its own contract.
    await until(() => executions(id) === 1, "the old execution to finish");
    await run(id);
    expect(stateStore.get(id, "late")).toMatchObject({ published: true, contract: { version: 2 } });
    expect(publishes).toHaveLength(1);
  });

  /** An automation on generation 2 with one execution held on its command. */
  async function heldExecution(): Promise<string> {
    const id = await create([heldThenEmit("v1"), contracts()]);
    await putProject(id, [heldThenEmit("v2"), contracts({ version: 2 })]);
    actuator.holdNext();
    fire(1);
    await until(() => actuator.received.length === 1, "the held command");
    return id;
  }

  realIt("refuses a declared emit from an execution still running when its automation is disabled", async () => {
    boot();
    const id = await heldExecution();
    expect((await toggle(id, false)).body.runtime).toMatchObject({ state: "stopped" });
    actuator.release();
    await until(() => stateStore.get(id, "late") !== undefined, "the disabled execution to emit");
    expect(stateStore.get(id, "late")).toMatchObject({ published: false, reason: "disabled" });
    await until(() => executions(id) === 1, "the disabled execution to finish");
    expect(publishes).toEqual([]);
  });

  realIt("refuses a declared emit from an execution being drained by a restore", async () => {
    boot();
    const id = await heldExecution();
    const restoring = restore(id, 1).then((res) => res);
    await until(() => activation.restoring(id), "the restore to start draining");
    actuator.release();
    await until(() => stateStore.get(id, "late") !== undefined, "the draining execution to emit");
    expect(stateStore.get(id, "late")).toMatchObject({ published: false, reason: "paused" });
    expect((await restoring).status).toBe(200);
    await until(() => executions(id) === 1, "the drained execution to finish");
    expect(publishes).toEqual([]);
  });

  realIt("publishes nothing from an execution still running when its automation is deleted", async () => {
    boot();
    const id = await heldExecution();
    expect((await remove(id)).status).toBe(200);
    actuator.release();
    await until(() => executions(id) === 1, "the deleted automation's execution to finish");
    await settle();
    expect(publishes).toEqual([]);
    expect(engine.getRule(id)).toBeUndefined();
  });

  realIt("restoring an earlier deployment restores its contracts", async () => {
    boot();
    const logic = emits(`"tank.low", { level: 1 }`);
    const id = await create([logic, contracts({ version: 1 })]);
    await putProject(id, [logic, contracts({ version: 2 })]);
    await run(id);
    expect(stateStore.get(id, "results")).toMatchObject([{ published: true, contract: { version: 2 } }]);
    const res = await restore(id, 1);
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    expect(activation.status(id)).toMatchObject({ state: "running", generation: 3 });
    await run(id);
    expect(stateStore.get(id, "results")).toMatchObject([{ published: true, contract: { version: 1 } }]);
  });
});
