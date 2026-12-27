// src/data-store/__tests__/data-store-retention.test.ts — Tests for retention enforcement

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import logger from "../logger.js";
import { DataStore } from "./data-store.js";

vi.mock("../logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe("DataStore — retention enforcement", () => {
  let dataStore: DataStore;
  let eventBus: EventEmitter;
  let db: DatabaseType;

  beforeEach(() => {
    vi.useFakeTimers();
    eventBus = new EventEmitter();
    db = new Database(":memory:");
    dataStore = new DataStore(db, eventBus, {
      enabled: true,
      maxStorageMb: 500,
      maxRecordsPerCollection: 100000,
      maxCollections: 50,
    });
  });

  afterEach(() => {
    dataStore.dispose();
    db.close();
    vi.useRealTimers();
  });

  describe("enforceRetention", () => {
    it("prunes records older than retention days", () => {
      // Create a collection with 1-day retention
      dataStore.createCollection("short-lived", "Test", 1);

      // Write records with old timestamps
      const oldTimestamp = Date.now() - 2 * 86_400_000; // 2 days ago
      dataStore.write("short-lived", { value: 1 }, { timestamp: oldTimestamp });
      dataStore.write("short-lived", { value: 2 }, { timestamp: oldTimestamp - 1000 });
      // Write a recent record
      dataStore.write("short-lived", { value: 3 }, { timestamp: Date.now() });

      dataStore.enforceRetention();

      const result = dataStore.query("short-lived") as { records: unknown[]; total: number };
      expect(result.total).toBe(1); // Only the recent record remains
    });

    it("rolls back the retention pass if an expired row cannot be removed", () => {
      for (const collection of ["a", "b"]) {
        dataStore.createCollection(collection, "Test", 1);
        dataStore.write(collection, { value: 1 }, { timestamp: Date.now() - 172_800_000 });
      }
      db.exec(`CREATE TEMP TRIGGER skip_expired BEFORE DELETE ON ds_records
        WHEN OLD.collection = 'b' BEGIN SELECT RAISE(IGNORE); END`);
      expect(() => dataStore.enforceRetention()).toThrow(/retention/i);
      expect(dataStore.getStats().totalRecords).toBe(2);
      db.exec("DROP TRIGGER skip_expired");
      dataStore.enforceRetention();
      expect(dataStore.getStats().totalRecords).toBe(0);
    });

    it("does nothing when no collections have retention policies", () => {
      dataStore.createCollection("no-retention", "Test");
      dataStore.write("no-retention", { value: 1 });

      // Should not throw
      dataStore.enforceRetention();

      const result = dataStore.query("no-retention") as { records: unknown[]; total: number };
      expect(result.total).toBe(1);
    });

    it("handles multiple collections with different retention policies", () => {
      dataStore.createCollection("short", "Short retention", 1);
      dataStore.createCollection("long", "Long retention", 30);

      const oldTimestamp = Date.now() - 5 * 86_400_000; // 5 days ago
      dataStore.write("short", { value: 1 }, { timestamp: oldTimestamp });
      dataStore.write("long", { value: 1 }, { timestamp: oldTimestamp });

      dataStore.enforceRetention();

      const shortResult = dataStore.query("short") as { records: unknown[]; total: number };
      const longResult = dataStore.query("long") as { records: unknown[]; total: number };
      expect(shortResult.total).toBe(0); // Pruned (older than 1 day)
      expect(longResult.total).toBe(1); // Kept (within 30 days)
    });
  });

  describe("startRetentionTimer / stopRetentionTimer", () => {
    it("starts a timer that calls enforceRetention periodically", () => {
      const spy = vi.spyOn(dataStore, "enforceRetention");
      dataStore.startRetentionTimer();

      // Advance by 1 hour (3_600_000 ms)
      vi.advanceTimersByTime(3_600_000);
      expect(spy).toHaveBeenCalledTimes(1);

      // Advance by another hour
      vi.advanceTimersByTime(3_600_000);
      expect(spy).toHaveBeenCalledTimes(2);

      dataStore.stopRetentionTimer();
    });

    it("stopRetentionTimer stops the periodic enforcement", () => {
      const spy = vi.spyOn(dataStore, "enforceRetention");
      dataStore.startRetentionTimer();
      dataStore.stopRetentionTimer();

      vi.advanceTimersByTime(7_200_000); // 2 hours
      expect(spy).not.toHaveBeenCalled();
    });

    it("preserves records on a failed timer pass and removes only expired rows next hour", () => {
      dataStore.createCollection("readings", "Test", 1);
      dataStore.write("readings", { value: 1 }, { timestamp: Date.now() - 172_800_000 });
      dataStore.write("readings", { value: 2 });
      db.exec("CREATE TEMP TRIGGER block_retention BEFORE DELETE ON ds_records BEGIN SELECT RAISE(ABORT, 'blocked'); END");
      vi.mocked(logger.error).mockClear();
      dataStore.startRetentionTimer();

      vi.advanceTimersByTime(3_600_000);
      expect(logger.error).toHaveBeenCalledWith(expect.anything(), "Retention enforcement failed");
      expect(dataStore.getStats().totalRecords).toBe(2);

      db.exec("DROP TRIGGER block_retention");
      vi.advanceTimersByTime(3_600_000);
      expect(dataStore.query("readings")).toMatchObject({ total: 1, records: [{ payload: { value: 2 } }] });
    });
  });

  describe("dispose", () => {
    it("stops retention timer on dispose", () => {
      dataStore.startRetentionTimer();
      dataStore.dispose();

      const spy = vi.spyOn(dataStore, "enforceRetention");
      vi.advanceTimersByTime(7_200_000);
      expect(spy).not.toHaveBeenCalled();
    });
  });

  describe("FIFO eviction", () => {
    it("evicts the earliest insert first when timestamps tie", () => {
      dataStore.updateConfig({ maxRecordsPerCollection: 2 });
      for (let seq = 1; seq <= 5; seq++) {
        dataStore.write("tank", { seq }, { timestamp: 1000 });
      }
      expect(db.prepare("SELECT id FROM ds_records ORDER BY id").all()).toEqual([{ id: 4 }, { id: 5 }]);
    });

    it("evicts oldest records when collection exceeds maxRecordsPerCollection", () => {
      // Create a data store with very low limit
      const smallDb = new Database(":memory:");
      const smallStore = new DataStore(smallDb, eventBus, {
        enabled: true,
        maxStorageMb: 500,
        maxRecordsPerCollection: 3,
        maxCollections: 50,
      });

      smallStore.write("test", { value: 1 }, { timestamp: 1000 });
      smallStore.write("test", { value: 2 }, { timestamp: 2000 });
      smallStore.write("test", { value: 3 }, { timestamp: 3000 });
      // This should trigger eviction of the oldest
      smallStore.write("test", { value: 4 }, { timestamp: 4000 });

      const result = smallStore.query("test");
      if (!("records" in result)) throw new Error("Expected retained records");
      expect(result.total).toBe(3);
      // Oldest record (value: 1) should be evicted
      const values = result.records.map(r => r.payload.value);
      expect(values).not.toContain(1);
      expect(values).toContain(4);

      smallStore.dispose();
      smallDb.close();
    });
  });

  describe("storage limit", () => {
    it("rejects writes when the configured budget cannot hold even one record", () => {
      // Create a store with very low storage limit
      const tinyDb = new Database(":memory:");
      const tinyStore = new DataStore(tinyDb, eventBus, {
        enabled: true,
        maxStorageMb: 0, // 0 MB limit — any write should fail
        maxRecordsPerCollection: 100000,
        maxCollections: 50,
      });

      // With maxStorageMb = 0, estimated storage (0 records * 200 bytes = 0 MB) >= 0 MB
      // So the very first write should fail
      expect(() => tinyStore.write("test", { value: 1 })).toThrow("storage limit exceeded");

      tinyStore.dispose();
      tinyDb.close();
    });


    it("chooses the oldest indexed candidate across collections and breaks ties by record ID", () => {
      dataStore.updateConfig({ maxStorageMb: 4 * 200 / 1024 ** 2 });
      dataStore.createCollection("empty");
      dataStore.write("tank", { v: 1 }, { timestamp: 3000 });
      dataStore.write("weather", { v: 2 }, { timestamp: 1000 });
      dataStore.write("weather", { v: 3 }, { timestamp: 1000 });
      dataStore.write("tank", { v: 4 }, { timestamp: 1000 });

      const ids = () => db.prepare("SELECT id FROM ds_records ORDER BY id").pluck().all();
      dataStore.write("energy", { v: 5 }, { timestamp: 4000 });
      expect(ids()).toEqual([1, 3, 4, 5]);
      dataStore.write("tank", { v: 6 }, { timestamp: 5000 });
      expect(ids()).toEqual([1, 4, 5, 6]);

      // A settings change can require more than one eviction in a single write.
      dataStore.updateConfig({ maxStorageMb: 2 * 200 / 1024 ** 2 });
      dataStore.write("weather", { v: 7 }, { timestamp: 6000 });
      expect(ids()).toEqual([6, 7]);
    });

    it("avoids scanning every record to select one global eviction at capacity", () => {
      const statements: string[] = [];
      const history = new Database(":memory:", { verbose: sql => statements.push(String(sql)) });
      try {
        const store = new DataStore(history, eventBus, { enabled: true, maxStorageMb: 0.0004 });
        store.write("a", {});
        store.write("b", {});
        store.write("c", {});
        const deletion = statements.find(sql => sql.includes("DELETE FROM ds_records"));
        expect(deletion).toBeDefined();
        const plan = history.prepare("EXPLAIN QUERY PLAN " + deletion).all() as { detail: string }[];
        expect(plan.map(row => row.detail)).not.toContainEqual(expect.stringMatching(/\bSCAN ds_records\b/));
      } finally {
        history.close();
      }
    });

    it("evicts the oldest records globally when the storage budget fills", () => {
      const tinyDb = new Database(":memory:");
      const tinyStore = new DataStore(tinyDb, eventBus, {
        enabled: true,
        // ~2 records at the Data Store's 200-byte estimation heuristic.
        maxStorageMb: 0.0004,
        maxRecordsPerCollection: 100000,
        maxCollections: 50,
      });

      tinyStore.write("a", { value: 1 }, { timestamp: 1000 });
      tinyStore.write("b", { value: 2 }, { timestamp: 2000 });
      tinyStore.write("b", { value: 3 }, { timestamp: 3000 });

      expect(tinyStore.query("a")).toMatchObject({ total: 0, records: [] });
      const remaining = tinyStore.query("b");
      if (!("records" in remaining)) throw new Error("Expected retained records");
      expect(remaining.total).toBe(2);
      expect(remaining.records.map((record) => record.payload.value).sort()).toEqual([2, 3]);

      tinyStore.dispose();
      tinyDb.close();
    });
  });

  describe("atomic writes at capacity", () => {
    beforeEach(() => {
      // Two records globally and one per collection. A write to b would
      // remove a globally, then the previous b under its own limit.
      dataStore.updateConfig({ maxStorageMb: 0.0004, maxRecordsPerCollection: 1, maxCollections: 2 });
      dataStore.write("a", { v: 1 }, { timestamp: 1000 });
      dataStore.write("b", { v: 2 }, { timestamp: 2000 });
    });

    function snapshot() {
      return {
        records: db.prepare("SELECT * FROM ds_records ORDER BY id").all(),
        collections: dataStore.listCollections(),
        stats: dataStore.getStats(),
      };
    }

    it("keeps every row when a new collection fails admission", () => {
      const before = snapshot();
      const listener = vi.fn();
      eventBus.on("data-store:write", listener);
      expect(() => dataStore.write("c", { v: 3 })).toThrow(/Maximum collections limit reached/);
      expect(snapshot()).toEqual(before);
      expect(listener).not.toHaveBeenCalled();
    });

    it.each(["b", "c"])("rolls back evictions and collection creation on failed insert into %s", (name) => {
      dataStore.updateConfig({ maxCollections: 3 });
      const before = snapshot();
      const listener = vi.fn();
      eventBus.on("data-store:write", listener);
      db.exec(`CREATE TEMP TRIGGER fail_write BEFORE INSERT ON ds_records
        BEGIN SELECT RAISE(ABORT, 'injected insert failure'); END`);
      expect(() => dataStore.write(name, { v: 3 })).toThrow(/injected insert failure/);
      expect(snapshot()).toEqual(before);
      expect(listener).not.toHaveBeenCalled();
    });

    it("does not report a stale row ID or commit evictions if SQLite skips the insert", () => {
      const before = snapshot();
      const listener = vi.fn();
      eventBus.on("data-store:write", listener);
      db.exec(`CREATE TEMP TRIGGER skip_write BEFORE INSERT ON ds_records
        BEGIN SELECT RAISE(IGNORE); END`);
      expect(() => dataStore.write("b", { v: 3 })).toThrow(/not inserted/);
      expect(snapshot()).toEqual(before);
      expect(listener).not.toHaveBeenCalled();
    });

    it.each(["a", "b"])("rolls back both limits when eviction of %s is silently skipped", collection => {
      const before = snapshot();
      const listener = vi.fn();
      eventBus.on("data-store:write", listener);
      db.exec(`CREATE TEMP TRIGGER keep_row BEFORE DELETE ON ds_records
        WHEN OLD.collection = '${collection}' BEGIN SELECT RAISE(IGNORE); END`);
      expect(() => dataStore.write("b", { v: 3 })).toThrow(/eviction/i);
      expect(snapshot()).toEqual(before);
      expect(listener).not.toHaveBeenCalled();
    });

    it("refuses a write if automatic collection creation is silently skipped", () => {
      dataStore.updateConfig({ maxCollections: 3 });
      db.pragma("foreign_keys = OFF");
      const before = snapshot();
      db.exec("CREATE TEMP TRIGGER skip_create BEFORE INSERT ON ds_collections BEGIN SELECT RAISE(IGNORE); END");
      expect(() => dataStore.write("c", { v: 3 })).toThrow(/not created/);
      expect(snapshot()).toEqual(before);
    });

    it("keeps collection metadata if a record could not be deleted", () => {
      db.pragma("foreign_keys = OFF");
      const before = snapshot();
      db.exec("CREATE TEMP TRIGGER keep_record BEFORE DELETE ON ds_records BEGIN SELECT RAISE(IGNORE); END");
      expect(() => dataStore.deleteCollection("b")).toThrow(/not deleted/);
      expect(snapshot()).toEqual(before);
    });

    it("reports listener errors separately from a committed write or deletion", () => {
      const listener = vi.fn(() => { throw new Error("private payload"); });
      eventBus.on("data-store:write", listener);
      eventBus.on("data-store:collection-deleted", listener);
      vi.mocked(logger.error).mockClear();
      dataStore.write("b", { v: 3 });
      expect(dataStore.query("b")).toMatchObject({ total: 1, records: [{ payload: { v: 3 } }] });
      dataStore.deleteCollection("b");
      expect(dataStore.listCollections().map(row => row.name)).toEqual(["a"]);
      expect(listener).toHaveBeenCalledTimes(2);
      expect(logger.error).toHaveBeenCalledTimes(2);
      expect(JSON.stringify(vi.mocked(logger.error).mock.calls)).not.toContain("private payload");
    });

    it("keeps both limits and announces the new record only after commit", () => {
      const listener = vi.fn(() => ({ inTransaction: db.inTransaction, total: dataStore.getStats().totalRecords }));
      eventBus.on("data-store:write", listener);
      dataStore.write("b", { v: 3 }, { timestamp: 3000 });
      expect(listener).toHaveReturnedWith({ inTransaction: false, total: 1 });
      expect(listener).toHaveBeenCalledExactlyOnceWith({
        collection: "b",
        record: { id: 3, collection: "b", payload: { v: 3 }, tags: {}, timestamp: 3000 },
      });
      expect(dataStore.query("a")).toMatchObject({ total: 0 });
      expect(dataStore.query("b")).toMatchObject({ total: 1, records: [{ id: 3, payload: { v: 3 } }] });
    });
  });

  describe("write — validation", () => {
    it("throws when DataStore is disabled", () => {
      dataStore.disable();
      expect(() => dataStore.write("test", { value: 1 })).toThrow("not enabled");
    });

    it("throws for non-serializable payload", () => {
      const circular: Record<string, unknown> = {};
      circular.self = circular;
      expect(() => dataStore.write("test", circular)).toThrow("Invalid payload");
    });
  });
});
