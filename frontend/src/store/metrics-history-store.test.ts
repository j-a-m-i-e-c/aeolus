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
    mockAuthFetch.mockReset();
    mockAuthFetch.mockResolvedValue(recordsResponse([]));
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

  it("tolerates all collections failing (partial-data design)", async () => {
    mockAuthFetch.mockRejectedValue(new Error("offline"));

    await s().fetchChartData();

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
});
