// src/__integration__/f2-d0-baseline.integration.test.ts — F2-D0 design proof
// (docs/architecture/project-deployments.md). These tests change no product code: they
// pin the behaviour an F2 source rollback has to keep, and one seam D2 closed,
// through the real automation routes, the real publication and access stores, the real
// exposed router and a real isolated-vm handler sandbox.
//
//   1. A published Project API keeps serving its reviewed snapshot through source edits,
//      through removing the API from the source, and through re-saving the old source
//      (the only "rollback" that exists today). A grant revoked on the way stays revoked,
//      the snapshot row never changes, and the authoring revision never rewinds.
//   2. Re-saving an enabled automation leaves exactly one registered rule and one cron
//      timer; a restart registers it once; no command is issued or replayed.
//   3. In-flight semantics in the engine today: an execution finishes on the source it
//      started with, the next trigger runs the new source, and (the D2 seam, closed in
//      F2-D2) a request queued before the swap or before unregistering is dropped
//      instead of running the old source.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { EventEmitter } from "node:events";
import express from "express";
import request from "supertest";
import type { Express } from "express";
import { createTestApp, createAuthToken, cleanup } from "../__test-helpers__/index.js";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import { AutomationEngine } from "../automations/automation-engine.js";
import { loadUiRules } from "../api/routes/automation.routes.js";
import { compileAutomationProject, readAutomationProject } from "../automations/automation-project.js";
import { createProjectApiStore, type AuditContext, type ProjectApiStore } from "../project-api/publication-store.js";
import { createApiAccessStore, type ApiAccessStore } from "../project-api/access-store.js";
import { createExposedApiRouter } from "../project-api/exposed-router.js";
import { createRequestLimiter } from "../project-api/request-limits.js";
import { DEFAULT_API_LIMITS } from "../project-api/api-sandbox.js";
import { DEVICE_STATE_CHANGE } from "../core/event-bus.js";
import type { Sandbox } from "../automations/sandbox.js";
import type { DeviceRegistry } from "../core/device-registry.js";
import type { NormalizedEvent, Rule } from "../core/types.js";
import logger from "../logger.js";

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
// A skip is not a pass: these need the real handler sandbox.
const realIt = isolatedVmAvailable ? it : it.skip;

const admin = () => `Bearer ${createAuthToken({ userId: "u-admin", username: "admin", role: "admin" })}`;
const AUDIT: AuditContext = { actor: { userId: "u-admin", username: "admin" }, requestId: "f2-d0" };

const ROUTES = JSON.stringify({
  version: 1,
  routes: [{ id: "level", method: "GET", path: "/level", handler: "level", response: { type: "object", properties: { version: { type: "number" } }, required: ["version"], additionalProperties: false } }],
});
const LOGIC = { path: "logic/index.ts", content: "export default async function run() {}\n" };
const withApi = (version: number) => [
  LOGIC,
  { path: "api/routes.json", content: ROUTES },
  { path: "api/handlers.ts", content: `export function level() { return { version: ${version} }; }\n` },
];

function freshInstallation(): DatabaseType {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db, migrations, { skipCheckpoint: true });
  db.exec("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u-admin', 'admin', 'x', 'admin', 1)");
  return db;
}
const count = (db: DatabaseType, table: string) => (db.prepare(`SELECT COUNT(*) AS n FROM ${table}`).get() as { n: number }).n;

describe("F2-D0 baseline: what a source rollback has to keep", () => {
  let db: DatabaseType;
  let app: Express;
  let engine: AutomationEngine;
  let publications: ProjectApiStore;
  let access: ApiAccessStore;

  beforeEach(() => {
    db = freshInstallation();
    testDb = db;
    app = createTestApp(db, new EventEmitter());
    engine = app.locals.engine as AutomationEngine;
    publications = createProjectApiStore(db);
    access = createApiAccessStore(db);
  });
  afterEach(() => cleanup({ engines: [engine], databases: [db] }));

  const revisionOf = (id: string) => (db.prepare("SELECT revision FROM automation_rules WHERE id = ?").get(id) as { revision: number }).revision;
  const create = async (files: Array<{ path: string; content: string }>, trigger: Record<string, unknown> = { triggerType: "none" }) => {
    const res = await request(app).post("/api/automations").set("Authorization", admin()).send({ name: "Water", ruleType: "script", ...trigger, project: { files } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.id as string;
  };
  /** The dashboard's save: PUT /:id/project with the revision the editor holds. */
  const save = async (id: string, files: Array<{ path: string; content: string }>) => {
    const res = await request(app).put(`/api/automations/${id}/project`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send({ files });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
  };
  /** Publish what is stored now, as POST /api/project-apis/:id/publish does after review. */
  const publishCurrent = async (id: string) => {
    const stored = readAutomationProject(db, id)!;
    const compiled = await compileAutomationProject({ files: stored.files, logicEntry: stored.logicEntry, uiEntry: stored.uiEntry });
    return publications.publish(id, compiled.api!, stored.revision, compiled.api!.contentHash, AUDIT);
  };
  const exposed = () => {
    const server = express();
    server.use("/api/exposed", createExposedApiRouter({
      publications, access,
      machineAccessSuspended: () => false,
      stateFor: () => ({ get: () => undefined, getAll: () => ({}) }),
      limiter: createRequestLimiter({ perMinute: 1000, concurrentPerClient: 4 }),
      requireHttps: false,
      sandboxLimits: { ...DEFAULT_API_LIMITS, deadlineMs: 2000 },
      logger,
    }));
    return server;
  };
  const callLevel = (key: string) => request(exposed()).get("/api/exposed/v1/water-a/level").set("Authorization", `Bearer ${key}`);
  const snapshotRows = () => db.prepare("SELECT * FROM project_api_snapshots ORDER BY published_at, id").all();

  realIt("a published API serves its snapshot through edits, API removal and re-saving the old source; revocations hold and the revision never rewinds", async () => {
    const id = await create(withApi(1));
    publications.setSlug(id, "water-a", AUDIT);
    const published = await publishCurrent(id);
    const remote = access.createClient("Site B", AUDIT);
    const { key } = access.issueKey(remote.id, null, AUDIT);
    access.grant(remote.id, id, "level", AUDIT);
    expect((await callLevel(key)).body).toEqual({ version: 1 });
    const reviewed = snapshotRows();
    const revisions = [revisionOf(id)];

    // An edit to the handler does not reach callers.
    await save(id, withApi(2));
    revisions.push(revisionOf(id));
    expect((await callLevel(key)).body).toEqual({ version: 1 });

    // Removing the API from the source does not withdraw the reviewed one.
    await save(id, [LOGIC]);
    revisions.push(revisionOf(id));
    expect((await callLevel(key)).body).toEqual({ version: 1 });

    // The grant is revoked; then the original source is saved again, as a manual
    // rollback would be today. Nothing comes back.
    expect(access.revokeGrant(remote.id, id, "level", AUDIT)).toBe(true);
    expect((await callLevel(key)).status).toBe(404);
    await save(id, withApi(1));
    revisions.push(revisionOf(id));
    expect((await callLevel(key)).status).toBe(404);
    expect(db.prepare("SELECT COUNT(*) AS n FROM api_grants WHERE revoked_at IS NULL").get()).toEqual({ n: 0 });

    // The approval is exactly what was reviewed, and nothing moved it.
    expect(publications.get(id)!.publishedSnapshotId).toBe(published.id);
    expect(snapshotRows()).toEqual(reviewed);
    // The authoring counter only ever moves forward, even back to identical content.
    expect(revisions).toEqual([1, 2, 3, 4]);

    // Publishing the restored source again is a new approval of a new snapshot, and
    // still restores no grant; only a new grant serves the caller again.
    const republished = await publishCurrent(id);
    expect(republished.id).not.toBe(published.id);
    expect(snapshotRows()).toHaveLength(2);
    expect((await callLevel(key)).status).toBe(404);
    access.grant(remote.id, id, "level", AUDIT);
    expect((await callLevel(key)).body).toEqual({ version: 1 });
  });

  it("re-saving an enabled cron automation keeps one rule and one timer; a restart registers it once and replays no command", async () => {
    const id = await create([LOGIC], { triggerType: "cron", cronExpression: "*/5 * * * *" });
    const timers = (e: AutomationEngine) => (e as unknown as { cronTimerManager: { size: number; has(id: string): boolean } }).cronTimerManager;
    for (let n = 0; n < 3; n += 1) await save(id, [{ ...LOGIC, content: `export default async function run() { return "edit ${n}"; }\n` }]);
    expect(engine.listRules().map((rule) => rule.id)).toEqual([id]);
    expect(timers(engine).size).toBe(1);
    expect(engine.getRule(id)!.compiled_js).toContain("edit 2");

    const restarted = new AutomationEngine(new EventEmitter(), { commandService: app.locals.commandService } as never);
    try {
      loadUiRules(restarted, db, app.locals.registry as DeviceRegistry, app.locals.commandService, app.locals.conditionRegistry);
      expect(restarted.listRules().map((rule) => rule.id)).toEqual([id]);
      expect(timers(restarted).size).toBe(1);
      // The restart runs the last saved source; it did not fire to catch up.
      expect(restarted.getRule(id)!.compiled_js).toContain("edit 2");
      expect(count(db, "command_records")).toBe(0);
      expect(count(db, "execution_history")).toBe(0);
    } finally {
      restarted.dispose();
    }
  });
});

describe("F2-D0 baseline: executions across a source swap (engine)", () => {
  /** A sandbox that records which source each execution ran and finishes on demand. */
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
  const rule = (code: string): Rule => ({
    id: "water", name: "Water", topic: "sensor/tank", triggerType: "mqtt", compiled_js: code,
    action: () => undefined,
  } as Rule);
  const tick = () => new Promise((resolve) => setTimeout(resolve, 0));
  const event = (level: number): NormalizedEvent => ({ deviceId: "tank", deviceType: "sensor", topic: "sensor/tank", state: { level }, timestamp: Date.now() });

  let bus: EventEmitter;
  let engine: AutomationEngine;
  let control: ReturnType<typeof controlledSandbox>;
  beforeEach(() => {
    bus = new EventEmitter();
    control = controlledSandbox();
    engine = new AutomationEngine(bus, { sandbox: control.sandbox });
  });
  afterEach(() => engine.dispose());

  /** What PUT /:id/project does after its commit. */
  const swap = (code: string) => { engine.unregister("water"); engine.register(rule(code)); };

  it("an execution finishes on the source it started with; the next trigger runs the new source", async () => {
    engine.register(rule("SOURCE_N"));
    bus.emit(DEVICE_STATE_CHANGE, event(1));
    await tick();
    expect(control.ran).toEqual(["SOURCE_N"]);
    swap("SOURCE_M");
    // A trigger after the swap waits behind the active one, on the new source.
    bus.emit(DEVICE_STATE_CHANGE, event(2));
    control.releaseNext();
    await tick();
    await tick();
    expect(control.ran).toEqual(["SOURCE_N", "SOURCE_M"]);
    control.releaseNext();
    await tick();
  });

  it("seam D2 closed: a request queued before the swap, or before unregistering, is dropped instead of running the old source", async () => {
    engine.register(rule("SOURCE_N"));
    bus.emit(DEVICE_STATE_CHANGE, event(1));
    await tick();
    // Queued behind the active execution, holding the rule object for N.
    bus.emit(DEVICE_STATE_CHANGE, event(2));
    swap("SOURCE_M");
    // The running execution finishes on N; the queued N request is dropped, not replayed.
    control.releaseNext();
    await tick();
    await tick();
    expect(control.ran).toEqual(["SOURCE_N"]);
    expect(control.pending()).toBe(0);

    // The same after disabling: unregistering drops queued work.
    bus.emit(DEVICE_STATE_CHANGE, event(3));
    await tick();
    expect(control.ran).toEqual(["SOURCE_N", "SOURCE_M"]);
    bus.emit(DEVICE_STATE_CHANGE, event(4));
    engine.unregister("water");
    control.releaseNext();
    await tick();
    await tick();
    expect(control.ran).toEqual(["SOURCE_N", "SOURCE_M"]);
    expect(engine.getRule("water")).toBeUndefined();
    expect(control.pending()).toBe(0);
  });
});
