import { EventEmitter } from "node:events";
import Database from "better-sqlite3";
import request from "supertest";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { createAuthToken, createTestApp } from "../__test-helpers__/app-factory.js";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";

let db: Database.Database;
vi.mock("../db/database.js", async original => ({
  ...await original<typeof import("../db/database.js")>(), getDatabase: () => db,
}));

const path = "/api/layout/inventory";
const admin = () => "Bearer " + createAuthToken();
const reads: string[] = [];
beforeEach(() => {
  db = new Database(":memory:", { verbose: sql => reads.push(String(sql)) });
  runMigrations(db, migrations, { skipCheckpoint: true });
});
afterEach(() => { db.close(); });

it("requires a real admin and is unavailable on a public demo server", async () => {
  const app = createTestApp(db, new EventEmitter());
  await request(app).get(path).expect(401);
  for (const sessionType of ["normal", "public-demo"] as const) {
    const token = createAuthToken({ userId: "reader", role: "user", sessionType });
    await request(app).get(path).set("Authorization", "Bearer " + token).expect(403);
  }
  const demo = createTestApp(db, new EventEmitter(), { publicDemo: true });
  await request(demo).get(path).set("Authorization", admin()).expect(403);
});

it("keeps placements separate from authority and reads all devices in one batch without writing", async () => {
  db.exec(`
    INSERT INTO devices (id, name, type, state, last_seen) VALUES
      ('meter','Flow','sensor','{"private":1}',1), ('pump','Pump','switch','{}',1);
    INSERT INTO tabs (id, name, "order", created_at) VALUES ('water','Water',0,1), ('overview','Overview',1,1), ('field','Field',2,1);
    INSERT INTO automation_rules (id, name, rule_type, trigger_type, trigger_topic, script_source, enabled, authored_unrestricted, owner_tab_id, created_at) VALUES
      ('a','Control','script','mqtt','private/topic','private source',1,0,'water',1),
      ('b','History','script','cron','','private source',0,1,NULL,1);
    INSERT INTO automation_tab_assignments VALUES ('a','overview'), ('a','field');
    INSERT INTO panes (id, tab_id, pane_type, config, created_at) VALUES
      ('view','overview','automation','{"ruleId":"a"}',1), ('panel','water','sensor-panel','{}',1),
      ('field-view','field','automation','{"ruleId":"a"}',1);
    INSERT INTO automation_role_bindings VALUES ('a','backup','missing','owner',1);
    INSERT INTO automation_network_grants VALUES ('b');
    INSERT INTO collection_tab_assignments VALUES ('levels','water'), ('missing','overview');
    INSERT INTO project_apis VALUES ('api','b','private-slug','snapshot',1,1);
    INSERT INTO api_clients VALUES ('client','Meter','active','owner',1,1), ('old','Old','disabled','owner',1,1);
    INSERT INTO api_grants (id,client_id,api_id,route_id,route_fingerprint,granted_by,granted_at,revoked_at) VALUES
      ('g','client','api','route','hash','owner',1,NULL), ('g2','client','api','other','hash','owner',1,NULL),
      ('h','old','api','route','hash','owner',1,2);
    INSERT INTO project_event_subscription_decisions
      (id,subscription_id,subscriber_automation_id,alias,producer_ref,event_name,event_version,kind,digest,actor,at)
      VALUES ('approval','sub','a','new','b','updated',1,'approve',lower(hex(zeroblob(32))),'owner',1);
    INSERT INTO project_event_subscriptions
      (id,subscriber_automation_id,alias,event_name,event_version,producer_automation_id,producer_ref,status,
       approval_id,approved_digest,approved_at,approved_by,created_at,updated_at)
      VALUES ('sub','a','new','updated',1,'b','b','approved','approval',lower(hex(zeroblob(32))),1,'owner',1,1);
  `);
  const app = createTestApp(db, new EventEmitter());
  db.exec(`
    INSERT INTO ds_collections (name, created_at, updated_at) VALUES ('levels',1,1), ('archive',1,1);
    INSERT INTO ds_config VALUES ('generation:collection:levels','4');
  `);
  // Provision the test account before making the connection read-only.
  await request(app).get("/api/layout").set("Authorization", admin()).expect(200);
  db.pragma("query_only = ON");
  reads.length = 0;
  const result = await request(app).get(path).set("Authorization", admin()).expect(200).expect("Cache-Control", "no-store");
  expect(reads.filter(sql => /FROM panes/i.test(sql))).toHaveLength(1);
  expect(reads.some(sql => /FROM ds_records/i.test(sql))).toBe(false);
  expect(result.body).toEqual({
    projects: [
      { id: "a", name: "Control", enabled: true, ownerTabId: "water", unrestricted: false, tabIds: ["field", "overview"],
        trigger: "mqtt", bindings: [{ role: "backup", deviceId: "missing" }], lan: false, published: false, consumerIds: [], clientIds: [] },
      { id: "b", name: "History", enabled: false, ownerTabId: null, unrestricted: true, tabIds: [],
        trigger: "cron", bindings: [], lan: true, published: true, consumerIds: ["a"], clientIds: ["client"] },
    ],
    devices: [{ id: "meter", name: "Flow", tabIds: ["water"] }, { id: "pump", name: "Pump", tabIds: [] }],
    collections: [
      { name: "archive", generation: 1, tabIds: [] },
      { name: "levels", generation: 4, tabIds: ["water"] },
      { name: "missing", generation: null, tabIds: ["overview"] },
    ],
  });
});

it("distinguishes an empty inventory from a failed read", async () => {
  const app = createTestApp(db, new EventEmitter());
  await request(app).get(path).set("Authorization", admin()).expect(200, { projects: [], devices: [], collections: [] });
  db.exec(`
    INSERT INTO ds_collections (name, created_at, updated_at) VALUES ('levels',1,1);
    INSERT INTO ds_config VALUES ('generation:collection:levels','9007199254740993');
  `);
  await request(app).get(path).set("Authorization", admin()).expect(500);
});
