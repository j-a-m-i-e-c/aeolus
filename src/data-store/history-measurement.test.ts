import Database from "better-sqlite3";
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DataStore } from "./data-store.js";
import { HistoryMeasurementUnavailable } from "./history-measurement.js";

describe("on-demand history measurement", () => {
  let dir: string;
  let db: Database.Database;
  let store: DataStore;
  const signal = new AbortController().signal;
  const payload = '{"room": "温室 🌿"}';
  const tags = '{"unit":"°C"}';

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aeolus-measurement-"));
    db = new Database(join(dir, "history.db"), { timeout: 0 });
    db.pragma("journal_mode = WAL");
    store = new DataStore(db, new EventEmitter(), { enabled: true });
    store.createCollection("history");
  });

  afterEach(() => {
    store.dispose();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function seed() {
    const insert = db.prepare("INSERT INTO ds_records (id, collection, timestamp, payload, tags) VALUES (?, 'history', ?, ?, ?)");
    db.transaction(() => {
      for (let i = 0; i < 512; i++) insert.run(2n ** 53n + BigInt(i), i, payload, tags);
      insert.run(-(2n ** 63n), 0, payload, tags);
      insert.run(2n ** 63n - 1n, Date.now() + 60_000, payload, tags);
    })();
  }

  it("counts UTF-8 bytes exactly across gaps and concurrent writes, excluding Shared State", async () => {
    seed();
    store.set("prefs", "theme", "unrelated");
    const before = Date.now();
    const pending = store.measureHistory(signal);
    const yielded = Date.now();
    expect(db.inTransaction).toBe(false);
    db.exec("DELETE FROM ds_records");
    // A file reader is still pinning the snapshot while writers can commit.
    expect(db.pragma("wal_checkpoint(TRUNCATE)", { simple: true })).toBe(1);
    const result = await pending;
    expect(result.asOf).toBeGreaterThanOrEqual(before);
    expect(result.asOf).toBeLessThanOrEqual(yielded);
    expect(result).toMatchObject({
      rows: 514, payloadBytes: 514 * Buffer.byteLength(payload), tagBytes: 514 * Buffer.byteLength(tags),
    });
    expect(db.pragma("wal_checkpoint(TRUNCATE)", { simple: true })).toBe(0);
    await expect(store.measureHistory(signal)).resolves.toMatchObject({ rows: 0, payloadBytes: 0, tagBytes: 0 });
  });

  it("releases a cancelled scan, keeps every record and leaves retention statistics alone", async () => {
    seed();
    store.disable();
    const stats = store.getStats();
    const controller = new AbortController();
    const pending = store.measureHistory(controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    await expect(store.measureHistory(controller.signal)).rejects.toMatchObject({ name: "AbortError" });
    expect(db.pragma("wal_checkpoint(TRUNCATE)", { simple: true })).toBe(0);
    await expect(store.measureHistory(signal)).resolves.toMatchObject({ rows: 514 });
    expect(store.getStats()).toEqual(stats);
  });

  it("refuses a non-WAL file without taking a blocking snapshot", async () => {
    db.pragma("journal_mode = DELETE");
    await expect(store.measureHistory(signal)).rejects.toBeInstanceOf(HistoryMeasurementUnavailable);
    expect(db.pragma("journal_mode = WAL", { simple: true })).toBe("wal");
  });
});
