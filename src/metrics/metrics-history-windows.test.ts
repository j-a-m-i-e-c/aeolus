// Real counters and SQLite. Only the sampling and aggregation clocks are controlled.
import { EventEmitter } from "node:events";
import Database from "better-sqlite3";
import { Counter, Registry } from "prom-client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { DataStore } from "../data-store/data-store.js";
import logger from "../logger.js";
import { MetricsHistoryService } from "./metrics-history-service.js";

const history = "_metrics:history:";
const live = "_metrics:live:";
const windowMs = 300_000;
const time = (seconds: number) => vi.setSystemTime(seconds * 1000);

function fixture() {
  const db = new Database(":memory:");
  const store = new DataStore(db, new EventEmitter(), { enabled: true });
  const registry = new Registry();
  const requests = new Counter({
    name: "aeolus_http_requests_total", help: "HTTP", registers: [registry],
  });
  const runs = new Counter({
    name: "aeolus_automations_executions_total", help: "Runs", labelNames: ["status"], registers: [registry],
  });
  const service = (samplingIntervalMs = 30_000, aggregationIntervalMs = windowMs) =>
    new MetricsHistoryService({ dataStore: store, registry, logger },
      { samplingIntervalMs, aggregationIntervalMs, liveRetentionMinutes: 10 });
  const sampler = service();
  function records(name: string) {
    const result = store.query(history + name);
    if (!("records" in result)) throw new Error("Expected a record query");
    return result.records.reverse();
  }
  async function sample(at: number, count = 0) {
    time(at);
    requests.inc(count);
    runs.inc({ status: "error" }, count);
    await sampler.sampleOnce();
  }
  return { db, store, registry, service, sampler, records, sample, requests };
}

describe("closed metrics windows", () => {
  let f: ReturnType<typeof fixture>;

  beforeEach(() => {
    vi.useFakeTimers({ now: 0 });
    f = fixture();
  });
  afterEach(() => {
    f.store.dispose();
    f.db.close();
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it.each([270, 300])("counts a burst at %i s once across real timer ticks", async at => {
    f.sampler.start();
    await vi.advanceTimersByTimeAsync(at * 1000 - 1);
    f.requests.inc(30);
    await vi.advanceTimersByTimeAsync((600 - at) * 1000 + 2);
    expect(f.records("http").map(row => row.payload.totalRequests)).toEqual([30, 0]);
    await f.sampler.dispose();
    expect(f.records("http").map(row => row.payload.totalRequests)).toEqual([30, 0]);
  });

  it("does not close a window when the clock changes during the boundary check", async () => {
    f.sampler.start();
    await f.sample(240);
    await f.sample(270, 7);
    time(300);
    vi.spyOn(Date, "now").mockReturnValueOnce(299_999);
    f.sampler.aggregateOnce();
    await f.sample(300, 23);
    time(301);
    await f.sampler.dispose();
    expect(f.records("http").map(row => row.payload.totalRequests)).toEqual([30]);
    expect(f.records("automations").map(row => row.payload.totalExecutions)).toEqual([30]);
  });

  it("assigns the ending sample once, pins row time and survives repeated shutdown and restart", async () => {
    await f.sample(270);
    await f.sample(300, 30);
    time(305);
    f.sampler.aggregateOnce();
    await f.sample(330, 2);
    await f.sample(360, 3);
    time(605);
    f.sampler.aggregateOnce();
    time(606);
    await f.sampler.dispose();
    await f.sampler.dispose();
    const restart = f.service();
    restart.start();
    await restart.dispose();

    for (const key of ["system", "mqtt", "automations", "http"]) {
      const rows = f.records(key);
      expect(rows.map(row => row.timestamp)).toEqual([300_000, 600_000]);
      expect(rows.map(row => row.payload.timestamp)).toEqual([300_000, 600_000]);
    }
    expect(f.records("http").map(row => row.payload.totalRequests)).toEqual([30, 5]);
    expect(f.records("automations").map(row => row.payload.totalExecutions)).toEqual([30, 5]);
    expect(f.records("automations").map(row => row.payload.totalErrors)).toEqual([30, 5]);
  });

  it("recovers an elapsed window on restart using the original delta after a cadence change", async () => {
    await f.sample(240);
    await f.sample(270, 17);
    await f.sampler.dispose();
    time(325);
    const restart = f.service(15_000);
    restart.start();
    expect(f.records("http").map(row => row.payload.totalRequests)).toEqual([17]);
    expect(f.records("automations").map(row => row.payload.totalExecutions)).toEqual([17]);
    await restart.dispose();
  });

  it("excludes previously counted samples if the aggregation interval grows", async () => {
    await f.sample(240);
    await f.sample(270, 17);
    time(305);
    f.sampler.aggregateOnce();
    await f.sample(330, 4);
    time(601);
    f.service(15_000, 600_000).aggregateOnce();
    expect(f.records("http").map(row => row.payload.totalRequests)).toEqual([17, 4]);
  });

  it("accepts one known counter delta but not a baseline, reset or single legacy sample", async () => {
    await f.sample(295);
    time(305);
    f.sampler.aggregateOnce();
    expect(f.records("http")).toHaveLength(0);
    await f.sample(330, 7);
    time(605);
    f.sampler.aggregateOnce();
    expect(f.records("http").map(row => row.payload.totalRequests)).toEqual([7]);
    expect(f.records("automations").map(row => row.payload.totalErrors)).toEqual([7]);
    expect(f.records("system")).toHaveLength(0);
    f.requests.reset();
    await f.sample(630);
    f.store.write(live + "http", { requestRate: 2 }, { timestamp: 930_000 });
    time(1205);
    f.sampler.aggregateOnce();
    expect(f.records("http")).toHaveLength(1);
  });

  it("does not rewrite legacy windows whose insertion time differs from the window end", async () => {
    await f.sample(240);
    await f.sample(270, 19);
    time(305);
    f.store.write(history + "http", { timestamp: 300_000, totalRequests: 11 });
    const original = f.records("http");
    time(309);
    f.sampler.aggregateOnce();
    await f.service().dispose();
    expect(f.records("http")).toEqual(original);
    expect(f.records("automations")).toHaveLength(1);
  });

  it("keeps rate-only samples readable alongside measured counts", async () => {
    f.store.write(live + "http", { requestRate: 2 }, { timestamp: 30_000 });
    f.store.write(live + "http", { requestRate: 1 }, { timestamp: 60_000 });
    await f.sample(90);
    await f.sample(120, 4);
    time(305);
    f.sampler.aggregateOnce();
    expect(f.records("http").map(row => row.payload.totalRequests)).toEqual([94]);
  });

  it("retries only a missing series after a rejected history insert", async () => {
    await f.sample(240);
    await f.sample(270, 17);
    time(305);
    f.db.exec(`CREATE TRIGGER reject_http BEFORE INSERT ON ds_records
      WHEN NEW.collection = '_metrics:history:http' BEGIN SELECT RAISE(ABORT, 'test refusal'); END;`);
    f.sampler.aggregateOnce();
    expect(f.records("http")).toHaveLength(0);
    expect(f.records("automations")).toHaveLength(1);
    f.db.exec("DROP TRIGGER reject_http");
    const restart = f.service();
    restart.aggregateOnce();
    expect(f.records("http").map(row => row.payload.totalRequests)).toEqual([17]);
    expect(f.records("automations")).toHaveLength(1);
  });

  it("does not commit a partial window while its final counter read is outstanding", async () => {
    await f.sample(240);
    await f.sample(270, 7);
    time(300);
    f.requests.inc(23);
    let release!: () => void;
    const held = new Promise<void>(resolve => { release = resolve; });
    const original = f.requests.get.bind(f.requests);
    vi.spyOn(f.requests, "get").mockImplementationOnce(async () => {
      await held;
      return original();
    });
    const pending = f.sampler.sampleOnce();
    f.sampler.aggregateOnce();
    expect(f.records("http")).toHaveLength(0);
    const disposal = f.sampler.dispose();
    release();
    await Promise.all([pending, disposal]);
    expect(f.records("http").map(row => row.payload.totalRequests)).toEqual([30]);
  });
});
