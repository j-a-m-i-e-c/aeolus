// src/__integration__/f2-d2-activation.integration.test.ts — F2-D2 through the real Express
// stack on a migrated database. Every path that changes what runs goes through the one
// activation service:
//
//   pointer coherence  after every save, enable/disable, install and delete, the pointer
//                      names the newest deployment, which is exactly what is stored, and
//                      the registered rule carries its generation;
//   ui-module          a client presenting an older generation gets 409;
//   restart            startup verifies each automation against its active deployment
//                      and fails closed, visibly, on a mismatch; enabling does too.
import { describe, it, expect, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { EventEmitter } from "node:events";
import request from "supertest";
import type { Express } from "express";
import { createTestApp, createAuthToken, cleanup } from "../__test-helpers__/index.js";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import type { AutomationEngine } from "../automations/automation-engine.js";
import type { ConditionRegistry } from "../automations/condition-registry.js";
import type { DeviceRegistry } from "../core/device-registry.js";
import type { DeploymentLimits, DeploymentStore } from "../project-deployments/deployment-store.js";
import type { ActivationService } from "../project-deployments/activation-service.js";
import { encodeProjectPackage } from "../project-package/package-codec.js";
import { PACKAGE_MEDIA_TYPE } from "../api/routes/project-package.routes.js";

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

const admin = () => `Bearer ${createAuthToken({ userId: "u-admin", username: "admin", role: "admin" })}`;
const logic = (marker: string) => ({ path: "logic/index.ts", content: `export default async function run() { return "${marker}"; }\n` });
const ui = (marker: string) => ({ path: "ui/index.tsx", content: `export default function Panel() { return "${marker}"; }\n` });
const METADATA = {
  package: { id: "com.example.water", name: "Water", version: "1.0.0" },
  requirements: { roles: [{ name: "pump", deviceType: "pump", capabilities: ["on/off"] }], connectors: [] },
};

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

describe("F2-D2 activation through the routes", () => {
  let db: DatabaseType;
  let app: Express;
  let engine: AutomationEngine;
  let deployments: DeploymentStore;
  let activation: ActivationService;
  const engines: AutomationEngine[] = [];

  /** Compose the app over `db`: a fresh installation, or the same database after a restart. */
  function boot(existing?: DatabaseType, limits?: Partial<DeploymentLimits>) {
    db = existing ?? freshInstallation();
    testDb = db;
    app = createTestApp(db, new EventEmitter(), { deploymentLimits: limits });
    engine = app.locals.engine as AutomationEngine;
    engines.push(engine);
    deployments = app.locals.deployments as DeploymentStore;
    activation = app.locals.activation as ActivationService;
    (app.locals.registry as DeviceRegistry).loadFromDb();
  }
  afterEach(() => {
    cleanup({ engines: engines.splice(0), databases: [db] });
  });

  const revisionOf = (id: string) => (db.prepare("SELECT revision FROM automation_rules WHERE id = ?").get(id) as { revision: number }).revision;
  const pointerOf = (id: string) => (db.prepare("SELECT active_deployment_id AS id FROM automation_rules WHERE id = ?").get(id) as { id: string | null } | undefined)?.id ?? null;
  const create = async (files: Array<{ path: string; content: string }>, trigger: Record<string, unknown> = { triggerType: "mqtt", triggerTopic: "sensor/tank" }) => {
    const res = await request(app).post("/api/automations").set("Authorization", admin()).send({ name: "Water", ruleType: "script", ...trigger, project: { files } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res;
  };
  const putProject = (id: string, files: Array<{ path: string; content: string }>) =>
    request(app).put(`/api/automations/${id}/project`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send({ files });
  const putRule = (id: string, body: Record<string, unknown>) =>
    request(app).put(`/api/automations/${id}`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send(body);
  const toggle = (id: string, enabled: boolean) =>
    request(app).patch(`/api/automations/${id}/toggle`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send({ enabled });
  const listed = async (id: string) => ((await request(app).get("/api/automations").set("Authorization", admin())).body as Array<Record<string, unknown>>).find((r) => r.id === id);

  /**
   * Save is immediately active: the pointer names the newest deployment, which is
   * exactly what is stored; the engine runs that generation, or nothing when stopped.
   */
  function expectActive(id: string, generation: number, state: "running" | "stopped" = "running") {
    const newest = deployments.newest(id)!;
    expect(newest.generation, "newest generation").toBe(generation);
    expect(pointerOf(id), "pointer names the newest deployment").toBe(newest.id);
    expect(newest.fingerprint, "the active deployment is what is stored").toBe(deployments.currentContent(id)!.fingerprint);
    expect(activation.status(id)).toMatchObject({ state, generation });
    expect(activation.activeGeneration(id)).toBe(generation);
    if (state === "running") expect(engine.getRule(id)?.deploymentGeneration, "registered generation").toBe(generation);
    else expect(engine.getRule(id)).toBeUndefined();
  }

  it("keeps the pointer, the stored source and the registered rule coherent through every path", async () => {
    boot();
    const created = await create([logic("v1")]);
    const id = created.body.id as string;
    expect(created.body.runtime).toMatchObject({ state: "running", generation: 1 });
    expectActive(id, 1);

    const saved = await putProject(id, [logic("v2")]);
    expect(saved.body.runtime).toMatchObject({ state: "running", generation: 2 });
    expectActive(id, 2);

    // Unchanged source and a rename change nothing deployable.
    expect((await putProject(id, [logic("v2")])).body.runtime).toMatchObject({ generation: 2 });
    expect((await putRule(id, { name: "Renamed", triggerType: "mqtt", triggerTopic: "sensor/tank" })).body.runtime).toMatchObject({ state: "running", generation: 2 });
    expectActive(id, 2);

    // A trigger change is a new deployment, and its schedule runs.
    expect((await putRule(id, { name: "Renamed", triggerType: "cron", cronExpression: "*/5 * * * *" })).body.runtime).toMatchObject({ generation: 3 });
    expectActive(id, 3);
    expect(engine.hasCronTimer(id)).toBe(true);

    // A metadata save is a new deployment, and the running rule takes its generation.
    const meta = await request(app).put(`/api/automations/${id}/package-metadata`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send(METADATA);
    expect(meta.status, JSON.stringify(meta.body)).toBe(200);
    expectActive(id, 4);
    expect(deployments.newest(id)!.origin).toBe("metadata");

    // Bindings are not deployable.
    expect((await request(app).put(`/api/automations/${id}/role-bindings`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send({ bindings: { pump: "pump-a" } })).status).toBe(200);
    expectActive(id, 4);

    // Disabling stops it on the same deployment; enabling registers that deployment again.
    expect((await toggle(id, false)).body.runtime).toMatchObject({ state: "stopped", generation: 4 });
    expectActive(id, 4, "stopped");
    expect(engine.hasCronTimer(id)).toBe(false);
    expect((await toggle(id, true)).body.runtime).toMatchObject({ state: "running", generation: 4 });
    expectActive(id, 4);

    // Lists and history report the same.
    expect(await listed(id)).toMatchObject({ activeGeneration: 4, runtime: { state: "running", generation: 4 } });
    const history = await request(app).get(`/api/automations/${id}/deployments`).set("Authorization", admin());
    expect(history.body).toMatchObject({ activeGeneration: 4, runtime: { state: "running", generation: 4 } });
    expect(history.body.deployments.filter((d: { current: boolean }) => d.current).map((d: { generation: number }) => d.generation)).toEqual([4]);

    // Deleting removes the runtime, the registration and the history together.
    expect((await request(app).delete(`/api/automations/${id}`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`)).status).toBe(200);
    expect(activation.status(id)).toBeNull();
    expect(engine.getRule(id)).toBeUndefined();
    expect(db.prepare("SELECT COUNT(*) AS n FROM project_deployments").get()).toEqual({ n: 0 });
  });

  it("makes an installation its first, active deployment, stopped until enabled", async () => {
    boot();
    const text = encodeProjectPackage({ package: METADATA.package, project: { files: [logic("installed")] }, trigger: { type: "none" }, requirements: METADATA.requirements });
    const imported = await request(app).post("/api/project-packages/library").set("Authorization", admin()).set("Content-Type", PACKAGE_MEDIA_TYPE).send(text);
    const installed = await request(app).post(`/api/project-packages/library/${imported.body.entry.id}/install`).set("Authorization", admin()).send({ trigger: { type: "none" }, bindings: { pump: "pump-a" } });
    expect(installed.status, JSON.stringify(installed.body)).toBe(201);
    const id = installed.body.automationId as string;
    expectActive(id, 1, "stopped");
    expect(deployments.newest(id)!.origin).toBe("installed");

    expect((await toggle(id, true)).body.runtime).toMatchObject({ state: "running", generation: 1 });
    expectActive(id, 1);
  });

  it("never prunes the active deployment, under any retention limit", async () => {
    boot(undefined, { perAutomationCount: 2 });
    const id = (await create([logic("v1")])).body.id as string;
    for (const marker of ["v2", "v3", "v4"]) expect((await putProject(id, [logic(marker)])).status).toBe(200);
    expect(deployments.list(id).map((d) => d.generation)).toEqual([4, 3]);
    expectActive(id, 4);
  });

  it("serves the UI of the active generation only to a client presenting that generation", async () => {
    boot();
    const id = (await create([logic("v1"), ui("panel-1")])).body.id as string;
    const module = (query = "") => request(app).get(`/api/automations/${id}/ui-module${query}`).set("Authorization", admin());

    const plain = await module();
    expect(plain.status).toBe(200);
    expect(plain.headers["x-aeolus-deployment-generation"]).toBe("1");
    expect(plain.text).toContain("panel-1");
    expect((await module("?generation=1")).status).toBe(200);

    expect((await putProject(id, [logic("v1"), ui("panel-2")])).status).toBe(200);
    const stale = await module("?generation=1");
    expect(stale.status).toBe(409);
    expect(stale.body).toEqual({ error: expect.stringMatching(/reload/), details: { reason: "generation-changed", generation: 2 } });
    expect(stale.text).not.toContain("panel");

    const current = await module("?generation=2");
    expect(current.status).toBe(200);
    expect(current.headers["x-aeolus-deployment-generation"]).toBe("2");
    expect(current.text).toContain("panel-2");

    for (const bad of ["0", "-1", "1.5", "two"]) expect((await module(`?generation=${bad}`)).status, bad).toBe(400);
  });

  it("keeps a verified script and its UI but cannot run Logic without the saved condition", async () => {
    boot();
    const install = () => (app.locals.conditionRegistry as ConditionRegistry)
      .registerCondition("water-level", v => ctx => Number(ctx.state.value) > Number(v));
    install();
    const id = (await create([logic("v1"), ui("panel")], {
      triggerType: "cron", cronExpression: "*/5 * * * *", conditionType: "water-level", conditionValue: "60",
    })).body.id as string;
    expectActive(id, 1);
    expect(engine.hasCronTimer(id)).toBe(true);
    const pointer = pointerOf(id);

    engine.dispose();
    boot(db); // the connector did not return after restart
    expect(activation.startup()).toEqual({ running: 0, notRunning: 1, stopped: 0 });
    const runtime = {
      state: "not-running", reason: "registration-failed", generation: 1, message: expect.stringMatching(/saved condition/i),
    };
    expect(await listed(id)).toMatchObject({ enabled: true, hasCondition: true, activeGeneration: 1, runtime });
    expect(engine.getRule(id)).toBeUndefined();
    expect(engine.hasCronTimer(id)).toBe(false);
    const base = `/api/automations/${id}`;
    expect((await request(app).get(`${base}/ui-module?generation=1`).set("Authorization", admin())).status).toBe(200);
    for (const body of [{ eventName: "start" }, { stateSet: { key: "level", value: 80 } }, {}]) {
      expect((await request(app).post(`${base}/fire`).set("Authorization", admin()).send(body)).status).toBe(404);
    }
    expect((await request(app).get(`${base}/state`).set("Authorization", admin())).body).toEqual({});
    expect((await toggle(id, false)).body.runtime).toMatchObject({ state: "stopped" });
    expect((await toggle(id, true)).body.runtime).toMatchObject(runtime);
    await toggle(id, false);
    install();
    expect((await toggle(id, true)).body.runtime).toMatchObject({ state: "running" });
    expectActive(id, 1);
    expect(engine.hasCronTimer(id)).toBe(true);
    expect(pointerOf(id)).toBe(pointer);
  });

  it("verifies every automation at restart and fails closed, visibly, on a mismatch; enabling does the same", async () => {
    boot();
    const good = (await create([logic("good")])).body.id as string;
    const tampered = (await create([logic("t1")])).body.id as string;
    const paused = (await create([logic("p1")])).body.id as string;
    await toggle(paused, false);
    // Stored source changed without a deployment (a direct write, a partial restore).
    for (const id of [tampered, paused]) {
      db.prepare("UPDATE automation_project_files SET content = 'export default function run() { return \"direct\"; }' WHERE automation_id = ?").run(id);
    }
    const history = db.prepare("SELECT * FROM project_deployments ORDER BY id").all();

    // Restart: a new composition over the same database.
    engine.dispose();
    boot(db);
    expect(activation.startup()).toEqual({ running: 1, notRunning: 1, stopped: 1 });
    expect(engine.listRules().map((r) => r.id)).toEqual([good]);
    expect(engine.getRule(good)?.deploymentGeneration).toBe(1);
    expect(await listed(tampered)).toMatchObject({
      activeGeneration: 1,
      runtime: { state: "not-running", reason: "projection-mismatch", generation: 1, message: expect.stringMatching(/^Active source not running/) },
    });
    expect((await request(app).get(`/api/automations/${tampered}/deployments`).set("Authorization", admin())).body.runtime).toMatchObject({ state: "not-running" });
    // Nothing was rewritten to hide the mismatch.
    expect(db.prepare("SELECT * FROM project_deployments ORDER BY id").all()).toEqual(history);

    // Enabling verifies too: no fallback to an older source.
    expect((await toggle(paused, true)).body.runtime).toMatchObject({ state: "not-running", reason: "projection-mismatch", generation: 1 });
    expect(engine.getRule(paused)).toBeUndefined();

    // A save makes the stored source a deployment again.
    expect((await putProject(tampered, [logic("t2")])).body.runtime).toMatchObject({ state: "running", generation: 2 });
    expectActive(tampered, 2);
  });
});
