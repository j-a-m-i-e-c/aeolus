import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DATA_STORE_QUERY } from "../core/event-bus.js";
import { DataStore } from "./data-store.js";

describe("collection export on a file-backed store", () => {
  let dir: string;
  let db: Database.Database;
  let store: DataStore;
  const onQuery = vi.fn();

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "aeolus-export-"));
    db = new Database(join(dir, "records.db"), { timeout: 0 });
    db.pragma("journal_mode = WAL");
    const bus = new EventEmitter();
    store = new DataStore(db, bus, { enabled: true });
    store.createCollection("observations");
    db.exec(`
      WITH RECURSIVE times(t) AS (SELECT 1 UNION ALL SELECT t+1 FROM times WHERE t < 4096)
      INSERT INTO ds_records(collection, timestamp, payload)
      SELECT 'observations', t, '{"value":1}' FROM times;
    `);
    store.write("observations", { future: 1 }, { timestamp: Date.now() + 60_000 });
    onQuery.mockClear();
    bus.on(DATA_STORE_QUERY, onQuery);
  });

  afterEach(() => {
    store.dispose();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  function expectReaderReleased() {
    store.write("other", { value: 3 });
    expect(db.pragma("wal_checkpoint(TRUNCATE)")).toEqual([{ busy: 0, log: 0, checkpointed: 0 }]);
  }

  it("pins the rows before yielding and releases the reader before transfer", async () => {
    const { signal } = new AbortController();
    const pending = store.exportSnapshot("observations", signal);
    expect(onQuery).not.toHaveBeenCalled();
    expect(db.inTransaction).toBe(false);
    store.deleteCollection("observations");
    store.write("observations", { replacement: 2 }, { timestamp: 12 });
    const snapshot = await pending;
    expect(snapshot.rows).toHaveLength(4096);
    expect(snapshot.rows[0].timestamp).toBe(4096);
    expect(snapshot.rows.at(-1)?.timestamp).toBe(1);
    expect(snapshot.fields).toEqual(["value"]);
    expect(onQuery).toHaveBeenCalledExactlyOnceWith({ collection: "observations", durationMs: expect.any(Number) });
    expectReaderReleased();
    expect((await store.exportSnapshot("observations", signal)).fields).toEqual(["replacement"]);
  });

  it("cancels a scan without leaking a reader or counting a successful query", async () => {
    const controller = new AbortController();
    const pending = store.exportSnapshot("observations", controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(onQuery).not.toHaveBeenCalled();
    expectReaderReleased();
    await expect(store.exportSnapshot("missing", new AbortController().signal)).resolves.toEqual({
      fields: [], tags: [], rows: [],
    });
  });

  it("releases an interrupted SQLite iterator on malformed stored JSON", async () => {
    db.exec("UPDATE ds_records SET payload = '{' WHERE timestamp = 42");
    await expect(store.exportSnapshot("observations", new AbortController().signal)).rejects.toThrow(SyntaxError);
    expectReaderReleased();
  });

  it("keeps the same timestamp tie order as query, even after writes are disabled", async () => {
    store.write("ties", { a: 1 }, { timestamp: 42, tags: { z: "1" } });
    store.write("ties", { b: 2 }, { timestamp: 42, tags: { y: "2" } });
    store.disable();
    const result = store.query("ties");
    if (!("records" in result)) throw Error("expected rows");
    const snapshot = await store.exportSnapshot("ties", new AbortController().signal);
    expect(snapshot.rows.map(r => JSON.parse(r.payload))).toEqual(result.records.map(r => r.payload));
    expect(snapshot.fields).toEqual(["a", "b"]);
    expect(snapshot.tags).toEqual(["z", "y"]);
  });
});
