import { EventEmitter } from "node:events";
import type { Database } from "better-sqlite3";
import { afterEach, beforeEach, expect, it } from "vitest";
import { createTestDatabase } from "../__test-helpers__/database-factory.js";
import { DataStore } from "../data-store/data-store.js";
import { initSchema } from "../db/database.js";
import { readTabResources, replaceTabResources, type TabResourcesConfig } from "./tab-resource-store.js";

let db: Database;
const empty: TabResourcesConfig = { deviceIds: [], projectIds: [], homeProjectIds: [], collections: [], warnings: [] };
const home = {
  ...empty, deviceIds: ["tank"], projectIds: ["report"], homeProjectIds: ["report"],
  warnings: [{ deviceId: "tank", field: "level", seconds: 60 }],
};
const insertResources = `
  INSERT INTO devices (id, name, type, last_seen) VALUES ('tank','Tank','sensor',1);
  INSERT INTO automation_rules (id, name, trigger_topic, owner_tab_id, created_at) VALUES ('report','Report','','water',1);
`;

beforeEach(() => {
  db = createTestDatabase();
  db.exec(`INSERT INTO tabs (id, name, "order", created_at) VALUES ('water','Water',0,1), ('overview','Overview',1,1)`);
  db.exec(insertResources);
});
afterEach(() => { db.close(); });

it("distinguishes a configured empty tab from an unconfigured tab and keeps display choices independent", () => {
  expect(readTabResources(db).size).toBe(0);
  replaceTabResources(db, "water", empty);
  expect(readTabResources(db)).toEqual(new Map([["water", empty]]));
  const secondary = { ...home, homeProjectIds: [], warnings: [{ ...home.warnings[0]!, seconds: 5 }] };
  replaceTabResources(db, "water", secondary);
  replaceTabResources(db, "overview", home);
  initSchema(db);
  expect(readTabResources(db)).toEqual(new Map([["overview", home], ["water", secondary]]));
  expect(db.prepare("SELECT owner_tab_id, authored_unrestricted FROM automation_rules").get())
    .toEqual({ owner_tab_id: "water", authored_unrestricted: 0 });
  expect(db.prepare("SELECT * FROM automation_tab_assignments").all()).toEqual([]);
  replaceTabResources(db, "water", null);
  expect(readTabResources(db)).toEqual(new Map([["overview", home]]));
});

it("rolls back the entire replacement on conflicts, invalid links and outer transaction failures", () => {
  replaceTabResources(db, "water", home);
  replaceTabResources(db, "overview", empty);
  const before = readTabResources(db);
  for (const invalid of [
    home, { ...empty, homeProjectIds: ["report"] }, { ...empty, projectIds: ["missing"] },
    { ...empty, deviceIds: ["missing"] }, { ...empty, warnings: home.warnings },
    { ...empty, collections: [{ name: "levels", generation: 1.5 }] },
    { ...empty, deviceIds: ["tank"], warnings: [{ ...home.warnings[0]!, seconds: 0 }] },
  ]) {
    expect(() => replaceTabResources(db, "overview", invalid)).toThrow();
    expect(readTabResources(db)).toEqual(before);
  }
  expect(() => db.transaction(() => {
    replaceTabResources(db, "water", null);
    throw new Error("abort");
  })()).toThrow("abort");
  expect(readTabResources(db)).toEqual(before);
});

it("retains links on updates and cascades deletes before a resource or tab ID can be reused", () => {
  replaceTabResources(db, "water", home);
  db.exec(`
    INSERT INTO devices (id, name, type, last_seen) VALUES ('tank','Tank','sensor',2)
      ON CONFLICT(id) DO UPDATE SET last_seen = excluded.last_seen;
    UPDATE automation_rules SET name = 'New' WHERE id = 'report';
    UPDATE tabs SET name = 'New' WHERE id = 'water';
  `);
  expect(readTabResources(db).get("water")).toEqual(home);
  db.exec("DELETE FROM devices; DELETE FROM automation_rules;");
  db.exec(insertResources);
  expect(readTabResources(db).get("water")).toEqual(empty);
  replaceTabResources(db, "water", home);
  db.exec(`DELETE FROM tabs WHERE id = 'water'; INSERT INTO tabs (id, name, "order", created_at) VALUES ('water','New',0,1)`);
  expect(readTabResources(db).size).toBe(0);
  expect(db.pragma("foreign_key_check")).toEqual([]);
});

it("only follows the saved collection generation, including legacy collections and deferred initialization", () => {
  const legacy = { name: "archive", generation: 1 };
  replaceTabResources(db, "water", { ...empty, collections: [legacy] });
  const collections = () => readTabResources(db).get("water")!.collections;
  expect(collections()).toEqual([]);
  const store = new DataStore(db, new EventEmitter());
  try {
    db.exec("INSERT INTO ds_collections (name, created_at, updated_at) VALUES ('archive',1,1)");
    expect(collections()).toEqual([legacy]);
    store.createCollection("levels");
    const levels = { name: "levels", generation: store.listCollections(true).find(c => c.name === "levels")!.generation! };
    replaceTabResources(db, "water", { ...empty, collections: [legacy, levels] });
    store.updateCollection("levels", { description: "Updated" });
    expect(collections()).toEqual([legacy, levels]);
    store.deleteCollection("levels");
    expect(collections()).toEqual([legacy]);
    store.deleteCollection("archive");
    store.createCollection("archive");
    store.createCollection("levels");
    expect(collections()).toEqual([]);
  } finally {
    store.dispose();
  }
});
