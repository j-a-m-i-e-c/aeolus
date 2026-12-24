// frontend/src/store/metrics-history-store.ts — shared reads for the metrics history pane

import { create } from "zustand";
import { CHART_MAX_POINTS, queryRecords, type DataRecord } from "./data-store-store";

export type TimeRange = "1h" | "6h" | "24h" | "7d" | "30d";
export interface ChartBounds { from: number; to: number }

interface WindowCoverage {
  windowStart: number;
  firstSampleAt: number;
  lastSampleAt: number;
  sampleCount: number;
  status: "sampled" | "partial" | "unknown";
}

export interface MetricPoint {
  timestamp: number;
  value: number;
  coverage?: WindowCoverage;
}

export interface MetricChartData {
  points: MetricPoint[];
  peakPoints?: MetricPoint[];
  spikes?: Array<{ at: number; value: number }>;
  currentValue?: number;
  sampledFrom?: number;
}

export interface MetricsHistoryState {
  timeRange: TimeRange;
  bounds: ChartBounds | null;
  chartData: Record<string, MetricChartData>;
  loading: boolean;
  error: string | null;

  setTimeRange(range: TimeRange): void;
  fetchChartData(): Promise<void>;
  startPolling(): void;
  stopPolling(): void;
}

const TIME_RANGE_MS: Record<TimeRange, number> = {
  "1h": 3_600_000,
  "6h": 21_600_000,
  "24h": 86_400_000,
  "7d": 604_800_000,
  "30d": 2_592_000_000,
};

// Count windows have rate-based spikes. Those belong to a different scale.
interface Series {
  key: string;
  field: string;
  delta?: string;
  peak?: string;
  spike?: string;
}

const LIVE: Record<string, Series[]> = {
  system: [
    { key: "memoryUsageMb", field: "memoryUsageMb" },
    { key: "eventLoopLagMs", field: "eventLoopLagMs" },
  ],
  mqtt: [{ key: "mqttMessageRate", field: "messagesReceivedRate" }],
  automations: [{ key: "automationExecutionRate", field: "executionRate", delta: "executionDelta" }],
  http: [{ key: "httpRequestRate", field: "requestRate", delta: "requestDelta" }],
};

const HISTORY: Record<string, Series[]> = {
  system: [
    { key: "memoryUsageMb", field: "avgMemoryMb", peak: "peakMemoryMb", spike: "memoryUsageMb" },
    { key: "eventLoopLagMs", field: "avgEventLoopLagMs", peak: "peakEventLoopLagMs", spike: "eventLoopLagMs" },
  ],
  mqtt: [{ key: "mqttMessageRate", field: "avgMessagesPerSec", peak: "peakMessagesPerSec", spike: "messagesReceivedRate" }],
  automations: [{ key: "totalExecutions", field: "totalExecutions" }],
  http: [{ key: "totalRequests", field: "totalRequests" }],
};

function finite(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function validTime(value: unknown): value is number {
  return finite(value) && Number.isFinite(new Date(value).getTime());
}

function readCoverage(raw: unknown, end: number): WindowCoverage | undefined {
  if (!raw || typeof raw !== "object") return;
  const { windowStart, firstSampleAt, lastSampleAt, sampleCount, status } = raw as Partial<WindowCoverage>;
  if (!validTime(windowStart) || !validTime(firstSampleAt) || !validTime(lastSampleAt)
      || !(windowStart < firstSampleAt && firstSampleAt <= lastSampleAt && lastSampleAt <= end)
      || !finite(sampleCount) || !Number.isSafeInteger(sampleCount) || sampleCount <= 0
      || (status !== "partial" && status !== "sampled" && status !== "unknown")) return;
  return { windowStart, firstSampleAt, lastSampleAt, sampleCount, status };
}

/** A legacy history write can be later than its window. Plot the latest revision once. */
function historyWindows(records: DataRecord[], bounds: ChartBounds): DataRecord[] {
  const windows = new Map<number, DataRecord>();
  for (const record of records) {
    const end = record.payload.timestamp;
    if (end != null && !validTime(end)) continue;
    const timestamp = end ?? record.timestamp;
    if (timestamp < bounds.from || timestamp > bounds.to) continue;
    const prior = windows.get(timestamp);
    if (!prior || record.timestamp > prior.timestamp ||
        (record.timestamp === prior.timestamp && record.id > prior.id)) {
      windows.set(timestamp, record);
    }
  }
  return Array.from(windows, ([timestamp, record]) => ({ ...record, timestamp }));
}

function chartSeries(
  records: DataRecord[], series: Series, bounds: ChartBounds, history: boolean,
): MetricChartData {
  const points: MetricPoint[] = [];
  const peakPoints: MetricPoint[] = [];
  const spikes: Array<{ at: number; value: number }> = [];
  for (const { timestamp, payload } of records) {
    const value = payload[series.field];
    // Explicitly null deltas mark a counter baseline/reset. Older rows have no delta field.
    if (!finite(value) || (series.delta && payload[series.delta] === null)) continue;
    const coverage = history ? readCoverage(payload.coverage, timestamp) : undefined;
    points.push({ timestamp, value, ...(coverage && { coverage }) });

    const peak = series.peak && payload[series.peak];
    if (finite(peak)) peakPoints.push({ timestamp, value: peak });
    if (!series.spike || !payload.spikes) continue;
    const spike = (payload.spikes as Record<string, { at?: unknown; value?: unknown }>)[series.spike];
    if (finite(spike?.at) && finite(spike.value) && spike.at >= bounds.from && spike.at <= bounds.to) {
      spikes.push({ at: spike.at, value: spike.value });
    }
  }
  return {
    points,
    ...(peakPoints.length && { peakPoints }),
    ...(spikes.length && { spikes }),
    currentValue: points.at(-1)?.value,
  };
}

async function readCharts(
  collection: string, series: Series[], bounds: ChartBounds, live: boolean, signal: AbortSignal,
): Promise<Record<string, MetricChartData>> {
  const result = await queryRecords(collection, { ...bounds, maxPoints: CHART_MAX_POINTS }, signal);
  const valid = result.records.filter(row => validTime(row?.timestamp) && row.payload && typeof row.payload === "object");
  const rows = live
    ? valid.filter(row => row.timestamp >= bounds.from && row.timestamp <= bounds.to)
    : historyWindows(valid, bounds);
  rows.sort((a, b) => a.timestamp - b.timestamp);
  const charts: Record<string, MetricChartData> = {};
  for (const definition of series) {
    const chart = chartSeries(rows, definition, bounds, !live);
    if (result.sampling && Number.isSafeInteger(result.total)) chart.sampledFrom = result.total;
    charts[definition.key] = chart;
  }
  return charts;
}

let pollingIntervalId: ReturnType<typeof setInterval> | undefined;
let current: AbortController | undefined;

export const useMetricsHistoryStore = create<MetricsHistoryState>((set, get) => ({
  timeRange: "1h",
  bounds: null,
  chartData: {},
  loading: false,
  error: null,

  setTimeRange: (range) => {
    if (range !== get().timeRange) {
      set({ timeRange: range, bounds: null, chartData: {}, loading: true, error: null });
    }
    get().startPolling();
  },

  fetchChartData: async () => {
    current?.abort();
    current = new AbortController();
    const { signal } = current;
    const { timeRange } = get();
    const to = Date.now();
    const bounds = { from: to - TIME_RANGE_MS[timeRange], to };
    const live = timeRange === "1h";
    const collections = Object.entries(live ? LIVE : HISTORY);
    set({ loading: true, error: null });

    // Start a new snapshot with the first successful read. A stalled collection
    // must not hide the others or leave old points plotted against a new axis.
    let chartData: Record<string, MetricChartData> = {};
    let failures = 0;
    await Promise.all(collections.map(async ([name, series]) => {
      const collection = `_metrics:${live ? "live" : "history"}:${name}`;
      try {
        const data = await readCharts(collection, series, bounds, live, signal);
        if (signal.aborted) return;
        chartData = { ...chartData, ...data };
        set({ chartData, bounds });
      } catch {
        failures++;
      }
    }));
    if (signal.aborted) return;
    const error = failures === collections.length
      ? "No metrics collections could be read."
      : failures ? "Some metrics collections could not be read." : null;
    set({ chartData, bounds, error, loading: false });
  },

  startPolling: () => {
    clearInterval(pollingIntervalId);
    void get().fetchChartData();
    const interval = get().timeRange === "1h" ? 30_000 : 60_000;
    pollingIntervalId = setInterval(() => { void get().fetchChartData(); }, interval);
  },

  stopPolling: () => {
    current?.abort();
    current = undefined;
    clearInterval(pollingIntervalId);
    pollingIntervalId = undefined;
    set({ bounds: null, loading: false, chartData: {}, error: null });
  },
}));
