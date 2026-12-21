// scripts/h6/event-load-criteria.test.mjs — the F3-E2-C4 load-test criteria (npm run test:h5-harness).
import { test } from "node:test";
import assert from "node:assert/strict";
import { accounting, batchFor, countLogLine, evaluateChurn, evaluateDequeue, evaluateLoad, evaluateRestart, heapCheck, heapTrend, highestPassing, passed } from "./event-load-criteria.mjs";

const MIB = 1048576;
/** A run that passes every primary check at 200/s with 32 subscriptions per emit. */
function good(overrides = {}) {
  const accepted = 120_000;
  return {
    measuredSeconds: 600, quiesced: true, driverSkipped: 0, firesDropped: {},
    loopDelayMs: { p50: 10.1, p99: 21, max: 40 },
    heapAfterGc: [[60, 50 * MIB], [120, 50.5 * MIB], [180, 50.2 * MIB], [240, 50.4 * MIB]],
    emits: { accepted }, emitsTotal: { accepted: accepted + 12_000 },
    outcomes: { enqueued: 1000, delivered: 1000, queue_full: 32 * accepted - 1000 },
    outcomesTotal: { enqueued: 1100, delivered: 1100, queue_full: 32 * (accepted + 12_000) - 1100 },
    dispatchedTotal: 1100, droppedAtDispatchTotal: 32 * (accepted + 12_000) - 1100,
    metrics: { dispatch: { enqueued: 1100, delivered: 1100, queue_full: 32 * (accepted + 12_000) - 1100 }, declared: { accepted: accepted + 12_000 } },
    gate: { maxActive: 10, maxPerRule: 3, maxQueued: 96 },
    consumerExecutions: { failed: [] }, producerExecutions: { failed: [] },
    ...overrides,
  };
}
const failing = (checks) => checks.filter((c) => c.ok === false).map((c) => c.name);

test("batchFor: one emit per run below 80/s, at most five", () => {
  assert.deepEqual([1, 5, 50, 79, 80, 100, 200, 1000].map(batchFor), [1, 1, 1, 1, 2, 2, 5, 5]);
});

test("a run within every bound passes", () => {
  const checks = evaluateLoad(good(), { rate: 200, fanOut: 32 });
  assert.deepEqual(failing(checks), []);
  assert.equal(passed(checks), true);
});

test("each primary criterion fails on its own", () => {
  const cases = [
    [{ loopDelayMs: { p50: 10, p99: 50, max: 60 } }, /event-loop delay p99/],
    [{ heapAfterGc: [[60, 50 * MIB], [120, 55 * MIB], [180, 60 * MIB], [240, 65 * MIB]] }, /heap after GC/],
    [{ emits: { accepted: 100_000 } }, /offered rate/],
    [{ driverSkipped: 3 }, /offered rate/],
    [{ firesDropped: { "Execution gate: dropped (queue full)": 1 } }, /offered rate/],
    [{ emits: { accepted: 120_000, "rate-limited": 4 } }, /no declared emit was refused/],
    [{ outcomes: { enqueued: 1, delivered: 1, not_running: 2 } }, /queue_full only/],
    [{ quiesced: false }, /started or was dropped at dequeue/],
    [{ dispatchedTotal: 1099 }, /emit results agree/],
    [{ metrics: { dispatch: { enqueued: 1100, delivered: 1099, queue_full: 32 * 132_000 - 1100 }, declared: { accepted: 132_000 } } }, /Prometheus/],
    [{ metrics: { dispatch: { enqueued: 1100, delivered: 1100, queue_full: 32 * 132_000 - 1100 }, declared: { accepted: 131_999 } } }, /Prometheus/],
    [{ gate: { maxActive: 11, maxPerRule: 3, maxQueued: 0 } }, /gate bounds/],
    [{ gate: { maxActive: 10, maxPerRule: 4, maxQueued: 0 } }, /gate bounds/],
    [{ consumerExecutions: { failed: [{ reason: "timeout", n: 1 }] } }, /no execution failed/],
  ];
  for (const [overrides, pattern] of cases) {
    const names = failing(evaluateLoad(good(overrides), { rate: 200, fanOut: 32 }));
    assert.ok(names.some((n) => pattern.test(n)), `${JSON.stringify(overrides)} → ${names}`);
  }
  // Fan-out: one subscription short.
  assert.ok(failing(evaluateLoad(good(), { rate: 200, fanOut: 31 })).some((n) => /approved subscriptions/.test(n)));
});

test("heap: a flat or noisy series passes, steady growth fails, fewer than three samples is not measured", () => {
  assert.equal(heapTrend([[60, 1], [120, 2]]), null);
  assert.equal(heapCheck([[60, MIB]]).ok, null);
  assert.equal(passed([heapCheck([[60, MIB]])]), true);
  assert.equal(heapCheck([[60, 80 * MIB], [120, 83 * MIB], [180, 79 * MIB], [240, 82 * MIB]]).ok, true);
  const growing = Array.from({ length: 10 }, (_, i) => [60 * (i + 1), (60 + i) * MIB]);
  assert.equal(heapCheck(growing).ok, false);
  assert.ok(Math.abs(heapTrend(growing).slopeMiBPerMin - 1) < 1e-9);
  // 5 % of a large heap is allowed.
  assert.equal(heapCheck([[60, 200 * MIB], [120, 204 * MIB], [180, 209 * MIB]]).ok, true);
});

test("highestPassing picks the highest rate whose checks pass", () => {
  const rung = (rate, ok) => ({ rate, checks: [{ name: "x", ok, detail: "" }] });
  assert.equal(highestPassing([rung(200, false), rung(100, false), rung(50, true)]), 50);
  assert.equal(highestPassing([rung(200, false)]), null);
  assert.equal(highestPassing([rung(20, true), rung(200, true)]), 200);
});

test("accounting needs no fan-out when subscriptions change during the run", () => {
  const checks = accounting(good({ outcomesTotal: { enqueued: 1100, delivered: 1000, superseded: 100, queue_full: 5 }, droppedAtDispatchTotal: 5, metrics: { dispatch: { enqueued: 1100, delivered: 1000, superseded: 100, queue_full: 5 }, declared: { accepted: 132_000 } } }), {});
  assert.deepEqual(failing(checks), []);
});

test("dequeue: a start after a withdrawal or on a replaced generation fails", () => {
  const base = {
    ...good({ outcomes: { enqueued: 10, delivered: 9, superseded: 1, queue_full: 3 } }),
    outcomesTotal: { enqueued: 10, delivered: 9, superseded: 1 }, dispatchedTotal: 10, droppedAtDispatchTotal: 0,
    metrics: { dispatch: { enqueued: 10, delivered: 9, superseded: 1 }, declared: { accepted: 132_000 } },
    marks: { withdrawQueued: 12, replaceQueued: 9, withdrawn: [{ status: "withdrawn", http: 200, at: 5 }], replaced: [{ http: 200, before: 1, after: 2, approved: 10 }] },
    violations: { afterWithdrawal: 0, oldGenerationAfterReplacement: 0, newGenerationStarts: 40, supersededWithdrawn: 12 },
    track: { duplicateStarts: 0, foreignStarts: 0 },
  };
  assert.deepEqual(failing(evaluateDequeue(base, { producers: 10 })), []);
  assert.ok(failing(evaluateDequeue({ ...base, violations: { ...base.violations, afterWithdrawal: 1 } }, { producers: 10 })).some((n) => /withdrawn subscription/.test(n)));
  assert.ok(failing(evaluateDequeue({ ...base, violations: { ...base.violations, oldGenerationAfterReplacement: 1 } }, { producers: 10 })).some((n) => /replaced generation/.test(n)));
  assert.ok(failing(evaluateDequeue({ ...base, marks: { ...base.marks, withdrawQueued: 0 } }, { producers: 10 })).some((n) => /queued for the consumers when their approvals/.test(n)));
  assert.ok(failing(evaluateDequeue({ ...base, marks: { ...base.marks, replaced: [{ http: 200, before: 1, after: 2, approved: 9 }] } }, { producers: 10 })).some((n) => /kept their approvals/.test(n)));
  assert.ok(failing(evaluateDequeue({ ...base, violations: { ...base.violations, supersededWithdrawn: 11 } }, { producers: 10 })).some((n) => /dropped at dequeue/.test(n)));
  assert.ok(failing(evaluateDequeue({ ...base, marks: { ...base.marks, withdrawn: [{ status: "withdrawn", http: 200, at: null }] } }, { producers: 10 })).some((n) => /committed through the route/.test(n)));
});

test("restart: a delivery of an event from before the kill fails", () => {
  const after = { ...good(), approvedAtStart: 320, starts: 50, track: { foreignStarts: 0, duplicateStarts: 0 } };
  const killed = { queued: 90, active: 10, emitted: 400 };
  assert.deepEqual(failing(evaluateRestart(killed, after, { fanOut: 32, producers: 10 })).filter((n) => !/approved subscriptions/.test(n)), []);
  assert.ok(failing(evaluateRestart(killed, { ...after, track: { foreignStarts: 1, duplicateStarts: 0 } }, { fanOut: 32, producers: 10 })).some((n) => /before the kill/.test(n)));
  assert.ok(failing(evaluateRestart({ ...killed, queued: 0 }, after, { fanOut: 32, producers: 10 })).some((n) => /killed with deliveries queued/.test(n)));
  assert.ok(failing(evaluateRestart(killed, { ...after, approvedAtStart: 319 }, { fanOut: 32, producers: 10 })).some((n) => /approval stands/.test(n)));
});

test("churn: the map bound, the quiet sweep and the rate bounds", () => {
  const result = {
    sinceDriveStart: 80, emitsTotal: { accepted: 16_000, "rate-limited": 9000 }, metrics: { declared: { accepted: 16_000, rate_limited: 9000 } }, marks: {},
    limiter: { keys: 2300, maxSize: 1601, sweepAbove: 1600, sweeps: 40, beforeQuiet: 900, afterQuiet: 32, maxAcceptedPerKey: 12,
      synthetic: { maxSize: 1601, sweepAbove: 1600, sweeps: 600, size: 400, accepted: 600, seconds: 1.2, heapDeltaBytes: 200_000 } },
  };
  assert.deepEqual(failing(evaluateChurn(result)), []);
  const broken = (patch) => failing(evaluateChurn({ ...result, limiter: { ...result.limiter, ...patch } }));
  assert.ok(broken({ keys: 1024 }).some((n) => /more than 1,024/.test(n)));
  assert.ok(broken({ maxSize: 1602 }).some((n) => /sweep threshold/.test(n)));
  assert.ok(broken({ afterQuiet: 33 }).some((n) => /quiet refill window/.test(n)));
  assert.ok(broken({ afterQuiet: null }).some((n) => /quiet refill window/.test(n)));
  assert.ok(broken({ synthetic: { ...result.limiter.synthetic, accepted: 641 } }).some((n) => /synthetic: accepted/.test(n)));
  assert.ok(failing(evaluateChurn({ ...result, emitsTotal: { accepted: 16_401, "rate-limited": 1 }, metrics: { declared: { accepted: 16_401, rate_limited: 1 } } })).some((n) => /installation bound/.test(n)));
});

test("countLogLine folds ids and numbers and names the level", () => {
  const counts = {};
  countLogLine(counts, JSON.stringify({ level: 40, msg: "Execution gate: request dropped (queue full)" }));
  countLogLine(counts, JSON.stringify({ level: 30, msg: "POST /api/automations/0f8fad5b-d9cb-469f-a165-70867728950e/fire 200 4ms" }));
  countLogLine(counts, JSON.stringify({ level: 30, msg: "POST /api/automations/7c9e6679-7425-40de-944b-e07fc1f90ae7/fire 200 12ms" }));
  countLogLine(counts, "not json");
  assert.deepEqual(counts, { "warn Execution gate: request dropped (queue full)": 1, "info POST /api/automations/<id>/fire # #ms": 2, "(not JSON)": 1 });
});
