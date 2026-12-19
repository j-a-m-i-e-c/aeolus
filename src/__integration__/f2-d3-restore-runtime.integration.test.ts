// src/__integration__/f2-d3-restore-runtime.integration.test.ts — F2-D3 restore in a real
// isolated-vm sandbox behind the real routes, against a simulated actuator that records
// every command it receives and can hold one open.
//
//   drain        restoring an enabled automation waits for the running execution, which
//                finishes its sequence on its own version; the restored version starts
//                only then. Nothing is re-sent, nothing runs to catch up, and the trigger
//                queued or arriving during the drain is dropped.
//   held         while the restore drains, a save, a metadata change, an enable or
//                disable and a second restore are all refused with restore-in-progress.
//   timeout      a drain that runs out of time is refused visibly, and the current version
//                runs again: no paused state is left behind and no restored version starts.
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
import type { DeviceRegistry } from "../core/device-registry.js";
import type { DeploymentStore } from "../project-deployments/deployment-store.js";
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

const admin = () => `Bearer ${createAuthToken({ userId: "u-admin", username: "admin", role: "admin" })}`;
/** Logic that runs a two-step sequence on the pump, labelled with the version that sent it. */
const sequence = (version: string) => ({
  path: "logic/index.ts",
  content: `export default async function run() {\n  await devices.action("pump-a", "on", { marker: "${version}-fill" });\n  await devices.action("pump-a", "off", { marker: "${version}-stop" });\n}\n`,
});
const event = (level: number): NormalizedEvent => ({ deviceId: "tank", deviceType: "sensor", topic: "sensor/tank", state: { level }, timestamp: Date.now() });

function simulatedActuator() {
  const received: string[] = [];
  const held: Array<() => void> = [];
  let holdNext = false;
  return {
    received,
    holdNext: () => { holdNext = true; },
    release: () => held.shift()?.(),
    handler: async (action: ActionDescriptor): Promise<ActionResult> => {
      received.push(String((action.params as { marker?: string }).marker));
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

describe("F2-D3 restore at runtime, in a real isolate", () => {
  let db: DatabaseType;
  let bus: EventEmitter;
  let app: Express;
  let engine: AutomationEngine;
  let deployments: DeploymentStore;
  let activation: ActivationService;
  let actuator: ReturnType<typeof simulatedActuator>;

  function boot() {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    runMigrations(db, migrations, { skipCheckpoint: true });
    db.exec(`
      INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u-admin', 'admin', 'x', 'admin', 1);
      INSERT INTO devices (id, name, type, capabilities, state, integration, last_seen) VALUES ('pump-a', 'Bore pump', 'pump', '["on/off"]', '{}', 'mqtt', 1);
    `);
    testDb = db;
    bus = new EventEmitter();
    app = createTestApp(db, bus, { runLogic: true });
    engine = app.locals.engine as AutomationEngine;
    deployments = app.locals.deployments as DeploymentStore;
    activation = app.locals.activation as ActivationService;
    (app.locals.registry as DeviceRegistry).loadFromDb();
    actuator = simulatedActuator();
    (app.locals.commandService as CommandService).registerHandler("device_action", actuator.handler);
  }
  afterEach(() => {
    for (let i = 0; i < 5; i++) actuator?.release();
    cleanup({ engines: [engine], databases: [db] });
  });

  const revisionOf = (id: string) => (db.prepare("SELECT revision FROM automation_rules WHERE id = ?").get(id) as { revision: number }).revision;
  const create = async () => {
    const res = await request(app).post("/api/automations").set("Authorization", admin())
      .send({ name: "Water", ruleType: "script", triggerType: "mqtt", triggerTopic: "sensor/tank", project: { files: [sequence("v1")] } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.id as string;
  };
  const putProject = (id: string, files: Array<{ path: string; content: string }>) =>
    request(app).put(`/api/automations/${id}/project`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send({ files });
  const restore = (id: string, generation: number, revision: number, body: Record<string, unknown> = {}) =>
    request(app).post(`/api/automations/${id}/deployments/${generation}/restore`).set("Authorization", admin()).set("If-Match", `"${revision}"`).send(body);
  const toggle = (id: string, enabled: boolean) =>
    request(app).patch(`/api/automations/${id}/toggle`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send({ enabled });
  const executions = (id: string) => db.prepare("SELECT deployment_generation FROM execution_history WHERE rule_id = ? ORDER BY timestamp, rowid").pluck().all(id);
  const commandGenerations = (id: string) => db.prepare("SELECT deployment_generation FROM command_records WHERE rule_id = ? ORDER BY requested_at, rowid").pluck().all(id);
  const fire = (level: number) => bus.emit(DEVICE_STATE_CHANGE, event(level));

  realIt("drains the running sequence, refuses every other activation meanwhile, and starts the restored version with nothing replayed", async () => {
    boot();
    const id = await create();
    expect((await putProject(id, [sequence("v2")])).status).toBe(200);
    actuator.holdNext();
    fire(1);
    await until(() => actuator.received.length === 1, "the sequence's first command");
    // Queued behind the running execution, for version 2.
    fire(2);

    const revision = revisionOf(id);
    const restoring = restore(id, 1, revision, { note: "v2 overfills" }).then((res) => res);
    await until(() => activation.restoring(id) && activation.status(id)?.state === "paused", "the restore to start draining");
    expect(activation.status(id)).toMatchObject({ state: "paused", reason: "restoring", running: 1, generation: 2 });

    // Nothing can reactivate it while it drains.
    for (const [what, attempt] of [
      ["save", putProject(id, [sequence("v3")])],
      ["metadata", request(app).put(`/api/automations/${id}/package-metadata`).set("Authorization", admin()).set("If-Match", `"${revision}"`)
        .send({ package: { id: "com.example.water", name: "Water", version: "1.0.0" }, requirements: { roles: [], connectors: [] } })],
      ["disable", toggle(id, false)],
      ["enable", toggle(id, true)],
      ["second restore", restore(id, 1, revision)],
    ] as const) {
      const res = await attempt;
      expect(res.status, what).toBe(409);
      expect(res.body.details?.reason, what).toBe("restore-in-progress");
    }
    expect(engine.getRule(id)).toBeUndefined();
    // A trigger during the drain does not run, then or later.
    fire(3);

    actuator.release();
    const restored = await restoring;
    expect(restored.status, JSON.stringify(restored.body)).toBe(200);
    expect(restored.body).toMatchObject({ deployment: { generation: 3, origin: "restored", restoredFromGeneration: 1, note: "v2 overfills" }, runtime: { state: "running", generation: 3 } });
    await settle();
    // The running sequence finished on version 2; nothing was re-sent or caught up.
    expect(actuator.received).toEqual(["v2-fill", "v2-stop"]);
    expect(executions(id)).toEqual([2]);

    fire(4);
    await until(() => executions(id).length === 2, "the next trigger");
    expect(actuator.received).toEqual(["v2-fill", "v2-stop", "v1-fill", "v1-stop"]);
    expect(executions(id)).toEqual([2, 3]);
    expect(commandGenerations(id)).toEqual([2, 2, 3, 3]);
    expect(deployments.list(id).map((d) => d.generation)).toEqual([3, 2, 1]);
  });

  realIt("refuses a restore whose drain times out, and runs the current version again with no paused state left", async () => {
    boot();
    const id = await create();
    await putProject(id, [sequence("v2")]);
    actuator.holdNext();
    fire(1);
    await until(() => actuator.received.length === 1, "the first command");

    const refused = await restore(id, 1, revisionOf(id), { drainTimeoutMs: 50 });
    expect(refused.status).toBe(409);
    expect(refused.body.details).toMatchObject({ reason: "drain-timeout", running: 1, timeoutMs: 50, runtime: { state: "running", generation: 2 } });
    expect(refused.body.error).toMatch(/current version runs again/);
    expect(activation.status(id)).toMatchObject({ state: "running", generation: 2 });
    expect(activation.restoring(id)).toBe(false);
    expect(deployments.list(id).map((d) => d.generation)).toEqual([2, 1]);

    actuator.release();
    await until(() => executions(id).length === 1, "the held execution to finish");
    fire(2);
    await until(() => executions(id).length === 2, "the next trigger");
    expect(actuator.received).toEqual(["v2-fill", "v2-stop", "v2-fill", "v2-stop"]);
    expect(executions(id)).toEqual([2, 2]);
  });
});
