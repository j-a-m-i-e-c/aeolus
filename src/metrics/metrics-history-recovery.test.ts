// Startup uses the real retention job and SQLite writes. Only the clock is controlled.
import { EventEmitter } from "node:events";
import Database from "better-sqlite3";
import { Registry } from "prom-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExecutionLog } from "../automations/execution-log.js";
import { createHousekeeping } from "../core/housekeeping.js";
import { DataStore } from "../data-store/data-store.js";
import logger from "../logger.js";
import { MetricsHistoryService } from "./metrics-history-service.js";

const minute = 60_000;
const live = "_metrics:live:http";
const history = "_metrics:history:http";

function fixture() {
  const db = new Database(":memory:");
  const store = new DataStore(db, new EventEmitter(), { enabled: true });
  const cleanup = createHousekeeping({
    executionLog: new ExecutionLog(), retention: () => ({ executionHistoryDays: null }), dataStore: store, logger,
  });
  function service() {
    return new MetricsHistoryService({ dataStore: store, registry: new Registry(), logger }, {
      samplingIntervalMs: 30_000, aggregationIntervalMs: 5 * minute, liveRetentionMinutes: 10,
    });
  }
  function rows(name = history) {
    const result = store.query(name);
    if (!("records" in result)) throw new Error("Expected a record query");
    return result.records.reverse();
  }
  function seed(count = 20) {
    store.createCollection(live, "HTTP observations", 10 / 1440);
    for (let i = 1; i <= count; i++) {
      store.write(live, { requestDelta: 1, requestRate: 1 / 30 }, { timestamp: i * 30_000 });
    }
  }
  function boot(minutes: number) {
    vi.setSystemTime(minutes * minute);
    const running = service();
    running.start(cleanup.start);
    return running;
  }
  return { db, store, cleanup, rows, seed, boot };
}

describe("metrics recovery at startup", () => {
  let f: ReturnType<typeof fixture>;
  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
    f = fixture();
  });
  afterEach(() => {
    f.cleanup.stop();
    f.store.dispose();
    f.db.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([[10, 20], [14, 13]])("collects both measured windows before pruning at minute %i", async (minutes, liveCount) => {
    f.seed();
    const running = f.boot(minutes);
    const first = f.rows();
    expect(first.map(row => row.payload.totalRequests)).toEqual([10, 10]);
    expect(first.map(row => row.payload.coverage)).toEqual([0, 5].map(start => ({
      windowStart: start * minute, firstSampleAt: start * minute + 30_000, lastSampleAt: (start + 5) * minute,
      sampleCount: 10, status: "sampled",
    })));
    expect(f.rows(live)).toHaveLength(liveCount);
    await running.dispose();
    f.cleanup.stop();
    await f.boot(minutes).dispose();
    expect(f.rows()).toEqual(first);
  });

  it("keeps the open window pending until the boundary", async () => {
    f.seed(19);
    const running = f.boot(9.99);
    expect(f.rows().map(row => row.payload.totalRequests)).toEqual([10]);
    await running.dispose();
    await f.boot(10).dispose();
    expect(f.rows().map(row => row.payload.totalRequests)).toEqual([10, 9]);
    expect(f.rows()[1].payload.coverage).toMatchObject({ status: "partial", sampleCount: 9 });
  });

  it("frees expired space before writing history at the global capacity limit", async () => {
    f.store.updateConfig({ maxStorageMb: 21 * 200 / (1024 * 1024) });
    f.store.write("unrelated", { keep: true }, { timestamp: 0 });
    const original = f.rows("unrelated");
    f.seed();
    await f.boot(14).dispose();
    expect(f.rows("unrelated")).toEqual(original);
    expect(f.rows(live)).toHaveLength(13);
    expect(f.rows().map(row => row.payload.totalRequests)).toEqual([10, 10]);
  });

  it("still applies normal FIFO when cleanup frees no space", async () => {
    f.store.updateConfig({ maxStorageMb: 21 * 200 / (1024 * 1024) });
    f.store.write("unrelated", { oldest: true }, { timestamp: 0 });
    f.seed();
    await f.boot(10).dispose();
    expect(f.rows("unrelated")).toEqual([]);
    expect(f.rows(live)).toHaveLength(19);
    expect(f.rows().map(row => row.payload.totalRequests)).toEqual([10, 10]);
  });

  it("respects shorter live collection retention without resetting the saved policy", async () => {
    f.seed();
    f.store.updateCollection(live, { retentionDays: 5 / 1440 });
    await f.boot(14).dispose();
    expect(f.rows().map(row => row.payload.totalRequests)).toEqual([10]);
    expect(f.rows(live)).toHaveLength(3);
    expect(f.store.listCollections().find(c => c.name === live)).toMatchObject({
      description: "HTTP observations", retentionDays: 5 / 1440,
    });
  });

  it("does not round a seven-minute live policy up to two recoverable windows", async () => {
    f.seed();
    f.store.updateCollection(live, { retentionDays: 7 / 1440 });
    await f.boot(14).dispose();
    expect(f.rows().map(row => row.timestamp)).toEqual([10 * minute]);
  });

  it("never recreates history beyond its own retention, including on tick, shutdown and restart", async () => {
    f.seed();
    f.store.createCollection(history, "Temporary totals", 5 / 1440);
    const running = f.boot(10);
    expect(f.rows()).toHaveLength(2); // Retention includes its exact cutoff.
    vi.setSystemTime(14 * minute);
    f.cleanup.runOnce();
    const retained = f.rows();
    expect(retained.map(row => row.timestamp)).toEqual([10 * minute]);
    running.aggregateOnce();
    await running.dispose();
    await f.boot(14).dispose();
    expect(f.rows()).toEqual(retained);
    await f.boot(16).dispose();
    expect(f.rows()).toEqual([]);
  });

  it("leaves a legacy insertion untouched and aggregates only the next window", async () => {
    f.seed();
    f.store.write(history, { timestamp: 5 * minute, totalRequests: 87 }, { timestamp: 5 * minute + 1500 });
    vi.setSystemTime(6 * minute);
    const [legacy] = f.rows();
    await f.boot(14).dispose();
    expect(f.rows()[0]).toEqual(legacy);
    expect(f.rows().map(row => row.payload.totalRequests)).toEqual([87, 10]);
  });

  it("reports a refused write and labels a later retry using only surviving evidence", async () => {
    f.seed();
    const log = vi.spyOn(logger, "error").mockImplementation(() => {});
    f.db.exec(`CREATE TRIGGER reject_http BEFORE INSERT ON ds_records
      WHEN NEW.collection = '_metrics:history:http' BEGIN SELECT RAISE(ABORT, 'test refusal'); END;`);
    const running = f.boot(14);
    expect(f.rows()).toEqual([]);
    expect(log).toHaveBeenCalledWith(expect.objectContaining({ collection: history, windowEnd: 5 * minute }), expect.any(String));
    f.db.exec("DROP TRIGGER reject_http");
    running.aggregateOnce();
    await running.dispose();
    expect(f.rows().map(row => row.payload.totalRequests)).toEqual([3, 10]);
    expect(f.rows()[0].payload.coverage).toMatchObject({ sampleCount: 3, status: "partial", firstSampleAt: 4 * minute });
    expect(f.rows()[1].payload.coverage).toMatchObject({ status: "sampled" });
  });

  it("recognizes gaps despite duplicate samples and leaves legacy rate coverage unknown", async () => {
    for (let i = 1; i <= 10; i++) {
      f.store.write(live, { requestDelta: 1 }, { timestamp: (i === 4 ? 5 : i) * 30_000 });
      f.store.write(live, { requestRate: 1 }, { timestamp: 5 * minute + i * 30_000 });
    }
    await f.boot(10).dispose();
    expect(f.rows()[0].payload.coverage).toMatchObject({ sampleCount: 10, status: "partial" });
    expect(f.rows()[1].payload.coverage).toMatchObject({ sampleCount: 10, status: "unknown" });
  });

  it("does not count a baseline or reset as a measured interval", async () => {
    for (let i = 1; i <= 10; i++) {
      f.store.write(live, { requestDelta: i === 4 ? null : 1 }, { timestamp: i * 30_000 });
    }
    await f.boot(5).dispose();
    expect(f.rows()[0].payload).toMatchObject({ totalRequests: 9, coverage: { sampleCount: 10, status: "partial" } });
  });

  it("runs housekeeping even when metrics storage is disabled", async () => {
    f.store.disable();
    const start = vi.spyOn(f.cleanup, "start");
    await f.boot(14).dispose();
    expect(start).toHaveBeenCalledOnce();
    expect(f.store.listCollections()).toEqual([]);
  });
});
