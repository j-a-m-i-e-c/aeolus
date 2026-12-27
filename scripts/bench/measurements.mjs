// All times are milliseconds. Nearest rank keeps tail samples observable.
import assert from "node:assert/strict";
import { performance } from "node:perf_hooks";

export function summarize(values) {
  assert.ok(values.length && values.every(n => Number.isFinite(n) && n >= 0), "Invalid timing sample");
  const sorted = [...values].sort((a, b) => a - b);
  const at = p => sorted[Math.ceil(p * sorted.length) - 1];
  return { count: values.length, p50: at(0.50), p95: at(0.95), p99: at(0.99) };
}

// Keep assertions and setup out of the measured interval.
export async function measure(samples, run, check) {
  const warmup = 5;
  const times = [];
  for (let i = 0; i < samples + warmup; i++) {
    const start = performance.now();
    const result = await run(i);
    const elapsed = performance.now() - start;
    check?.(result, i);
    if (i >= warmup) times.push(elapsed);
  }
  return summarize(times);
}

export function compare(before, after) {
  assert.equal(before?.schema, after.schema, "Different benchmark versions");
  assert.deepEqual(before.platform, after.platform, "Re-run on the same hardware and toolchain");
  assert.deepEqual(Object.keys(before.timings).sort(), Object.keys(after.timings).sort(), "Different workloads");
  return Object.fromEntries(Object.entries(after.timings).map(([name, result]) => {
    const base = before.timings[name];
    assert.equal(base.count, result.count, "Different sample counts");
    const deltas = {};
    for (const key of ["p50", "p95", "p99"]) {
      assert.ok(Number.isFinite(base[key]) && base[key] > 0, `Invalid baseline for ${name}`);
      deltas[key] = Number(((result[key] / base[key] - 1) * 100).toFixed(2));
    }
    return [name, deltas];
  }));
}
