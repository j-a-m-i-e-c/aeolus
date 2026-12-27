// Exercise the real router, permissions, SQLite transactions and state cache together.
import { EventEmitter } from "node:events";
import Database from "better-sqlite3";
import request from "supertest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAuthToken, createTestApp } from "../../__test-helpers__/app-factory.js";
import type { AutomationEngine } from "../../automations/automation-engine.js";
import type { AutomationStateStore } from "../../automations/automation-state-store.js";
import type { ActivationService } from "../../project-deployments/activation-service.js";
import { eventBus, AUTOMATION_STATE_CHANGE, CONFIGURATION_INVALIDATED } from "../../core/event-bus.js";
import { runMigrations } from "../../db/migration-runner.js";
import { migrations } from "../../db/migrations/index.js";

let db: Database.Database;
let app: ReturnType<typeof createTestApp>;
let state: AutomationStateStore;
let activation: ActivationService;
const path = "/api/automations/pump";
const admin = () => "Bearer " + createAuthToken();
const writer = () => "Bearer " + createAuthToken({ userId: "operator", role: "user", groupId: "crew" });
vi.mock("../../db/database.js", async original => ({
  ...await original<typeof import("../../db/database.js")>(), getDatabase: () => db,
}));

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db, migrations, { skipCheckpoint: true });
  db.exec(`
    INSERT INTO groups (id, name, created_at) VALUES ('crew','Operators',1);
    INSERT INTO tabs (id, name, "order", created_at) VALUES ('water','Water',0,1), ('shed','Shed',1,1);
    INSERT INTO group_tab_assignments (group_id,tab_id,permission) VALUES ('crew','water','write');
    INSERT INTO automation_rules (id, name, trigger_topic, owner_tab_id, authored_unrestricted, created_at)
      VALUES ('pump','Pump','flow','water',0,1);
    INSERT INTO automation_tab_assignments VALUES ('pump','shed');
    INSERT INTO tab_resource_sets VALUES ('water');
    INSERT INTO tab_resource_projects VALUES ('water','pump',1);
  `);
  app = createTestApp(db, new EventEmitter());
  state = app.locals.stateStore;
  activation = app.locals.activation;
});
afterEach(() => {
  vi.restoreAllMocks();
  db.close();
});

it("keeps a failed delete silent and publishes the owner and pane tombstone only after retiring state", async () => {
  state.set("pump", "speed", 4);
  const seen: unknown[] = [];
  const observe = (event: unknown) => seen.push({ event, transaction: db.inTransaction, state: state.getAll("pump") });
  eventBus.on(CONFIGURATION_INVALIDATED, observe);
  try {
    const remove = (revision: string) => request(app).delete(path).set("Authorization", writer())
      .set("If-Match", revision).set("X-Aeolus-Mutation-Id", "edit-7");
    await remove("2").expect(409);
    expect(state.getAll("pump")).toEqual({ speed: 4 });
    expect(seen).toEqual([]);
    await remove('"1"').expect(200, { success: true });
    expect(seen).toEqual([
      { transaction: false, state: {}, event: { resource: "layout", revision: 2 } },
      { transaction: false, state: {}, event: {
        resource: "automation", id: "pump", revision: null, deleted: true,
        tabIds: ["shed", "water"], mutationId: "edit-7",
      } },
    ]);
    expect(state.set("pump", "speed", 5)).toBe(false);
    expect(db.prepare("SELECT * FROM automation_state").all()).toEqual([]);
  } finally {
    eventBus.off(CONFIGURATION_INVALIDATED, observe);
  }
});

it("checks authoring authority before revision and restore conflicts before an enable header", async () => {
  db.exec("UPDATE automation_rules SET authored_unrestricted = 1 WHERE id = 'pump'");
  await request(app).delete(path).set("Authorization", writer()).expect(403);
  const toggle = (enabled: boolean) => request(app).patch(path + "/toggle").set("Authorization", admin())
    .set("If-Match", "invalid").send({ enabled });
  const lease = activation.beginRestore("pump");
  try {
    const response = await toggle(true).expect(409);
    expect(response.body.details).toEqual({ reason: "restore-in-progress" });
  } finally {
    lease.end();
  }
  await toggle(true).expect(400);
  await toggle(false).expect(200);
  expect(db.prepare("SELECT enabled, revision FROM automation_rules").get()).toEqual({ enabled: 0, revision: 1 });
});

it("commits one state change before both dispatches, including a failed run and a repeated value", async () => {
  const engine: AutomationEngine = app.locals.engine;
  engine.register({ id: "pump", topic: "flow", action: () => {} });
  const seen: unknown[] = [];
  const observe = (event: unknown) => seen.push(event);
  const fire = vi.spyOn(engine, "fire").mockImplementation(async (_id, context) => {
    seen.push({ context, state: state.getAll("pump") });
    return { executionId: "run", success: false, commandResults: [], failureReason: "stopped", historyRecorded: false, dataWriteFailed: true };
  });
  eventBus.on(AUTOMATION_STATE_CHANGE, observe);
  try {
    const payload = { stateSet: { key: "mode", value: null }, eventName: "manual", context: { topic: "other" } };
    for (let i = 0; i < 2; i++) {
      await request(app).post(path + "/fire").set("Authorization", writer()).send(payload).expect(200, {
        success: false, ruleId: "pump", executionId: "run", failureReason: "stopped", historyRecorded: false, dataWriteFailed: true,
      });
    }
    const dispatch = { context: {
      topic: "ui/pump/state-set", deviceId: "ui-pump", state: payload.stateSet, timestamp: expect.any(Number),
    }, state: { mode: null } };
    expect(seen).toEqual([{ ruleId: "pump", ...payload.stateSet }, dispatch, dispatch]);
    expect(fire).toHaveBeenCalledTimes(2);
  } finally {
    eventBus.off(AUTOMATION_STATE_CHANGE, observe);
  }
});
