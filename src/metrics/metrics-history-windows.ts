import type { DataStore, DataRecord } from "../data-store/data-store.js";
import type { ValidatedMetricsHistoryConfig } from "./metrics-history-config.js";

export type Sample = Pick<DataRecord, "timestamp" | "payload">;

/**
 * Live samples describe intervals ending at their timestamps. Partition the
 * retained samples into (start, end] windows, oldest first. New counter samples
 * carry deltas, so one of them can report a measured count. A baseline or
 * reset alone, a legacy rate alone and a single gauge still cannot.
 */
export function closedWindows(
  store: DataStore,
  config: ValidatedMetricsHistoryConfig,
  live: string,
  history: string,
  through: number,
  now: number,
): Map<number, Sample[]> {
  const windows = new Map<number, Sample[]>();
  const width = config.aggregationIntervalMs;
  // Recover missed ticks while the underlying samples are still retained.
  // A saved shorter policy narrows the aligned recovery horizon. A longer
  // or unlimited policy does not expand the existing bounded read.
  const savedDays = store.getCollectionRetentionDays(live);
  const configured = config.liveRetentionMinutes * 60_000;
  const saved = (savedDays ?? Infinity) * 86_400_000;
  const retainedWindows = Math.ceil(Math.min(configured, saved) / width);
  // Rounding a shorter policy up to a whole window must not revive one
  // whose last possible sample is already outside that policy.
  const earliestEnd = saved < configured ? now - saved : -Infinity;
  let after = through - Math.max(1, retainedWindows) * width;
  // Older records were inserted at aggregation time, possibly after the
  // window closed. The logical end is stored in the payload in both formats.
  const committed = store.query(history, { from: Math.floor(after) + 1, to: through + width });
  if (!("records" in committed)) return windows;
  for (const { payload, timestamp } of committed.records) {
    const end = payload.timestamp;
    if (typeof end === "number" && Number.isFinite(end) && end <= timestamp) after = Math.max(after, end);
  }
  if (after >= through) return windows;

  // The shared Data Store API has inclusive bounds. Keep that contract.
  const source = store.query(live, { from: Math.floor(after) + 1, to: through });
  if (!("records" in source)) return windows;
  for (const sample of source.records) {
    const end = Math.ceil(sample.timestamp / width) * width;
    if (end < earliestEnd) continue;
    const batch = windows.get(end);
    if (batch) batch.push(sample);
    else windows.set(end, [sample]);
  }
  for (const [end, samples] of windows) {
    const measured = samples.some(({ payload }) =>
      Number.isFinite(payload.requestDelta) || Number.isFinite(payload.executionDelta));
    const legacyOrGauge = samples.some(({ payload }) =>
      payload.requestDelta === undefined && payload.executionDelta === undefined);
    if (!measured && (samples.length < 2 || !legacyOrGauge)) windows.delete(end);
  }
  // Data Store queries return newest first. Stop on an insert failure before
  // advancing that series beyond a gap, leaving it eligible for the next pass.
  return new Map([...windows].sort(([a], [b]) => a - b));
}

/** Legacy samples only recorded the rate. Never rescale a measured count on restart. */
export function counterTotal(
  samples: Sample[],
  field: "execution" | "error" | "request",
  intervalSeconds: number,
): number {
  return samples.reduce((total, { payload }) => {
    const delta = payload[`${field}Delta`];
    if (delta !== undefined) return total + Number(delta ?? 0);
    return total + Number(payload[`${field}Rate`] ?? 0) * intervalSeconds;
  }, 0);
}

/**
 * Describe observed sampling, never a guarantee that every event was recorded.
 * Each nominal (start, end] sampling slot must contain an observation. Extra
 * samples cannot compensate for a gap or establish a previous cadence.
 */
export function windowCoverage(
  samples: Sample[], end: number, config: ValidatedMetricsHistoryConfig,
  series: "system" | "mqtt" | "automations" | "http",
) {
  const windowStart = end - config.aggregationIntervalMs;
  const interval = config.samplingIntervalMs;
  const slots = new Set<number>();
  let firstSampleAt = end;
  let lastSampleAt = windowStart;
  let missingDelta = false;
  let legacy = false;
  const counters = series === "http" ? ["requestDelta"] : series === "automations" ? ["executionDelta", "errorDelta"] : [];
  for (const { timestamp, payload } of samples) {
    firstSampleAt = Math.min(firstSampleAt, timestamp);
    lastSampleAt = Math.max(lastSampleAt, timestamp);
    slots.add(Math.ceil((timestamp - windowStart) / interval));
    for (const key of counters) {
      if (payload[key] === undefined) legacy = true;
      else if (!Number.isFinite(payload[key])) missingDelta = true;
    }
  }

  const expected = config.aggregationIntervalMs / interval;
  let status: "sampled" | "partial" | "unknown" = "sampled";
  if (missingDelta || slots.size < Math.floor(expected)) status = "partial";
  else if (legacy || !Number.isInteger(expected) || slots.size !== samples.length) status = "unknown";
  return { windowStart, firstSampleAt, lastSampleAt, sampleCount: samples.length, status };
}
