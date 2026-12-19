// src/__integration__/f2-d2-runtime.integration.test.ts — F2-D2 in a real isolated-vm
// sandbox behind the real routes, against a simulated actuator that records every command
// it receives and can hold one open.
//
//   no replay       a trigger queued behind a running execution is dropped when the
//                   source is replaced, disabled or deleted; the actuator never receives
//                   it, and a restart sends nothing.
//   evidence        executions and commands record the generation they ran.
//   F2-T1 / F2-T2   an execution still running when its automation is deleted is refused
//                   every later action and state write.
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

const admin = () => `Bearer ${createAuthToken({ userId: "u-admin", username: "admin", role: "admin" })}`;
const logicFile = (body: string) => ({ path: "logic/index.ts", content: `export default async function run() {\n${body}\n}\n` });
/** Logic that sends one command to the pump, labelled with the source that sent it. */
const pumpOn = (marker: string) => logicFile(`  await devices.action("pump-a", "on", { marker: "${marker}" });`);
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

/** Poll until `check` holds, or fail after `ms`. */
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

describe("F2-D2 at runtime, in a real isolate", () => {
  let db: DatabaseType;
  let bus: EventEmitter;
  let app: Express;
  let engine: AutomationEngine;
  let activation: ActivationService;
  let stateStore: AutomationStateStore;
  let actuator: ReturnType<typeof simulatedActuator>;
  let published: string[];
  const engines: AutomationEngine[] = [];

  /** Compose the app over `db` with real Logic execution; the same actuator survives a restart. */
  function boot(existing?: DatabaseType) {
    db = existing ?? freshInstallation();
    testDb = db;
    bus = new EventEmitter();
    app = createTestApp(db, bus, { runLogic: true });
    engine = app.locals.engine as AutomationEngine;
    engines.push(engine);
    activation = app.locals.activation as ActivationService;
    stateStore = app.locals.stateStore as AutomationStateStore;
    (app.locals.registry as DeviceRegistry).loadFromDb();
    const commands = app.locals.commandService as CommandService;
    actuator ??= simulatedActuator();
    published ??= [];
    commands.registerHandler("device_action", actuator.handler);
    commands.registerHandler("publish", (action) => { published.push(action.target); });
  }
  afterEach(() => {
    for (let i = 0; i < 5; i++) actuator?.release();
    cleanup({ engines: engines.splice(0), databases: [db] });
    actuator = undefined as unknown as ReturnType<typeof simulatedActuator>;
    published = undefined as unknown as string[];
  });

  const revisionOf = (id: string) => (db.prepare("SELECT revision FROM automation_rules WHERE id = ?").get(id) as { revision: number }).revision;
  const create = async (files: Array<{ path: string; content: string }>) => {
    const res = await request(app).post("/api/automations").set("Authorization", admin()).send({ name: "Water", ruleType: "script", triggerType: "mqtt", triggerTopic: "sensor/tank", project: { files } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.id as string;
  };
  const putProject = (id: string, files: Array<{ path: string; content: string }>) =>
    request(app).put(`/api/automations/${id}/project`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send({ files });
  const toggle = (id: string, enabled: boolean) =>
    request(app).patch(`/api/automations/${id}/toggle`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send({ enabled });
  const remove = (id: string) => request(app).delete(`/api/automations/${id}`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`);
  const executions = (id: string) => db.prepare("SELECT deployment_generation AS generation, success FROM execution_history WHERE rule_id = ? ORDER BY timestamp, rowid").all(id) as Array<{ generation: number | null; success: number }>;
  const commandGenerations = (id: string) => db.prepare("SELECT deployment_generation FROM command_records WHERE rule_id = ? ORDER BY requested_at, rowid").pluck().all(id);
  const fire = (level: number) => bus.emit(DEVICE_STATE_CHANGE, event(level));

  realIt("drops the trigger queued behind a running execution when the source is replaced, records each generation, and replays nothing at restart", async () => {
    boot();
    const id = await create([pumpOn("v1")]);
    actuator.holdNext();
    fire(1);
    await until(() => actuator.received.length === 1, "the first command");
    // Queued behind the running execution, for source v1.
    fire(2);
    expect((await putProject(id, [pumpOn("v2")])).body.runtime).toMatchObject({ state: "running", generation: 2 });

    actuator.release();
    await until(() => executions(id).length === 1, "the first execution to finish");
    await settle();
    expect(actuator.received).toEqual(["pump-a:on:v1"]);

    fire(3);
    await until(() => executions(id).length === 2, "the next trigger to run");
    expect(actuator.received).toEqual(["pump-a:on:v1", "pump-a:on:v2"]);
    expect(executions(id)).toEqual([{ generation: 1, success: 1 }, { generation: 2, success: 1 }]);
    expect(commandGenerations(id)).toEqual([1, 2]);

    // Restart: startup registers generation 2 and sends nothing.
    engine.dispose();
    boot(db);
    expect(activation.startup()).toEqual({ running: 1, notRunning: 0, stopped: 0 });
    await settle();
    expect(actuator.received).toEqual(["pump-a:on:v1", "pump-a:on:v2"]);
    expect(executions(id)).toHaveLength(2);
    expect(commandGenerations(id)).toEqual([1, 2]);
    fire(4);
    await until(() => executions(id).length === 3, "a trigger after the restart");
    expect(actuator.received.at(-1)).toBe("pump-a:on:v2");
    expect(executions(id).at(-1)).toEqual({ generation: 2, success: 1 });
  });

  realIt("drops the queued trigger when the automation is disabled or deleted", async () => {
    boot();
    const id = await create([pumpOn("v1")]);

    actuator.holdNext();
    fire(1);
    await until(() => actuator.received.length === 1, "the first command");
    fire(2);
    expect((await toggle(id, false)).body.runtime).toMatchObject({ state: "stopped" });
    actuator.release();
    await until(() => executions(id).length === 1, "the running execution to finish");
    await settle();
    expect(actuator.received).toEqual(["pump-a:on:v1"]);

    expect((await toggle(id, true)).body.runtime).toMatchObject({ state: "running", generation: 1 });
    actuator.holdNext();
    fire(3);
    await until(() => actuator.received.length === 2, "the command after enabling");
    fire(4);
    expect((await remove(id)).status).toBe(200);
    actuator.release();
    await settle();
    expect(actuator.received).toEqual(["pump-a:on:v1", "pump-a:on:v1"]);
    expect(engine.getRule(id)).toBeUndefined();
  });

  realIt("refuses every action and state write of an execution still running when its automation is deleted (F2-T1, F2-T2)", async () => {
    boot();
    const id = await create([logicFile([
      `  state.set("before", 1);`,
      `  await devices.action("pump-a", "on", { marker: "first" });`,
      `  state.set("after", 2);`,
      `  mqtt.publish("garden/valve", "open");`,
      `  await devices.action("pump-a", "off", { marker: "second" });`,
    ].join("\n"))]);
    actuator.holdNext();
    fire(1);
    await until(() => actuator.received.length === 1, "the first command");
    expect(stateStore.get(id, "before")).toBe(1);

    expect((await remove(id)).status).toBe(200);
    actuator.release();
    await until(() => executions(id).length === 1, "the deleted automation's execution to finish");
    await settle();

    // Only the command sent before the delete reached the actuator.
    expect(actuator.received).toEqual(["pump-a:on:first"]);
    expect(published).toEqual([]);
    // Its state went with it, and the running execution could not write it back.
    expect(db.prepare("SELECT key FROM automation_state WHERE rule_id = ?").pluck().all(id)).toEqual([]);
    expect(stateStore.getAll(id)).toEqual({});
    expect(executions(id)).toEqual([{ generation: 1, success: 0 }]);
  });
});
