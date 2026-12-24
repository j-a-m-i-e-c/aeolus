// frontend/src/lib/series.ts — shared measurement and scale helpers for history charts

/**
 * Keys that carry a sample's own time coordinate rather than a measurement.
 *
 * A record already has its own `timestamp` column, so a payload that repeats the
 * time as a field would otherwise be charted as a series of epoch milliseconds —
 * flattening every real measurement against a y-axis in the trillions. This set
 * is deliberately small and explicit rather than a pattern match, so a field
 * legitimately named e.g. `uptime` is still charted.
 */
const TIME_FIELD_NAMES: ReadonlySet<string> = new Set([
  "timestamp",
  "ts",
  "time",
  "datetime",
  "recordedat",
  "observedat",
]);

/** Samples inspected while discovering fields, so detection stays O(1) in collection size. */
export const DEFAULT_FIELD_SAMPLE_LIMIT = 25;

/** True when `key` names a sample's time coordinate rather than a measurement series. */
export function isTimeField(key: string): boolean {
  return TIME_FIELD_NAMES.has(key.toLowerCase());
}

/**
 * Detect the numeric measurement fields present across a set of samples.
 *
 * Each sample is a flat bag of fields — a Data Store record `payload` or a
 * device-history `state`. Fields are returned in first-seen order and capped at
 * `maxFields` so a caller's colour palette is never exceeded.
 *
 * Several samples are inspected rather than stopping at the first one that has
 * any numeric field, because a device or automation may omit a field from an
 * individual sample; stopping early would hide that series permanently.
 */
export function detectNumericFields(
  samples: readonly Record<string, unknown>[],
  options?: { maxFields?: number; sampleLimit?: number },
): string[] {
  const maxFields = options?.maxFields ?? Infinity;
  const sampleLimit = options?.sampleLimit ?? DEFAULT_FIELD_SAMPLE_LIMIT;
  const fields = new Set<string>();

  const inspected = Math.min(samples.length, sampleLimit);
  for (let i = 0; i < inspected; i++) {
    for (const [key, value] of Object.entries(samples[i])) {
      if (isTimeField(key)) continue;
      if (typeof value !== "number" || !isFinite(value)) continue;
      fields.add(key);
      // Stop as soon as the palette is full; further fields could not be drawn.
      if (fields.size >= maxFields) return Array.from(fields);
    }
  }

  return Array.from(fields);
}

/** Both history charts pass the finite bounds of the visible measurements. */
export function measurementTicks(min: number, max: number): number[] {
  const targetTicks = 5;
  if (min === max) {
    const padding = Math.max(1, Math.abs(min) * Number.EPSILON);
    return [min - padding, min, min + padding].filter(Number.isFinite);
  }

  const range = max - min;
  const roughStep = range / (targetTicks - 1);
  const magnitude = Math.pow(10, Math.floor(Math.log10(roughStep)));
  const residual = roughStep / magnitude;

  let niceStep: number;
  if (residual <= 1.5) niceStep = magnitude;
  else if (residual <= 3) niceStep = 2 * magnitude;
  else if (residual <= 7) niceStep = 5 * magnitude;
  else niceStep = 10 * magnitude;

  const niceMin = Math.floor(min / niceStep) * niceStep;
  const niceMax = Math.ceil(max / niceStep) * niceStep;

  // At large offsets adding a small step can leave a float unchanged.
  // Iterate by index and use the actual endpoints if rounding loses precision.
  const count = Math.round((niceMax - niceMin) / niceStep) + 1;
  if (!Number.isFinite(count) || count < 2 || count > 2 * targetTicks) return [min, max];
  const ticks: number[] = [];
  for (let i = 0; i < count; i++) {
    const tick = parseFloat((niceMin + i * niceStep).toPrecision(12));
    if (!Number.isFinite(tick) || (i > 0 && tick <= ticks[i - 1])) return [min, max];
    ticks.push(tick);
  }
  // Rounding must not move an endpoint inside the observed range.
  return ticks[0] > min || ticks[ticks.length - 1] < max ? [min, max] : ticks;
}

/** Position a measurement even when the span between finite endpoints overflows. */
export function measurementFraction(value: number, min: number, max: number): number {
  if (max === min) return 0.5;
  const span = max - min;
  return Number.isFinite(span)
    ? (value - min) / span
    : (value / 2 - min / 2) / (max / 2 - min / 2);
}
