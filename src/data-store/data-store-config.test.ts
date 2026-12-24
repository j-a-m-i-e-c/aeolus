// src/data-store/__tests__/data-store-config.test.ts — Unit tests for DataStore schema and config

import { describe, it, expect, beforeEach, vi } from "vitest";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { EventEmitter } from "node:events";
import { DataStore, DataStoreRevisionConflict } from "./data-store.js";
import { DATA_STORE_COLLECTION_DELETED, DATA_STORE_WRITE } from "../core/event-bus.js";

// Mock logger
vi.mock("../logger.js", () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

describe("DataStore — Schema and Config", () => {
  let db: DatabaseType;
  let eventBus: EventEmitter;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    eventBus = new EventEmitter();
  });

  describe("schema initialization", () => {
    it("creates ds_config table", () => {
      new DataStore(db, eventBus);
      const row = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='ds_config'"
      ).get() as { name: string } | undefined;
      expect(row).toBeDefined();
      expect(row!.name).toBe("ds_config");
    });

    it("creates ds_collections table", () => {
      new DataStore(db, eventBus);
      const row = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='ds_collections'"
      ).get() as { name: string } | undefined;
      expect(row).toBeDefined();
    });

    it("creates ds_records table", () => {
      new DataStore(db, eventBus);
      const row = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='ds_records'"
      ).get() as { name: string } | undefined;
      expect(row).toBeDefined();
    });

    it("creates ds_buckets table", () => {
      new DataStore(db, eventBus);
      const row = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='table' AND name='ds_buckets'"
      ).get() as { name: string } | undefined;
      expect(row).toBeDefined();
    });

    it("creates idx_ds_records_collection_ts index", () => {
      new DataStore(db, eventBus);
      const row = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_ds_records_collection_ts'"
      ).get() as { name: string } | undefined;
      expect(row).toBeDefined();
    });

    it("creates idx_ds_records_collection_tags index", () => {
      new DataStore(db, eventBus);
      const row = db.prepare(
        "SELECT name FROM sqlite_master WHERE type='index' AND name='idx_ds_records_collection_tags'"
      ).get() as { name: string } | undefined;
      expect(row).toBeDefined();
    });

    it("is idempotent — calling constructor twice does not error", () => {
      new DataStore(db, eventBus);
      expect(() => new DataStore(db, eventBus)).not.toThrow();
    });
  });

  describe("config defaults", () => {
    it("defaults to disabled", () => {
      const store = new DataStore(db, eventBus);
      expect(store.isEnabled()).toBe(false);
    });

    it("defaults maxStorageMb to 500", () => {
      const store = new DataStore(db, eventBus);
      expect(store.getConfig().maxStorageMb).toBe(500);
    });

    it("defaults maxRecordsPerCollection to 100_000", () => {
      const store = new DataStore(db, eventBus);
      expect(store.getConfig().maxRecordsPerCollection).toBe(100_000);
    });

    it("defaults maxCollections to 50", () => {
      const store = new DataStore(db, eventBus);
      expect(store.getConfig().maxCollections).toBe(50);
    });
  });

  describe("config override via constructor", () => {
    it("accepts partial config overrides", () => {
      const store = new DataStore(db, eventBus, { maxStorageMb: 200 });
      const config = store.getConfig();
      expect(config.maxStorageMb).toBe(200);
      expect(config.maxRecordsPerCollection).toBe(100_000); // default preserved
    });
  });

  describe("enable()", () => {
    it("sets enabled to true and persists config", () => {
      const store = new DataStore(db, eventBus);
      store.enable({
        enabled: true,
        maxStorageMb: 300,
        maxRecordsPerCollection: 50_000,
        maxCollections: 25,
      });

      expect(store.isEnabled()).toBe(true);
      expect(store.getConfig().maxStorageMb).toBe(300);

      // Verify persisted to db
      const row = db.prepare("SELECT value FROM ds_config WHERE key = 'enabled'").get() as { value: string };
      expect(row.value).toBe("true");
    });

    it("persists all config keys to ds_config table", () => {
      const store = new DataStore(db, eventBus);
      store.enable({
        enabled: true,
        maxStorageMb: 1000,
        maxRecordsPerCollection: 200_000,
        maxCollections: 100,
      });

      const rows = db.prepare("SELECT key, value FROM ds_config ORDER BY key").all() as Array<{ key: string; value: string }>;
      const configMap = new Map<string, string>();
      for (const row of rows) {
        configMap.set(row.key, row.value);
      }

      expect(configMap.get("enabled")).toBe("true");
      expect(configMap.get("maxStorageMb")).toBe("1000");
      expect(configMap.get("maxRecordsPerCollection")).toBe("200000");
      expect(configMap.get("maxCollections")).toBe("100");
    });
  });

  describe("disable()", () => {
    it("sets enabled to false", () => {
      const store = new DataStore(db, eventBus);
      store.enable({
        enabled: true,
        maxStorageMb: 500,
        maxRecordsPerCollection: 100_000,
        maxCollections: 50,
      });
      store.disable();

      expect(store.isEnabled()).toBe(false);
    });

    it("persists disabled state to ds_config", () => {
      const store = new DataStore(db, eventBus);
      store.enable({
        enabled: true,
        maxStorageMb: 500,
        maxRecordsPerCollection: 100_000,
        maxCollections: 50,
      });
      store.disable();

      const row = db.prepare("SELECT value FROM ds_config WHERE key = 'enabled'").get() as { value: string };
      expect(row.value).toBe("false");
    });
  });

  describe("updateConfig()", () => {
    it("updates specific config fields", () => {
      const store = new DataStore(db, eventBus);
      store.updateConfig({ maxStorageMb: 1000 });

      expect(store.getConfig().maxStorageMb).toBe(1000);
      expect(store.getConfig().maxRecordsPerCollection).toBe(100_000); // unchanged
    });

    it("persists updated config to database", () => {
      const store = new DataStore(db, eventBus);
      store.updateConfig({ maxCollections: 75 });

      const row = db.prepare("SELECT value FROM ds_config WHERE key = 'maxCollections'").get() as { value: string };
      expect(row.value).toBe("75");
    });
  });

  describe("durable administrative revisions", () => {
    it("reads legacy rows without a backfill and protects automatic recreation across reloads", () => {
      const store = new DataStore(db, eventBus, { enabled: true });
      db.exec(`INSERT INTO ds_config VALUES ('unrelated', 'keep');
        INSERT INTO ds_collections (name, created_at, updated_at) VALUES ('tank', 10, 10)`);
      expect(store.getConfig().revision).toBe(1);
      expect(store.listCollections(true)[0].revision).toBe(1);
      expect(store.listCollections()[0]).not.toHaveProperty("revision");
      expect(db.prepare("SELECT * FROM ds_config").all()).toEqual([{ key: "unrelated", value: "keep" }]);

      store.deleteCollection("tank", 1);
      store.write("tank", { level: 3 });
      const observed = store.listCollections(true)[0].revision!;
      expect(observed).toBeGreaterThan(1);
      const restarted = new DataStore(db, eventBus, { enabled: true });
      expect(restarted.listCollections(true)[0].revision).toBe(observed);
      restarted.deleteCollection("tank", observed);
      restarted.write("tank", { level: 4 });
      expect(() => store.deleteCollection("tank", observed)).toThrow(DataStoreRevisionConflict);
      expect(store.listCollections(true)[0].revision).toBeGreaterThan(observed);
      expect(store.listCollections()[0].recordCount).toBe(1);
      expect(db.prepare("SELECT key FROM ds_config").all()).toHaveLength(4);
    });

    it("checks persisted limits even when two store instances were constructed before editing", () => {
      const first = new DataStore(db, eventBus);
      const second = new DataStore(db, eventBus);
      const reviewed = second.getConfig();
      expect(reviewed).toMatchObject({ enabled: false, revision: 1 });
      first.updateConfig({ maxStorageMb: 800 }, reviewed.revision);
      expect(() => second.enable(reviewed, reviewed.revision)).toThrow(DataStoreRevisionConflict);
      const latest = second.getConfig();
      expect(latest).toEqual(first.getConfig());
      expect(latest.maxStorageMb).toBe(800);
      second.updateConfig({ maxCollections: 25 }, latest.revision);
      const reloaded = new DataStore(db, eventBus).getConfig();
      expect(reloaded).toMatchObject({ maxStorageMb: 800, maxCollections: 25 });
      expect(reloaded.revision).toBeGreaterThan(latest.revision);
    });

    it("rolls back settings, metadata and implicit collection creation when a revision write fails", () => {
      const store = new DataStore(db, eventBus, { enabled: true });
      store.createCollection("tank");
      const before = store.listCollections(true);
      const config = store.getConfig();
      const write = vi.fn();
      eventBus.on(DATA_STORE_WRITE, write);
      db.exec(`CREATE TEMP TRIGGER fail_revision BEFORE INSERT ON ds_config
        WHEN NEW.key = 'revision:config' OR NEW.key LIKE 'revision:collection:%'
        BEGIN SELECT RAISE(IGNORE); END`);
      expect(() => store.disable(config.revision)).toThrow(/not saved/);
      expect(store.isEnabled()).toBe(true);
      expect(store.getConfig()).toEqual(config);
      expect(() => store.updateCollection("tank", { retentionDays: 1 })).toThrow(/not saved/);
      expect(() => store.write("new", { level: 10 })).toThrow(/not saved/);
      expect(write).not.toHaveBeenCalled();
      expect(store.listCollections(true)).toEqual(before);
    });

    it("keeps records and metadata if a revision cannot be removed", () => {
      const store = new DataStore(db, eventBus, { enabled: true });
      store.write("tank", { level: 10 });
      const before = store.listCollections(true);
      db.exec("CREATE TEMP TRIGGER keep_revision BEFORE DELETE ON ds_config BEGIN SELECT RAISE(IGNORE); END");
      expect(() => store.deleteCollection("tank", before[0].revision)).toThrow(/revision was not removed/);
      expect(store.listCollections(true)).toEqual(before);
    });

    it.each(["invalid", String(Number.MAX_SAFE_INTEGER)])("rolls back on unusable revision %s", (value) => {
      const store = new DataStore(db, eventBus, { enabled: true });
      db.prepare("INSERT INTO ds_config VALUES ('revision:collections', ?)").run(value);
      expect(() => store.write("tank", { level: 3 })).toThrow(/revision/);
      expect(store.listCollections()).toEqual([]);
    });

    it("rejects a stale delete before touching records or notifying subscribers", () => {
      const store = new DataStore(db, eventBus, { enabled: true });
      const removed = vi.fn();
      eventBus.on(DATA_STORE_COLLECTION_DELETED, removed);
      store.write("tank", { level: 10 });
      const reviewed = store.listCollections(true)[0].revision!;
      store.updateCollection("tank", { retentionDays: 10 });
      db.exec("CREATE TEMP TRIGGER no_records BEFORE DELETE ON ds_records BEGIN SELECT RAISE(FAIL, 'record touched'); END");
      expect(() => store.deleteCollection("tank", reviewed)).toThrow(DataStoreRevisionConflict);
      expect(store.listCollections()[0].recordCount).toBe(1);
      expect(removed).not.toHaveBeenCalled();
    });
  });

  describe("failed configuration writes", () => {
    it.each(["enable", "updateConfig"] as const)("keeps the whole previous config after %s fails", (method) => {
      const store = new DataStore(db, eventBus);
      store.updateConfig({ enabled: method === "updateConfig", maxStorageMb: 500 });
      const before = store.getConfig();
      // Abort after writing enabled and the reduced budget, before the other limits.
      db.exec(`CREATE TEMP TRIGGER fail_config BEFORE INSERT ON ds_config
        WHEN NEW.key = 'maxRecordsPerCollection'
        BEGIN SELECT RAISE(ABORT, 'injected config failure'); END`);
      expect(() => store[method]({
        enabled: true, maxStorageMb: 50, maxRecordsPerCollection: 80_000, maxCollections: 5,
      })).toThrow(/injected config failure/);
      expect(new DataStore(db, eventBus).getConfig()).toEqual(before);
      expect(store.getConfig()).toEqual(before);
    });

    it.each([["BEFORE", "ABORT"], ["AFTER", "FAIL"]])("stays enabled if disabling fails %s the insert", (timing, mode) => {
      const store = new DataStore(db, eventBus);
      store.updateConfig({ enabled: true });
      db.exec(`CREATE TEMP TRIGGER fail_disable ${timing} INSERT ON ds_config
        BEGIN SELECT RAISE(${mode}, 'injected disable failure'); END`);
      expect(() => store.disable()).toThrow(/injected disable failure/);
      expect(store.isEnabled()).toBe(true);
      expect(new DataStore(db, eventBus).isEnabled()).toBe(true);
    });
  });

  it("rolls back a late error when creating or updating a collection", () => {
    const store = new DataStore(db, eventBus);
    db.exec("CREATE TEMP TRIGGER fail_create AFTER INSERT ON ds_collections BEGIN SELECT RAISE(FAIL, 'late create'); END");
    expect(() => store.createCollection("tank")).toThrow(/late create/);
    expect(store.listCollections()).toEqual([]);
    db.exec("DROP TRIGGER fail_create");
    store.createCollection("tank", "original");
    db.exec("CREATE TEMP TRIGGER fail_update AFTER UPDATE ON ds_collections BEGIN SELECT RAISE(FAIL, 'late update'); END");
    expect(() => store.updateCollection("tank", { description: "changed" })).toThrow(/late update/);
    expect(store.listCollections()[0].description).toBe("original");
  });

  describe("getConfig()", () => {
    it("returns a copy (not a reference)", () => {
      const store = new DataStore(db, eventBus);
      const config1 = store.getConfig();
      config1.maxStorageMb = 9999;

      expect(store.getConfig().maxStorageMb).toBe(500); // unchanged
    });
  });

  describe("config persistence across instances", () => {
    it("loads persisted config on construction", () => {
      // First instance: enable and configure
      const store1 = new DataStore(db, eventBus);
      store1.enable({
        enabled: true,
        maxStorageMb: 750,
        maxRecordsPerCollection: 80_000,
        maxCollections: 30,
      });

      // Second instance: should load persisted config
      const store2 = new DataStore(db, eventBus);
      const config = store2.getConfig();
      expect(config.enabled).toBe(true);
      expect(config.maxStorageMb).toBe(750);
      expect(config.maxRecordsPerCollection).toBe(80_000);
      expect(config.maxCollections).toBe(30);
    });

    it("constructor overrides are superseded by persisted values", () => {
      // Persist config first
      const store1 = new DataStore(db, eventBus);
      store1.enable({
        enabled: true,
        maxStorageMb: 750,
        maxRecordsPerCollection: 80_000,
        maxCollections: 30,
      });

      // Constructor override should be superseded by persisted value
      const store2 = new DataStore(db, eventBus, { maxStorageMb: 200 });
      expect(store2.getConfig().maxStorageMb).toBe(750); // persisted wins
    });
  });

  describe("stub methods", () => {
    it("write() throws when disabled", () => {
      const store = new DataStore(db, eventBus);
      expect(() => store.write("test", {})).toThrow("Data Store is not enabled");
    });

    it("query() returns empty result for non-existent collection", () => {
      const store = new DataStore(db, eventBus);
      const result = store.query("test");
      expect(result).toEqual({ records: [], total: 0 });
    });

    it("get() returns undefined for non-existent key", () => {
      const store = new DataStore(db, eventBus);
      expect(store.get("bucket", "key")).toBeUndefined();
    });

    it("set() stores a value without throwing", () => {
      const store = new DataStore(db, eventBus);
      expect(() => store.set("bucket", "key", "value")).not.toThrow();
    });

    it("delete() does not throw for non-existent key", () => {
      const store = new DataStore(db, eventBus);
      expect(() => store.delete("bucket", "key")).not.toThrow();
    });

    it("listBucket() returns empty array for non-existent bucket", () => {
      const store = new DataStore(db, eventBus);
      expect(store.listBucket("bucket")).toEqual([]);
    });

    it("listBuckets() returns empty array when no buckets exist", () => {
      const store = new DataStore(db, eventBus);
      expect(store.listBuckets()).toEqual([]);
    });

    it("createCollection() creates a collection successfully", () => {
      const store = new DataStore(db, eventBus);
      expect(() => store.createCollection("test")).not.toThrow();
    });

    it("deleteCollection() throws when collection not found", () => {
      const store = new DataStore(db, eventBus);
      expect(() => store.deleteCollection("nonexistent")).toThrow("Collection not found");
    });

    it("listCollections() returns empty array when no collections exist", () => {
      const store = new DataStore(db, eventBus);
      expect(store.listCollections()).toEqual([]);
    });

    it("getStats() returns stats object", () => {
      const store = new DataStore(db, eventBus);
      const stats = store.getStats();
      expect(stats).toHaveProperty("totalRecords");
      expect(stats).toHaveProperty("totalBucketEntries");
      expect(stats).toHaveProperty("totalCollections");
      expect(stats).toHaveProperty("estimatedStorageMb");
      expect(stats).toHaveProperty("maxStorageMb");
      expect(stats).toHaveProperty("storagePercent");
    });

    it("enforceRetention() does not throw when no collections have retention", () => {
      const store = new DataStore(db, eventBus);
      expect(() => store.enforceRetention()).not.toThrow();
    });
  });

  it("keeps records if collection deletion fails and signals only a committed deletion", () => {
    const store = new DataStore(db, eventBus, { enabled: true });
    store.write("tank", { level: 42 });
    const listener = vi.fn(() => ({ inTransaction: db.inTransaction, stats: store.getStats() }));
    eventBus.on("data-store:collection-deleted", listener);
    db.exec(`CREATE TEMP TRIGGER fail_delete BEFORE DELETE ON ds_collections
      BEGIN SELECT RAISE(ABORT, 'injected delete failure'); END`);
    expect(() => store.deleteCollection("tank")).toThrow(/injected delete failure/);
    expect(store.query("tank")).toMatchObject({ total: 1, records: [{ payload: { level: 42 } }] });
    expect(listener).not.toHaveBeenCalled();
    db.exec("DROP TRIGGER fail_delete");
    store.deleteCollection("tank");
    expect(listener).toHaveBeenCalledExactlyOnceWith({ collection: "tank" });
    expect(listener).toHaveReturnedWith({
      inTransaction: false, stats: expect.objectContaining({ totalCollections: 0, totalRecords: 0 }),
    });
  });

  describe("maxCollections enforcement on the auto-create write path", () => {
    it("rejects a write that would auto-create a collection beyond maxCollections", () => {
      const store = new DataStore(db, eventBus);
      store.enable({
        enabled: true,
        maxStorageMb: 100,
        maxRecordsPerCollection: 1000,
        maxCollections: 2,
      });
      store.createCollection("c1");
      store.createCollection("c2");

      // Writing to an existing collection is unaffected by the limit.
      expect(() => store.write("c1", { v: 1 })).not.toThrow();

      // A write to a brand-new collection would exceed maxCollections → rejected,
      // matching explicit createCollection() rather than silently bypassing it.
      expect(() => store.write("c3", { v: 1 })).toThrow(/Maximum collections limit reached/);

      // The rejected collection was not created.
      expect(store.listCollections().map((c) => c.name).sort()).toEqual(["c1", "c2"]);
    });
  });

  describe("dispose()", () => {
    it("does not throw", () => {
      const store = new DataStore(db, eventBus);
      expect(() => store.dispose()).not.toThrow();
    });
  });
});
