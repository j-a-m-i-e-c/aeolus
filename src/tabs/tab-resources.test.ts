import { EventEmitter } from "node:events";
import Database from "better-sqlite3";
import request from "supertest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAuthToken, createTestApp } from "../__test-helpers__/app-factory.js";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import { CONFIGURATION_INVALIDATED, eventBus } from "../core/event-bus.js";
import { DataStore } from "../data-store/data-store.js";

let bus: EventEmitter;
let db: Database.Database;
let app: ReturnType<typeof createTestApp>;
vi.mock("../db/database.js", async original => ({
  ...await original<typeof import("../db/database.js")>(), getDatabase: () => db,
}));

const path = "/api/layout/resources";
const admin = () => "Bearer " + createAuthToken();
const reader = () => "Bearer " + createAuthToken({ userId: "reader", role: "user", groupId: "g" });
const empty = { deviceIds: [], projectIds: [], homeProjectIds: [], collections: [], warnings: [] };
const water = {
  deviceIds: ["tank"], projectIds: ["history"], homeProjectIds: ["history"],
  collections: [{ name: "levels", generation: 1 }],
  warnings: [{ deviceId: "tank", field: "level", seconds: 120 }],
};
const save = (resources: unknown, revision = 1, tabId = "water") =>
  request(app).put(path).set("Authorization", admin()).set("If-Match", String(revision)).send({ tabId, resources });
const read = (token = admin()) => request(app).get("/api/layout").set("Authorization", token).expect(200);

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db, migrations, { skipCheckpoint: true });
  db.exec(`
    INSERT INTO groups (id,name,created_at) VALUES ('g','Operators',1);
    INSERT INTO devices (id,name,type,last_seen) VALUES ('tank','Header tank','sensor',1);
    INSERT INTO tabs (id,name,"order",created_at) VALUES ('water','Water',0,1), ('energy','Energy',1,1);
    INSERT INTO group_tab_assignments (group_id,tab_id,permission) VALUES ('g','water','read');
    INSERT INTO automation_rules (id,name,trigger_topic,authored_unrestricted,owner_tab_id,enabled,created_at)
      VALUES ('history','History','x',0,'energy',1,1);
  `);
  bus = new EventEmitter();
  app = createTestApp(db, bus);
  db.exec("INSERT INTO ds_collections (name,created_at,updated_at) VALUES ('levels',1,1)");
});
afterEach(() => { db.close(); });

it("keeps grants, runtime owner and enabled state independent from a display home", async () => {
  expect((await read()).body.tabs[0]).not.toHaveProperty("resources");
  await save(water).expect(200, { revision: 2 });
  const layout = (await read()).body;
  expect(layout.tabs[0].resources).toEqual(water);
  expect((await read(reader())).body.tabs).toEqual([expect.objectContaining({ id: "water", resources: empty })]);
  expect(db.prepare("SELECT enabled, owner_tab_id, authored_unrestricted FROM automation_rules").get())
    .toEqual({ enabled: 1, owner_tab_id: "energy", authored_unrestricted: 0 });
  expect(db.prepare("SELECT * FROM automation_tab_assignments").all()).toEqual([]);
  expect(db.prepare("SELECT * FROM collection_tab_assignments").all()).toEqual([]);
  // Old clients can still save geometry. A forged selection on this path is ignored.
  layout.tabs[0].resources = empty;
  await request(app).put("/api/layout").set("Authorization", admin()).set("If-Match", "2")
    .send({ tabs: layout.tabs, panes: [] }).expect(200);
  expect((await read()).body.tabs[0].resources).toEqual(water);
  await request(app).put("/api/layout").set("Authorization", admin()).set("If-Match", "3")
    .send({ tabs: [], panes: [] }).expect(409);
  await save(empty, 3).expect(200);
  expect((await read()).body.tabs[0].resources).toEqual(empty);
  await save(null, 4).expect(200);
  expect((await read()).body.tabs[0]).not.toHaveProperty("resources");
});

it("includes only already readable links and drops a replacement collection", async () => {
  db.exec(`INSERT INTO panes (id,tab_id,pane_type,created_at) VALUES ('p','water','sensor-panel',1);
    INSERT INTO automation_tab_assignments VALUES ('history','water');
    INSERT INTO collection_tab_assignments VALUES ('levels','water');`);
  await save(water).expect(200);
  expect((await read(reader())).body.tabs[0].resources).toEqual(water);
  db.exec("INSERT INTO ds_config VALUES ('generation:collection:levels','2')");
  expect((await read()).body.tabs[0].resources.collections).toEqual([]);
  await save(water, 2).expect(409);
});

it("requires a current admin edit and rejects a second home atomically", async () => {
  await request(app).put(path).send({}).expect(401);
  await request(app).put(path).set("Authorization", reader()).send({}).expect(403);
  await request(app).put(path).set("Authorization", admin()).send({}).expect(428);
  await save(water).expect(200);
  await save(empty).expect(409);
  await save(water, 2, "energy").expect(409);
  await save(empty, 2, "deleted").expect(409);
  await save({ ...water, homeProjectIds: [] }, 2, "energy").expect(200);
  const demo = createTestApp(db, new EventEmitter(), { publicDemo: true });
  await request(demo).put(path).set("Authorization", admin()).set("If-Match", "3").send({ tabId: "water", resources: null }).expect(403);
  expect((await read()).body.tabs[0].resources).toEqual(water);
});

it("rejects missing, malformed or duplicate choices without consuming a revision", async () => {
  await save({ ...water, projectIds: [] }).expect(400);
  await save({ ...water, deviceIds: [] }).expect(400);
  await save({ ...water, warnings: [...water.warnings, ...water.warnings] }).expect(400);
  await save({ ...water, warnings: [{ ...water.warnings[0], seconds: 0 }] }).expect(400);
  await save({ ...water, deviceIds: ["tank", "tank"] }).expect(400);
  await save({ ...empty, deviceIds: ["unknown"] }).expect(409);
  await save({ ...empty, projectIds: ["unknown"] }).expect(409);
  await save({ ...water, collections: [...water.collections, ...water.collections] }).expect(400);
  await save({ ...water, grant: true }).expect(400);
  await save(water).expect(200);
});

it.each([
  ["device", "DELETE FROM devices WHERE id='tank'; INSERT INTO devices(id,name,type,last_seen) VALUES ('tank','New','sensor',2)"],
  ["project", "DELETE FROM automation_rules WHERE id='history'; INSERT INTO automation_rules(id,name,trigger_topic,created_at) VALUES('history','New','y',2)"],
])("rejects a stale selection after a linked %s is deleted and its id is reused", async (_, replace) => {
  await save(water).expect(200);
  db.exec(replace);
  await save(water, 2).expect(409);
  expect((await read()).body.revision).toBe(3);
});

it("refreshes connected editors after each committed unlink, with no deleted IDs", async () => {
  await save(water).expect(200);
  const revisions: unknown[] = [];
  const record = (data: { resource: string }) => {
    if (data.resource === "layout") {
      expect(db.inTransaction).toBe(false);
      revisions.push(data);
    }
  };
  bus.on(CONFIGURATION_INVALIDATED, record);
  eventBus.on(CONFIGURATION_INVALIDATED, record);
  try {
    await request(app).delete("/api/automations/history").set("Authorization", admin()).set("If-Match", "9").expect(409);
    expect(revisions).toEqual([]);
    await request(app).delete("/api/automations/history").set("Authorization", admin()).set("If-Match", "1").expect(200);
    expect(app.locals.registry.remove("tank")).toBe(true);
    new DataStore(db, bus).deleteCollection("levels");
    expect(revisions).toEqual([3, 4, 5].map(revision => ({ resource: "layout", revision })));
    expect((await read()).body.tabs[0].resources).toEqual(empty);
  } finally {
    eventBus.off(CONFIGURATION_INVALIDATED, record);
    bus.off(CONFIGURATION_INVALIDATED, record);
  }
});

it("checks a linked collection generation before returning records to a tab", async () => {
  const records = (generation: number) => request(app).get("/api/data-store/collections/levels/records")
    .query({ tabGeneration: generation }).set("Authorization", admin());
  await records(1).expect(200);
  db.exec("INSERT INTO ds_config VALUES ('generation:collection:levels','2')");
  await records(1).expect(409);
  await records(2).expect(200);
  db.exec("DELETE FROM ds_collections WHERE name='levels'");
  await records(2).expect(409);
});
