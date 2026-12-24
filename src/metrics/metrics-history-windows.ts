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
): Map<number, Sample[]> {
  const windows = new Map<number, Sample[]>();
  const width = config.aggregationIntervalMs;
  // Recover missed ticks while the underlying samples are still retained.
  const retainedWindows = Math.ceil(config.liveRetentionMinutes * 60_000 / width);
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
