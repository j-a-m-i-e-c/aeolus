// frontend/src/store/metrics-history-store.ts — Zustand store for metrics history charts

import { create } from "zustand";
import { authFetch } from "../lib/auth-fetch";
import { API_URL } from "../lib/env";

// ---- Types ----

export type TimeRange = "1h" | "6h" | "24h" | "7d" | "30d";

export interface MetricChartData {
  points: Array<{ timestamp: number; value: number }>;
  peakPoints?: Array<{ timestamp: number; value: number }>;
  spikes?: Array<{ at: number; value: number }>;
  currentValue: number;
}

export interface MetricsHistoryState {
  timeRange: TimeRange;
  chartData: Record<string, MetricChartData>;
  loading: boolean;
  error: string | null;

  setTimeRange(range: TimeRange): void;
  fetchChartData(): Promise<void>;
  startPolling(): void;
  stopPolling(): void;
}

// ---- Constants ----

const POLLING_INTERVAL_1H_MS = 30_000;
const POLLING_INTERVAL_LONG_MS = 60_000;
const MAX_CHART_POINTS = 1_000;

const TIME_RANGE_MS: Record<TimeRange, number> = {
  "1h": 3_600_000,
  "6h": 21_600_000,
  "24h": 86_400_000,
  "7d": 604_800_000,
  "30d": 2_592_000_000,
};

/** Collections queried for the 1h (live) view */
const LIVE_COLLECTIONS = [
  "_metrics:live:system",
  "_metrics:live:mqtt",
  "_metrics:live:automations",
  "_metrics:live:http",
] as const;

/** Collections queried for longer (history) views */
const HISTORY_COLLECTIONS = [
  "_metrics:history:system",
  "_metrics:history:mqtt",
  "_metrics:history:automations",
  "_metrics:history:http",
] as const;

// ---- Helpers ----

interface DataRecord {
  id: number;
  collection: string;
  payload: Record<string, unknown>;
  tags: Record<string, string>;
  timestamp: number;
}

interface RecordsResponse {
  records: DataRecord[];
  total: number;
}

async function fetchCollectionRecords(
  collection: string,
  from: number,
  to: number,
): Promise<DataRecord[]> {
  const params = new URLSearchParams();
  params.set("from", String(from));
  params.set("to", String(to));
  // Sample across the full range instead of paging the newest 100 rows.
  params.set("maxPoints", String(MAX_CHART_POINTS));

  const url = `${API_URL}/api/data-store/collections/${encodeURIComponent(collection)}/records?${params.toString()}`;
  const res = await authFetch(url);

  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(body.error || `Request failed: ${res.status}`);
  }

  const data: RecordsResponse = await res.json();
  return data.records;
}

/**
 * Extract chart data from live collection records.
 * For live collections, we pick the primary value field based on collection name.
 */
function extractLiveChartData(
  collection: string,
  records: DataRecord[],
): Record<string, MetricChartData> {
  const result: Record<string, MetricChartData> = {};

  const sorted = [...records].sort((a, b) => a.timestamp - b.timestamp);

  switch (collection) {
    case "_metrics:live:system": {
      result["memoryUsageMb"] = buildChartData(sorted, "memoryUsageMb");
      result["eventLoopLagMs"] = buildChartData(sorted, "eventLoopLagMs");
      break;
    }
    case "_metrics:live:mqtt": {
      result["mqttMessageRate"] = buildChartData(sorted, "messagesReceivedRate");
      break;
    }
    case "_metrics:live:automations": {
      result["automationExecutionRate"] = buildChartData(sorted, "executionRate");
      break;
    }
    case "_metrics:live:http": {
      result["httpRequestRate"] = buildChartData(sorted, "requestRate");
      break;
    }
  }

  return result;
}

/**
 * Legacy rows have a write time distinct from the window end. If shutdown
 * wrote a window again, plot the last returned revision once. This affects
 * presentation only and never adds the values of duplicate windows.
 */
function historyWindows(records: DataRecord[], from: number, to: number): DataRecord[] {
  const windows = new Map<number, DataRecord>();
  for (const record of records) {
    const end = record.payload.timestamp;
    const hasEnd = typeof end === "number" && Number.isFinite(end);
    if (hasEnd && (end < from || end > to)) continue;
    const timestamp = hasEnd ? end : record.timestamp;
    const prior = windows.get(timestamp);
    if (!prior || record.timestamp > prior.timestamp ||
        (record.timestamp === prior.timestamp && record.id > prior.id)) {
      windows.set(timestamp, record);
    }
  }
  return Array.from(windows, ([timestamp, record]) => ({ ...record, timestamp }))
    .sort((a, b) => a.timestamp - b.timestamp);
}

function extractHistoryChartData(
  collection: string,
  sorted: DataRecord[],
): Record<string, MetricChartData> {
  const result: Record<string, MetricChartData> = {};

  switch (collection) {
    case "_metrics:history:system": {
      result["memoryUsageMb"] = buildHistoryChartData(
        sorted,
        "avgMemoryMb",
        "peakMemoryMb",
        "memoryUsageMb",
      );
      result["eventLoopLagMs"] = buildHistoryChartData(
        sorted,
        "avgEventLoopLagMs",
        "peakEventLoopLagMs",
        "eventLoopLagMs",
      );
      break;
    }
    case "_metrics:history:mqtt": {
      result["mqttMessageRate"] = buildHistoryChartData(
        sorted,
        "avgMessagesPerSec",
        "peakMessagesPerSec",
        "messagesReceivedRate",
      );
      break;
    }
    // These series count events in a window. Their spike markers are
    // rates and would use a different scale, so plot the counts alone.
    case "_metrics:history:automations": {
      result.totalExecutions = buildChartData(sorted, "totalExecutions");
      break;
    }
    case "_metrics:history:http": {
      result.totalRequests = buildChartData(sorted, "totalRequests");
      break;
    }
  }

  return result;
}

function buildChartData(records: DataRecord[], field: string): MetricChartData {
  const points: Array<{ timestamp: number; value: number }> = [];

  for (const record of records) {
    const value = Number(record.payload[field] ?? 0);
    points.push({ timestamp: record.timestamp, value });
  }

  const currentValue = points.length > 0 ? points[points.length - 1].value : 0;

  return { points, currentValue };
}

function buildHistoryChartData(
  records: DataRecord[],
  avgField: string,
  peakField: string,
  spikeKey: string,
): MetricChartData {
  const points: Array<{ timestamp: number; value: number }> = [];
  const peakPoints: Array<{ timestamp: number; value: number }> = [];
  const spikes: Array<{ at: number; value: number }> = [];

  for (const record of records) {
    const avgValue = Number(record.payload[avgField] ?? 0);
    points.push({ timestamp: record.timestamp, value: avgValue });

    const peakValue = Number(record.payload[peakField] ?? 0);
    peakPoints.push({ timestamp: record.timestamp, value: peakValue });

    // Extract spikes from the record
    const recordSpikes = record.payload.spikes as Record<
      string,
      { at: number; value: number }
    > | null;
    if (recordSpikes && recordSpikes[spikeKey]) {
      spikes.push(recordSpikes[spikeKey]);
    }
  }

  const currentValue = points.length > 0 ? points[points.length - 1].value : 0;

  return {
    points,
    ...(peakPoints.length > 0 ? { peakPoints } : {}),
    ...(spikes.length > 0 ? { spikes } : {}),
    currentValue,
  };
}

// ---- Store ----

let pollingIntervalId: ReturnType<typeof setInterval> | null = null;
let readVersion = 0;

export const useMetricsHistoryStore = create<MetricsHistoryState>((set, get) => ({
  timeRange: "1h",
  chartData: {},
  loading: false,
  error: null,

  setTimeRange: (range: TimeRange) => {
    if (range !== get().timeRange) {
      set({ timeRange: range, chartData: {}, loading: true, error: null });
    }
    get().startPolling();
  },

  fetchChartData: async () => {
    // Range identity alone cannot distinguish 1h → 6h → 1h or overlapping refreshes.
    const version = ++readVersion;
    set({ loading: true, error: null });

    try {
      const { timeRange } = get();
      const now = Date.now();
      const from = now - TIME_RANGE_MS[timeRange];

      const isLive = timeRange === "1h";
      const collections = isLive ? LIVE_COLLECTIONS : HISTORY_COLLECTIONS;

      const allChartData: Record<string, MetricChartData> = {};

      // Fetch all collections in parallel
      const results = await Promise.allSettled(
        collections.map((col) => fetchCollectionRecords(col, from, now)),
      );

      if (version !== readVersion) return;
      for (let i = 0; i < collections.length; i++) {
        const result = results[i];
        if (result.status === "fulfilled") {
          const records = result.value;
          const extracted = isLive
            ? extractLiveChartData(collections[i], records)
            : extractHistoryChartData(collections[i], historyWindows(records, from, now));
          Object.assign(allChartData, extracted);
        }
        // Silently skip failed collections — partial data is better than none
      }

      set({ chartData: allChartData, loading: false });
    } catch (error) {
      if (version !== readVersion) return;
      const message =
        error instanceof Error ? error.message : "Failed to fetch metrics history";
      set({ error: message, loading: false });
    }
  },

  startPolling: () => {
    // Fetch immediately
    get().fetchChartData();

    // Clear any existing interval before starting a new one
    if (pollingIntervalId !== null) {
      clearInterval(pollingIntervalId);
    }

    const { timeRange } = get();
    const interval =
      timeRange === "1h" ? POLLING_INTERVAL_1H_MS : POLLING_INTERVAL_LONG_MS;

    pollingIntervalId = setInterval(() => {
      get().fetchChartData();
    }, interval);
  },

  stopPolling: () => {
    readVersion++;
    set({ loading: false, chartData: {}, error: null });
    if (pollingIntervalId !== null) {
      clearInterval(pollingIntervalId);
      pollingIntervalId = null;
    }
  },
}));
