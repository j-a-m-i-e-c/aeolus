// frontend/src/lib/series.test.ts — measurement and scale helpers

import { describe, expect, it } from "vitest";
import { detectNumericFields, isTimeField, measurementFraction, measurementTicks } from "./series";

describe("isTimeField", () => {
  it("recognises a sample's own time coordinate regardless of casing", () => {
    expect(isTimeField("timestamp")).toBe(true);
    expect(isTimeField("Timestamp")).toBe(true);
    expect(isTimeField("recordedAt")).toBe(true);
    expect(isTimeField("ts")).toBe(true);
  });

  it("does not claim an ordinary measurement that merely mentions time", () => {
    expect(isTimeField("uptime")).toBe(false);
    expect(isTimeField("runtimeHours")).toBe(false);
    expect(isTimeField("header")).toBe(false);
  });
});

describe("detectNumericFields", () => {
  it("returns numeric fields in first-seen order", () => {
    const fields = detectNumericFields([{ header: 58, shedCatchment: 72, house: 40 }]);
    expect(fields).toEqual(["header", "shedCatchment", "house"]);
  });

  it("excludes a repeated time coordinate so the y-axis stays on the measurements", () => {
    const fields = detectNumericFields([
      { timestamp: 1_700_000_000_000, recordedAt: 1_700_000_000_000, header: 58 },
    ]);
    expect(fields).toEqual(["header"]);
  });

  it("ignores non-numeric and non-finite values", () => {
    const fields = detectNumericFields([
      { label: "shed", ok: true, broken: NaN, ratio: Infinity, level: 12 },
    ]);
    expect(fields).toEqual(["level"]);
  });

  it("finds a field that only appears in a later sample", () => {
    // Stopping at the first sample with any numeric field would hide `flow`
    // permanently whenever a device omits it from one reading.
    const fields = detectNumericFields([{ header: 58 }, { header: 60, flow: 12 }]);
    expect(fields).toEqual(["header", "flow"]);
  });

  it("caps the result at the caller's palette size", () => {
    const fields = detectNumericFields([{ a: 1, b: 2, c: 3, d: 4 }], { maxFields: 2 });
    expect(fields).toEqual(["a", "b"]);
  });

  it("inspects only a bounded number of samples", () => {
    const samples = [
      ...Array.from({ length: 40 }, () => ({ header: 1 })),
      { lateField: 2 },
    ];
    const fields = detectNumericFields(samples, { sampleLimit: 5 });
    expect(fields).toEqual(["header"]);
  });

  it("returns nothing for an empty set of samples", () => {
    expect(detectNumericFields([])).toEqual([]);
  });
});

describe("measurement scales", () => {
  it("keeps familiar round ticks and centres a constant reading", () => {
    expect(measurementTicks(11, 29)).toEqual([10, 15, 20, 25, 30]);
    expect(measurementTicks(5, 5)).toEqual([4, 5, 6]);
    expect(measurementFraction(5, 4, 6)).toBe(0.5);
  });

  it.each([
    [0.3, 0.1 + 0.2], // Adding the computed step to 0.3 rounds back to 0.3.
    [1, 1 + Number.EPSILON],
    [1e16, 1e16 + 2],
    [0, Number.MIN_VALUE],
    [-Number.MAX_VALUE, Number.MAX_VALUE],
    [Number.MAX_VALUE, Number.MAX_VALUE],
  ])("bounds the tick count and covers finite readings %s to %s", (low, high) => {
    const ticks = measurementTicks(low, high);
    expect(ticks.length).toBeGreaterThanOrEqual(2);
    expect(ticks.length).toBeLessThanOrEqual(10);
    expect(ticks.every((tick, i) => Number.isFinite(tick) && (!i || tick > ticks[i - 1]))).toBe(true);
    expect(ticks[0]).toBeLessThanOrEqual(low);
    expect(ticks[ticks.length - 1]).toBeGreaterThanOrEqual(high);
    const positions = ticks.map(tick => measurementFraction(tick, ticks[0], ticks[ticks.length - 1]));
    expect(positions[0]).toBe(0);
    expect(positions[positions.length - 1]).toBe(1);
  });
});
