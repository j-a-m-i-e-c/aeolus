// frontend/src/store/metrics-store.ts — Zustand store for metrics dashboard pane

import { create } from "zustand";
import { authFetch } from "../lib/auth-fetch";
import { API_URL } from "../lib/env";
const POLLING_INTERVAL_MS = 15_000;

export interface MetricsSummary {
  mqtt: {
    messagesReceivedRate: number;
    messagesPublishedRate: number;
    connected: boolean;
  };
  devices: {
    registeredCount: number;
  };
  automations: {
    executionRate: number;
    activeRules: number;
    errorRate: number;
  };
  websocket: {
    activeConnections: number;
  };
  system: {
    uptimeSeconds: number;
    memoryUsageMb: number;
    eventLoopLagMs: number;
  };
}

export interface MetricsState {
  summary: MetricsSummary | null;
  loading: boolean;
  error: string | null;
  lastUpdated: number | null;

  fetchSummary(): Promise<void>;
  startPolling(): void;
  stopPolling(): void;
}

let pollingIntervalId: ReturnType<typeof setInterval> | undefined;
let readers = 0;
let current: AbortController | undefined;

function isSummary(value: unknown): value is MetricsSummary {
  if (typeof value !== "object" || !value) return false;
  const { mqtt, devices, automations, websocket, system } = value as Partial<MetricsSummary>;
  return typeof mqtt?.connected === "boolean" && [
    mqtt.messagesReceivedRate, mqtt.messagesPublishedRate, devices?.registeredCount,
    automations?.executionRate, automations?.activeRules, automations?.errorRate,
    websocket?.activeConnections, system?.uptimeSeconds, system?.memoryUsageMb, system?.eventLoopLagMs,
  ].every(Number.isFinite);
}

export const useMetricsStore = create<MetricsState>((set, get) => ({
  summary: null,
  loading: false,
  error: null,
  lastUpdated: null,

  fetchSummary: async () => {
    current?.abort();
    const request = new AbortController();
    current = request;
    const { signal } = request;
    set({ loading: true });
    // Let a slow read finish across a tick, but a hung response must not
    // stop the live pane from trying again indefinitely.
    const deadline = setTimeout(() => {
      if (signal.aborted) return;
      request.abort();
      set({ loading: false, error: "Metrics request timed out" });
    }, 2 * POLLING_INTERVAL_MS);
    signal.addEventListener("abort", () => clearTimeout(deadline), { once: true });
    try {
      const response = await authFetch(`${API_URL}/api/metrics/summary`, { signal });
      const data: unknown = await response.json().catch(() => null);
      if (signal.aborted) return;
      if (!response.ok) {
        const message = data && typeof data === "object" && "error" in data && typeof data.error === "string"
          ? data.error : null;
        throw new Error(message || response.statusText || `Request failed: ${response.status}`);
      }
      if (!isSummary(data)) throw new Error("Invalid metrics summary");
      set({ summary: data, error: null, lastUpdated: Date.now(), loading: false });
    } catch (error) {
      if (signal.aborted) return;
      const message = error instanceof Error && error.message ? error.message : "Failed to fetch metrics summary";
      set({ error: message, loading: false });
    } finally {
      clearTimeout(deadline);
      if (current === request) current = undefined;
    }
  },

  startPolling: () => {
    readers++;
    if (readers > 1) return;
    // fetchSummary reports failures through the store. All panes share
    // one immediate read and one timer, even across dashboard tabs.
    const poll = () => {
      if (!get().loading) void get().fetchSummary();
    };
    pollingIntervalId = setInterval(poll, POLLING_INTERVAL_MS);
    poll();
  },

  stopPolling: () => {
    if (readers > 0) readers--;
    if (readers > 0) return;
    clearInterval(pollingIntervalId);
    pollingIntervalId = undefined;
    current?.abort();
    current = undefined;
    set({ summary: null, loading: false, error: null, lastUpdated: null });
  },
}));
