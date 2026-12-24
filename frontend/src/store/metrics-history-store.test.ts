// frontend/src/store/metrics-history-store.test.ts — Unit tests for the metrics-history store

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("../lib/auth-fetch", () => ({ authFetch: vi.fn() }));
vi.mock("../lib/env", () => ({ API_URL: "http://test.local:3001" }));

import { useMetricsHistoryStore } from "./metrics-history-store";
import { authFetch } from "../lib/auth-fetch";

const mockAuthFetch = vi.mocked(authFetch);
const s = () => useMetricsHistoryStore.getState();

function recordsResponse(records: unknown[]) {
  return new Response(JSON.stringify({ records, total: records.length }), { status: 200 });
}

function delayHttp() {
  let send!: (response: Response) => void;
  const pending = new Promise<Response>(resolve => { send = resolve; });
  mockAuthFetch.mockImplementation(async url =>
    String(url).includes("%3Ahttp/") ? pending : recordsResponse([]));
  return (payload: Record<string, number>) => send(recordsResponse([{ timestamp: 1, payload }]));
}

describe("metrics-history-store", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(10_000); // Keep the fixture timestamps inside the requested range.
    mockAuthFetch.mockReset();
    mockAuthFetch.mockImplementation(async () => recordsResponse([]));
    useMetricsHistoryStore.setState({ timeRange: "1h", chartData: {}, loading: false, error: null });
  });

  afterEach(() => {
    s().stopPolling();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("fetchChartData extracts live system metrics into chart data", async () => {
    mockAuthFetch.mockImplementation((url) => {
      if (String(url).includes("system")) {
        return Promise.resolve(
          recordsResponse([
            { id: 1, collection: "_metrics:live:system", payload: { memoryUsageMb: 50, eventLoopLagMs: 2 }, tags: {}, timestamp: 1000 },
            { id: 2, collection: "_metrics:live:system", payload: { memoryUsageMb: 60, eventLoopLagMs: 3 }, tags: {}, timestamp: 2000 },
          ]),
        );
      }
      return Promise.resolve(recordsResponse([]));
    });

    await s().fetchChartData();

    expect(s().loading).toBe(false);
    expect(s().chartData.memoryUsageMb.points).toEqual([
      { timestamp: 1000, value: 50 },
      { timestamp: 2000, value: 60 },
    ]);
    expect(s().chartData.memoryUsageMb.currentValue).toBe(60);
    expect(s().chartData.eventLoopLagMs.currentValue).toBe(3);
  });

  it("reports when every collection failed instead of showing an empty range", async () => {
    mockAuthFetch.mockRejectedValue(new Error("offline"));

    await s().fetchChartData();
    expect(s().error).toMatch(/no metrics collections/i);

    expect(s().chartData).toEqual({});
    expect(s().loading).toBe(false);
  });

  it("queries the 1h live collections", async () => {
    await s().fetchChartData();
    const urls = mockAuthFetch.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes("live%3Asystem") || u.includes("live:system"))).toBe(true);
    expect(mockAuthFetch).toHaveBeenCalledTimes(4); // 4 live collections
  });

  it("setTimeRange updates the range and triggers an immediate fetch", () => {
    s().setTimeRange("7d");
    expect(s().timeRange).toBe("7d");
    expect(mockAuthFetch).toHaveBeenCalled();
    // 7d is a history view → queries the history collections
    const urls = mockAuthFetch.mock.calls.map((c) => String(c[0]));
    expect(urls.some((u) => u.includes("history"))).toBe(true);
  });

  it("stopPolling halts further polling fetches", () => {
    s().startPolling();
    const callsAfterStart = mockAuthFetch.mock.calls.length;
    s().stopPolling();
    vi.advanceTimersByTime(120_000);
    expect(mockAuthFetch.mock.calls.length).toBe(callsAfterStart);
  });

  it.each([["1h", 1], ["30d", 720]] as const)("requests points over the entire %s range", async (range, hours) => {
    useMetricsHistoryStore.setState({ timeRange: range });
    await s().fetchChartData();
    expect(mockAuthFetch).toHaveBeenCalledTimes(4);
    for (const [url] of mockAuthFetch.mock.calls) {
      const params = new URL(String(url)).searchParams;
      expect(Number(params.get("to")) - Number(params.get("from"))).toBe(hours * 3_600_000);
      expect(params.get("maxPoints")).toBe("1000");
      expect(params.has("limit") || params.has("offset")).toBe(false);
    }
  });

  it("plots history counts by window end without overlaying per-second spikes or summing retries", async () => {
    useMetricsHistoryStore.setState({ timeRange: "6h" });
    const end = Date.now() - 10_000;
    function sample(id: number, written: number, window: number, count: number) {
      return {
        id, timestamp: written,
        payload: {
          timestamp: window, totalRequests: count, totalExecutions: count + 1,
          spikes: { executionRate: { at: window, value: 9 }, requestRate: { at: window, value: 5 } },
        },
      };
    }
    mockAuthFetch.mockImplementation(async () => recordsResponse([
      sample(4, end + 3, end - 300_000, 10),
      sample(3, end + 2, end, 30),
      sample(1, end + 1, end, 0),
      sample(2, end + 2, end, 15),
    ]));
    await s().fetchChartData();
    expect(s().chartData.totalRequests).toEqual({
      points: [{ timestamp: end - 300_000, value: 10 }, { timestamp: end, value: 30 }], currentValue: 30,
    });
    expect(s().chartData.totalExecutions).toEqual({
      points: [{ timestamp: end - 300_000, value: 11 }, { timestamp: end, value: 31 }], currentValue: 31,
    });
  });

  it("clears the old chart immediately and ignores a live response after a history response", async () => {
    const old = delayHttp();
    const live = s().fetchChartData();
    useMetricsHistoryStore.setState({ chartData: { httpRequestRate: { points: [], currentValue: 7 } } });
    const next = delayHttp();
    s().setTimeRange("6h");
    expect(s().chartData).toEqual({});
    expect(s().loading).toBe(true);
    next({ totalRequests: 30 });
    await vi.advanceTimersByTimeAsync(0);
    old({ requestRate: 10 });
    await live;
    expect(s().chartData.totalRequests.currentValue).toBe(30);
    expect(s().chartData.httpRequestRate).toBeUndefined();
    expect(s().loading).toBe(false);
  });

  it("ignores late replies even after switching back to the original range", async () => {
    const first = delayHttp();
    const old = s().fetchChartData();
    const second = delayHttp();
    s().setTimeRange("6h");
    const third = delayHttp();
    s().setTimeRange("1h");
    first({ requestRate: 7 });
    await old;
    expect(s().loading).toBe(true);
    third({ requestRate: 9 });
    await vi.advanceTimersByTimeAsync(0);
    second({ totalRequests: 90 });
    await vi.advanceTimersByTimeAsync(0);
    expect(s().chartData.httpRequestRate.currentValue).toBe(9);
    expect(s().chartData.totalRequests).toBeUndefined();
  });

  it("discards the last outstanding request when the pane stops", async () => {
    const late = delayHttp();
    useMetricsHistoryStore.setState({ chartData: { httpRequestRate: { points: [], currentValue: 7 } } });
    s().startPolling();
    s().stopPolling();
    late({ requestRate: 9 });
    await vi.advanceTimersByTimeAsync(0);
    expect(s().chartData).toEqual({});
    expect(s().loading).toBe(false);
  });

  it("omits legacy writes whose actual window ended before this range", async () => {
    const now = Date.now();
    useMetricsHistoryStore.setState({ timeRange: "6h" });
    mockAuthFetch.mockImplementation(async () => recordsResponse([
      { id: 1, timestamp: now, payload: { timestamp: now - 7 * 3_600_000, totalRequests: 90 } },
      { id: 2, timestamp: now - 1, payload: { timestamp: null, totalRequests: 10 } },
    ]));
    await s().fetchChartData();
    expect(s().chartData.totalRequests.points).toEqual([{ timestamp: now - 1, value: 10 }]);
  });

  it("binds each range to its query clock and drops late results even if abort is ignored", async () => {
    const first = delayHttp();
    const old = s().fetchChartData();
    const signal = mockAuthFetch.mock.calls[0][1]?.signal;
    await vi.advanceTimersByTimeAsync(1000);
    const next = delayHttp();
    const newer = s().fetchChartData();
    expect(signal?.aborted).toBe(true);
    next({ requestRate: 8 });
    await newer;
    expect(s().bounds).toEqual({ from: 11_000 - 3_600_000, to: 11_000 });
    first({ requestRate: 1 });
    await old;
    expect(s().bounds?.to).toBe(11_000);
    expect(s().chartData.httpRequestRate.currentValue).toBe(8);
    s().stopPolling();
    expect(s().bounds).toBeNull();
    expect(mockAuthFetch.mock.calls[4][1]?.signal?.aborted).toBe(true);
  });

  it("omits missing measurements, baseline rates and out-of-range times but keeps measured zeros", async () => {
    const to = Date.now();
    mockAuthFetch.mockImplementation(async () => recordsResponse([
      { timestamp: to - 3_600_001, payload: { requestRate: 2 } },
      { timestamp: to - 5, payload: {} },
      { timestamp: to - 4, payload: { requestRate: 0, requestDelta: null } },
      { timestamp: to - 3, payload: { requestRate: 0, requestDelta: 0 } },
      { timestamp: to - 2, payload: { requestRate: "wrong" } },
      { timestamp: to, payload: { requestRate: null } },
      { timestamp: to + 1, payload: { requestRate: 4 } },
    ]));
    await s().fetchChartData();
    expect(s().chartData.httpRequestRate.points).toEqual([{ timestamp: to - 3, value: 0 }]);
    expect(s().chartData.memoryUsageMb.currentValue).toBeUndefined();
  });

  it("keeps valid observations when metadata or individual fields are unusable", async () => {
    useMetricsHistoryStore.setState({ timeRange: "6h" });
    const to = Date.now();
    const coverage = { windowStart: -9e15, firstSampleAt: -9e15, lastSampleAt: to, sampleCount: 3, status: "sampled" };
    mockAuthFetch.mockImplementation(async () => recordsResponse([
      { timestamp: to, payload: {
        avgMemoryMb: 5, peakMemoryMb: null, coverage, spikes: { memoryUsageMb: { at: to + 1, value: 8 } },
      } },
      { timestamp: to - 1, payload: { totalRequests: null, totalExecutions: 0 } },
      { timestamp: to, payload: { timestamp: -9e15, avgMemoryMb: 4 } },
    ]));
    await s().fetchChartData();
    expect(s().chartData.memoryUsageMb).toEqual({ points: [{ timestamp: to, value: 5 }], currentValue: 5 });
    expect(s().chartData.totalRequests.points).toEqual([]);
    expect(s().chartData.totalExecutions.currentValue).toBe(0);
  });
});
