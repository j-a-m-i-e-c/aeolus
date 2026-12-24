// frontend/src/store/metrics-store.test.ts — Unit tests for metrics store

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { useMetricsStore } from "./metrics-store";

// Mock authFetch
vi.mock("../lib/auth-fetch", () => ({
  authFetch: vi.fn(),
}));

import { authFetch } from "../lib/auth-fetch";

const mockAuthFetch = vi.mocked(authFetch);

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

describe("metrics-store", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    // Reset store state between tests
    useMetricsStore.setState({
      summary: null,
      loading: false,
      error: null,
      lastUpdated: null,
    });
    mockAuthFetch.mockReset();
  });

  afterEach(() => {
    useMetricsStore.getState().stopPolling();
    vi.useRealTimers();
  });

  const mockSummary = {
    mqtt: { messagesReceivedRate: 12.5, messagesPublishedRate: 3.2, connected: true },
    devices: { registeredCount: 24 },
    automations: { executionRate: 0.8, activeRules: 7, errorRate: 0.01 },
    websocket: { activeConnections: 2 },
    system: { uptimeSeconds: 86400, memoryUsageMb: 78.3, eventLoopLagMs: 1.2 },
  };

  describe("fetchSummary", () => {
    it("sets loading to true during fetch", async () => {
      mockAuthFetch.mockResolvedValue(new Response(JSON.stringify(mockSummary), { status: 200 }));

      const promise = useMetricsStore.getState().fetchSummary();
      expect(useMetricsStore.getState().loading).toBe(true);
      await promise;
      expect(useMetricsStore.getState().loading).toBe(false);
    });

    it("sets summary and lastUpdated on success", async () => {
      mockAuthFetch.mockResolvedValue(new Response(JSON.stringify(mockSummary), { status: 200 }));

      await useMetricsStore.getState().fetchSummary();

      const state = useMetricsStore.getState();
      expect(state.summary).toEqual(mockSummary);
      expect(state.lastUpdated).toBeTypeOf("number");
      expect(state.error).toBeNull();
    });

    it("sets error on non-ok response", async () => {
      mockAuthFetch.mockResolvedValue(
        new Response(JSON.stringify({ error: "Unauthorized" }), { status: 401 }),
      );

      await useMetricsStore.getState().fetchSummary();

      const state = useMetricsStore.getState();
      expect(state.error).toBe("Unauthorized");
      expect(state.summary).toBeNull();
      expect(state.loading).toBe(false);
    });

    it("sets error on network failure", async () => {
      mockAuthFetch.mockRejectedValue(new Error("Network error"));

      await useMetricsStore.getState().fetchSummary();

      const state = useMetricsStore.getState();
      expect(state.error).toBe("Network error");
      expect(state.loading).toBe(false);
    });

    it("clears previous error on successful fetch", async () => {
      useMetricsStore.setState({ error: "Previous error" });
      mockAuthFetch.mockResolvedValue(new Response(JSON.stringify(mockSummary), { status: 200 }));

      await useMetricsStore.getState().fetchSummary();

      expect(useMetricsStore.getState().error).toBeNull();
    });
  });

  it.each(["success", "refusal", "rejection"])("ignores a late %s after a newer summary", async outcome => {
    const stale = deferred<Response>();
    const current = { ...mockSummary, devices: { registeredCount: 42 } };
    mockAuthFetch.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(Response.json(current));
    const first = useMetricsStore.getState().fetchSummary();
    await useMetricsStore.getState().fetchSummary();
    const updated = useMetricsStore.getState().lastUpdated;
    await vi.advanceTimersByTimeAsync(1000);
    if (outcome === "rejection") stale.reject(new Error("late"));
    else stale.resolve(Response.json(mockSummary, { status: outcome === "refusal" ? 503 : 200 }));
    await first;
    expect(useMetricsStore.getState()).toMatchObject({
      summary: current, error: null, loading: false, lastUpdated: updated,
    });
  });

  it("does not let a late body publish after its pane closes", async () => {
    const body = deferred<typeof mockSummary>();
    const reading = deferred<void>();
    const response = Response.json({});
    vi.spyOn(response, "json").mockImplementation(() => {
      reading.resolve();
      return body.promise;
    });
    mockAuthFetch.mockResolvedValueOnce(response);
    useMetricsStore.getState().startPolling();
    await reading.promise;
    useMetricsStore.getState().stopPolling();
    expect(vi.getTimerCount()).toBe(0);
    body.resolve(mockSummary);
    await vi.advanceTimersByTimeAsync(0);
    expect(useMetricsStore.getState()).toMatchObject({
      summary: null, lastUpdated: null, loading: false, error: null,
    });
  });

  it("allows a slow poll to finish without starting a competing request", async () => {
    const slow = deferred<Response>();
    mockAuthFetch.mockReturnValueOnce(slow.promise);
    useMetricsStore.getState().startPolling();
    await vi.advanceTimersByTimeAsync(20_000);
    expect(mockAuthFetch).toHaveBeenCalledTimes(1);
    slow.resolve(Response.json(mockSummary));
    await vi.advanceTimersByTimeAsync(0);
    expect(useMetricsStore.getState().summary).toEqual(mockSummary);
  });

  it("recovers after a stalled read and ignores its eventual completion", async () => {
    const stalled = deferred<Response>();
    mockAuthFetch.mockReturnValueOnce(stalled.promise).mockImplementation(async () => Response.json(mockSummary));
    useMetricsStore.getState().startPolling();
    const signal = mockAuthFetch.mock.calls[0][1]?.signal;
    await vi.advanceTimersByTimeAsync(30_000);
    expect(signal?.aborted).toBe(true);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(useMetricsStore.getState().summary).toEqual(mockSummary);
    stalled.resolve(Response.json({ ...mockSummary, devices: { registeredCount: 0 } }));
    await vi.advanceTimersByTimeAsync(0);
    expect(useMetricsStore.getState().summary).toEqual(mockSummary);
  });

  it("keeps the last usable reading when a response would break a card", async () => {
    mockAuthFetch.mockResolvedValueOnce(Response.json(mockSummary))
      .mockResolvedValueOnce(Response.json({ ...mockSummary, mqtt: { connected: true } }));
    await useMetricsStore.getState().fetchSummary();
    await useMetricsStore.getState().fetchSummary();
    expect(useMetricsStore.getState().error).toBeTruthy();
    expect(useMetricsStore.getState().summary).toEqual(mockSummary);
  });

  it("shares one timer and keeps it until the last pane closes", async () => {
    mockAuthFetch.mockImplementation(async () => Response.json(mockSummary));
    const { startPolling, stopPolling } = useMetricsStore.getState();
    startPolling();
    startPolling();
    try {
      expect(mockAuthFetch).toHaveBeenCalledTimes(1);
    } finally {
      stopPolling();
    }
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mockAuthFetch).toHaveBeenCalledTimes(3);
    stopPolling();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(mockAuthFetch).toHaveBeenCalledTimes(3);
    expect(useMetricsStore.getState().summary).toBeNull();
  });

  describe("startPolling", () => {
    it("fetches immediately when polling starts", async () => {
      mockAuthFetch.mockResolvedValue(new Response(JSON.stringify(mockSummary), { status: 200 }));

      useMetricsStore.getState().startPolling();

      expect(mockAuthFetch).toHaveBeenCalledTimes(1);
    });

    it("fetches again after 15 seconds", async () => {
      mockAuthFetch.mockResolvedValue(new Response(JSON.stringify(mockSummary), { status: 200 }));

      useMetricsStore.getState().startPolling();
      await vi.advanceTimersByTimeAsync(15_000);

      expect(mockAuthFetch).toHaveBeenCalledTimes(2);
    });

    it("fetches multiple times at 15-second intervals", async () => {
      mockAuthFetch.mockResolvedValue(new Response(JSON.stringify(mockSummary), { status: 200 }));

      useMetricsStore.getState().startPolling();
      await vi.advanceTimersByTimeAsync(45_000);

      // Initial + 3 intervals = 4 calls
      expect(mockAuthFetch).toHaveBeenCalledTimes(4);
    });
  });

  describe("stopPolling", () => {
    it("stops the polling interval", async () => {
      mockAuthFetch.mockResolvedValue(new Response(JSON.stringify(mockSummary), { status: 200 }));

      useMetricsStore.getState().startPolling();
      useMetricsStore.getState().stopPolling();
      await vi.advanceTimersByTimeAsync(30_000);

      // Only the initial fetch should have been called
      expect(mockAuthFetch).toHaveBeenCalledTimes(1);
    });

    it("is safe to call when not polling", () => {
      expect(() => useMetricsStore.getState().stopPolling()).not.toThrow();
    });
  });
});
