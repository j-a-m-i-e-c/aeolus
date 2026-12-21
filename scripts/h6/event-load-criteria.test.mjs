// scripts/h6/event-load-criteria.test.mjs — the F3-E2-C4 load-test criteria (npm run test:h5-harness).
import { test } from "node:test";
import assert from "node:assert/strict";
import { accounting, batchFor, completionCheck, countLogLine, earlyStop, evaluateBroker, evaluateChurn, evaluateDequeue, evaluateLoad, evaluateOverload, evaluateRestart, FORMAL_PRACTICAL_PLAN, acceptanceHeadline, heapCheck, heapTrend, passed, planDeviations, practicalVerdict, searchHighestPassing, verdict } from "./event-load-criteria.mjs";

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
    completion: { fresh: true, quiesced: true, historyTotal: 1100, startsTotal: 1100, delivered: 1100 },
    ...overrides,
  };
}
const failing = (checks) => checks.filter((c) => c.ok === false).map((c) => c.name);
const ALL_SCENARIOS = () => Object.fromEntries(["broker-outage", "withdraw-and-replace", "kill-and-restart", "bucket-churn"].map((n) => [n, { checks: [{ name: "x", ok: true, detail: "" }] }]));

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

test("earlyStop: three consecutive windows at or above 50 ms, never fewer, and a passing window resets the run", () => {
  const stop = earlyStop();
  assert.deepEqual([60, 49.9, 50, 70].map((w) => stop.add(w)), [false, false, false, false]);
  assert.equal(stop.add(51), true);
  assert.deepEqual(stop.windows, [60, 49.9, 50, 70, 51]);
  assert.match(stop.rule, /3 consecutive 10 s windows with p99 ≥ 50 ms/);
  const never = earlyStop();
  for (let i = 0; i < 20; i++) assert.equal(never.add(i % 2 ? 80 : 10), false);
});

test("searchHighestPassing: the lowest rate first, then a binary search below the bound", async () => {
  const rates = [1, 2, 5, 10, 20, 50, 100, 200];
  const runs = (limit) => { const ran = []; return { ran, run: async (i) => { ran.push(rates[i]); return rates[i] <= limit; } }; };
  let r = runs(20);
  assert.equal(await searchHighestPassing(rates, 7, r.run), 4);
  assert.deepEqual(r.ran, [1, 20, 100, 50]);
  r = runs(0);
  assert.equal(await searchHighestPassing(rates, 7, r.run), -1);
  assert.deepEqual(r.ran, [1]);
  r = runs(1000);
  assert.equal(await searchHighestPassing(rates, 7, r.run), 7);
  // Bounded by a smaller fan-out's best: never above it.
  r = runs(1000);
  assert.equal(await searchHighestPassing(rates, 2, r.run), 2);
  assert.ok(r.ran.every((x) => x <= 5));
  r = runs(1000);
  assert.equal(await searchHighestPassing(rates, 0, r.run), 0);
  assert.deepEqual(r.ran, [1]);
});

test("verdict: PASSED only for fan-out 32 passing screening and the soak", () => {
  const s = (fanOut, rate, status) => ({ fanOut, rate, status });
  const screened = [s(1, 1, "pass"), s(1, 20, "pass"), s(4, 1, "pass"), s(8, 1, "fail"), s(32, 1, "fail")];
  const failed = verdict({ screened, soak: s(4, 1, "pass") });
  assert.equal(failed.result, "FAILED");
  assert.match(failed.reason, /fan-out 32 failed screening/);
  assert.deepEqual(failed.envelope, { 1: 20, 4: 1, 8: null, 32: null });
  assert.equal(verdict({ screened: [...screened.slice(0, 4), s(32, 2, "pass")], soak: s(32, 2, "fail") }).result, "FAILED");
  assert.match(verdict({ screened: [s(32, 2, "pass")], soak: null }).reason, /no soak/);
  assert.deepEqual(verdict({ screened: [s(32, 2, "pass"), s(32, 5, "fail")], soak: s(32, 2, "pass") }), { result: "PASSED", decision13Rate: 2, envelope: { 32: 2 }, reason: "fan-out 32 at 2/s passed screening and the soak" });
  assert.match(verdict({ screened: [s(4, 1, "pass")], soak: s(4, 1, "pass") }).reason, /not screened/);
});

test("broker scenario: the failure counter must equal the emits that reported the broker, and logging is once a minute", () => {
  const result = {
    ...good(), sinceDriveStart: 80, marks: { reconnected: true },
    broker: { real: false, refused: 700, startsWhileDown: 3000, replayedRecordedCopies: 0 },
    track: { duplicateStarts: 0, foreignStarts: 0 },
    logs: { brokerErrors: 1 },
  };
  result.metrics = { ...result.metrics, brokerCopyFailures: { declared: 700 } };
  assert.deepEqual(failing(evaluateBroker(result, { fanOut: 32 })), []);
  assert.ok(failing(evaluateBroker({ ...result, metrics: { ...result.metrics, brokerCopyFailures: { declared: 699 } } }, { fanOut: 32 })).some((n) => /broker_copy_failures_total/.test(n)));
  assert.ok(failing(evaluateBroker({ ...result, logs: { brokerErrors: 40 } }, { fanOut: 32 })).some((n) => /once a minute/.test(n)));
});

test("practicalVerdict: 1, 2 and 4 consumers required, 8 measured only, a full soak, safe overload and the scenarios", () => {
  const s = (fanOut, rate, status, measuredSeconds = 60, stoppedEarly = false, heapOk = null) => ({ fanOut, rate, status, measuredSeconds, stoppedEarly, heapOk });
  const screened = [s(1, 1, "pass"), s(1, 50, "pass"), s(2, 1, "pass"), s(2, 20, "pass"), s(4, 1, "pass"), s(4, 20, "pass"), s(8, 1, "fail")];
  const soak = (rate, status = "pass", seconds = 601, early = false) => s(4, rate, status, seconds, early, true);
  const ok = practicalVerdict({ screened, soaks: [soak(20)], overload: { passed: true }, scenarios: ALL_SCENARIOS() });
  assert.deepEqual(ok, {
    result: "PASSED", formal: true, acceptance: "PASSED", deviations: [],
    reason: "realistic fan-outs pass, the soak passed and overload degrades safely",
    limits: { 1: 50, 2: 20, 4: 20, 8: null }, soakConfirmed: { fanOut: 4, rate: 20, seconds: 601 },
  });
  // A soak that failed at the limit but passed one rate lower confirms the lower rate.
  assert.deepEqual(practicalVerdict({ screened, soaks: [soak(20, "fail"), soak(10)], overload: { passed: true }, scenarios: ALL_SCENARIOS() }).soakConfirmed, { fanOut: 4, rate: 10, seconds: 601 });
  const fails = (args) => practicalVerdict({ screened, soaks: [soak(20)], overload: { passed: true }, scenarios: ALL_SCENARIOS(), ...args });
  assert.match(fails({ screened: screened.filter((e) => e.fanOut !== 2).concat(s(2, 1, "fail")) }).reason, /2 consumers failed/);
  assert.match(fails({ soaks: [soak(20, "fail")] }).reason, /no soak of 4 consumers passed/);
  assert.match(fails({ soaks: [] }).reason, /no soak/);
  assert.match(fails({ overload: { passed: false } }).reason, /degrade safely/);
  assert.match(fails({ overload: null }).reason, /not run/);
  const brokenScenario = { ...ALL_SCENARIOS(), "kill-and-restart": { checks: [{ name: "x", ok: false, detail: "" }] } };
  assert.match(fails({ scenarios: brokenScenario }).reason, /scenarios failed: kill-and-restart/);
  const { "bucket-churn": _dropped, ...three } = ALL_SCENARIOS();
  assert.match(fails({ scenarios: three }).reason, /scenarios not run: bucket-churn/);
  assert.match(fails({ scenarios: {} }).reason, /scenarios not run: broker-outage, withdraw-and-replace, kill-and-restart, bucket-churn/);
  // The informational fan-out must still have been measured.
  assert.match(fails({ screened: screened.filter((e) => e.fanOut !== 8) }).reason, /8 consumers were not measured/);
  assert.match(fails({ screened: screened.filter((e) => e.fanOut !== 8).concat({ fanOut: 8, rate: 1, status: "not-run" }) }).reason, /8 consumers were not measured/);
  for (const args of [{ soaks: [] }, { overload: null }, { scenarios: brokenScenario }, { scenarios: three }]) {
    assert.equal(fails(args).result, "FAILED");
    assert.equal(fails(args).acceptance, "FAILED");
  }
});

test("practicalVerdict: a soak counts only for the largest required fan-out over its full window", () => {
  const screened = [1, 2, 4, 8].map((fanOut) => ({ fanOut, rate: 5, status: fanOut === 8 ? "fail" : "pass" }));
  const base = { screened, overload: { passed: true }, scenarios: ALL_SCENARIOS() };
  const soak = (patch) => ({ fanOut: 4, rate: 5, status: "pass", measuredSeconds: 601, stoppedEarly: false, heapOk: true, ...patch });
  assert.equal(practicalVerdict({ ...base, soaks: [soak({})] }).result, "PASSED");
  assert.equal(practicalVerdict({ ...base, soaks: [soak({ fanOut: 2 })] }).result, "FAILED");
  assert.equal(practicalVerdict({ ...base, soaks: [soak({ measuredSeconds: 120 })] }).result, "FAILED");
  assert.equal(practicalVerdict({ ...base, soaks: [soak({ stoppedEarly: true })] }).result, "FAILED");
  assert.equal(practicalVerdict({ ...base, soaks: [soak({ measuredSeconds: undefined })] }).result, "FAILED");
  assert.match(practicalVerdict({ ...base, soaks: [soak({ measuredSeconds: 120 })] }).reason, /passed its full 600 s.*120 s/);
  // The window boundary is exact: 599.999 s of a 600 s soak does not count, 600 s does.
  assert.equal(practicalVerdict({ ...base, soaks: [soak({ measuredSeconds: 594 })] }).result, "FAILED");
  assert.equal(practicalVerdict({ ...base, soaks: [soak({ measuredSeconds: 599.999 })] }).result, "FAILED");
  assert.equal(practicalVerdict({ ...base, soaks: [soak({ measuredSeconds: 600 })] }).result, "PASSED");
  assert.equal(practicalVerdict({ ...base, soaks: [soak({ measuredSeconds: 600 })] }).acceptance, "PASSED");
  // Missing soak samples: a soak whose heap trend could not be measured does not count, nor one whose heap grew.
  assert.equal(practicalVerdict({ ...base, soaks: [soak({ heapOk: null })] }).result, "FAILED");
  assert.match(practicalVerdict({ ...base, soaks: [soak({ heapOk: null })] }).reason, /heap not measured/);
  assert.match(practicalVerdict({ ...base, soaks: [soak({ heapOk: false })] }).reason, /heap grew/);
});

const FORMAL_RUN = () => ({
  kind: "practical", only: null, fanouts: [1, 2, 4, 8], rates: [1, 2, 5, 10, 20, 50, 100, 200], screen: { warmupSeconds: 30, seconds: 60 }, failWindows: 3,
  soak: { warmupSeconds: 60, seconds: 600 }, overload: { rate: 200, seconds: 60, recoverySeconds: 20 }, scenarios: { seconds: 60, rate: 200 },
  broker: "real", hardware: { raspberryPi: true, model: "Raspberry Pi 5 Model B Rev 1.0" },
});

test("planDeviations: the formal plan on a Pi with a real broker has none; each change is named", () => {
  assert.deepEqual(planDeviations(FORMAL_RUN()), []);
  assert.deepEqual(FORMAL_PRACTICAL_PLAN.fanouts, FORMAL_RUN().fanouts);
  const cases = [
    [{ fanouts: [1] }, /--fanouts 1 \(formal: 1,2,4,8\)/],
    [{ fanouts: [1, 2, 4] }, /--fanouts/],
    [{ rates: [1, 5] }, /--rates 1,5/],
    [{ screen: { warmupSeconds: 15, seconds: 30 } }, /screening 15 \+ 30 s/],
    [{ failWindows: 2 }, /--fail-windows 2/],
    [{ soak: null }, /--no-soak/],
    [{ soak: { warmupSeconds: 60, seconds: 60 } }, /soak 60 \+ 60 s \(formal: 60 \+ 600 s\)/],
    [{ overload: { rate: 200, seconds: 20, recoverySeconds: 10 } }, /overload 200\/s for 20 s/],
    [{ scenarios: { seconds: 30, rate: 200 } }, /scenarios 200\/s for 30 s/],
    [{ only: "screen" }, /--only screen/],
    [{ kind: "benchmark" }, /benchmark run/],
    [{ broker: "recording" }, /recording publisher/],
    [{ hardware: { raspberryPi: false, model: "AMD Ryzen 7 9700X, x64" } }, /not Raspberry Pi hardware \(AMD Ryzen 7 9700X, x64\)/],
  ];
  for (const [patch, pattern] of cases) {
    const d = planDeviations({ ...FORMAL_RUN(), ...patch });
    assert.equal(d.length, 1, `${JSON.stringify(patch)} → ${d.join(" | ")}`);
    assert.match(d[0], pattern);
  }
});

test("regression: --fanouts 1 with a short soak whose checks pass is a custom run, never C4 acceptance", () => {
  const run = { ...FORMAL_RUN(), fanouts: [1], soak: { warmupSeconds: 10, seconds: 60 } };
  const deviations = planDeviations(run);
  assert.equal(deviations.length, 2);
  // As event-load.mjs calls it for that run: required filtered to [1], the run's own soak length.
  const v = practicalVerdict({
    screened: [{ fanOut: 1, rate: 50, status: "pass" }], soaks: [{ fanOut: 1, rate: 50, status: "pass", measuredSeconds: 60, stoppedEarly: false, heapOk: true }],
    overload: { passed: true }, scenarios: ALL_SCENARIOS(), required: [1], extra: [], soakSeconds: 60, deviations,
  });
  assert.equal(v.result, "PASSED");
  assert.equal(v.formal, false);
  assert.equal(v.acceptance, "NOT ASSESSED");
  const headline = acceptanceHeadline({ kind: "practical", deviations, verdict: v }).join("\n");
  assert.match(headline, /^\*\*Custom run: not C4 acceptance \(C4 acceptance: NOT ASSESSED\)\.\*\*/);
  assert.match(headline, /--fanouts 1/);
  assert.match(headline, /soak 10 \+ 60 s/);
  assert.doesNotMatch(headline, /formal plan\): PASSED/);
  // The same checks on the formal plan are C4 acceptance.
  const formal = practicalVerdict({ screened: [1, 2, 4, 8].map((fanOut) => ({ fanOut, rate: 5, status: "pass" })), soaks: [{ fanOut: 4, rate: 5, status: "pass", measuredSeconds: 601, stoppedEarly: false, heapOk: true }], overload: { passed: true }, scenarios: ALL_SCENARIOS() });
  assert.equal(formal.acceptance, "PASSED");
  assert.match(acceptanceHeadline({ kind: "practical", deviations: [], verdict: formal })[0], /^\*\*C4 practical validation \(formal plan\): PASSED\.\*\*/);
});

test("acceptanceHeadline: partial, benchmark and stress runs are never C4 acceptance", () => {
  assert.match(acceptanceHeadline({ kind: "practical", deviations: ["--only screen (formal: every part)"], verdict: null }).join(" "), /Custom run: not C4 acceptance.*No practical verdict/);
  assert.match(acceptanceHeadline({ kind: "benchmark", deviations: ["benchmark run (not the practical plan)"], verdict: null })[0], /Benchmark run: not C4 acceptance/);
  assert.match(acceptanceHeadline({ kind: "stress", deviations: ["stress run (not the practical plan)"], verdict: null })[0], /Stress run: not C4 acceptance/);
  const failedCustom = acceptanceHeadline({ kind: "practical", deviations: ["x"], verdict: { result: "FAILED", reason: "no soak was run" } }).join(" ");
  assert.match(failedCustom, /own checks: FAILED \(no soak was run\)/);
});

test("evaluateOverload: bounded, unauthorized work refused, and recovery", () => {
  const base = {
    ...good({ outcomes: { enqueued: 100, delivered: 100, queue_full: 900 } }),
    gate: { maxActive: 10, maxPerRule: 3, maxQueued: 96 },
    track: { foreignStarts: 0, duplicateStarts: 0 },
    recovery: { drainMs: 900, quiesced: true, idleLoopDelayMs: { p50: 10, p99: 11, max: 20 }, healthIdleMs: [3, 4, 5], healthDuringOverloadMs: [600, 700],
      heapAtStart: 40 * MIB, heapAfterRecovery: 41 * MIB, rssAtStart: 300 * MIB, rssAfterRecovery: 310 * MIB,
      probe: { expected: 32, started: 32, ms: 190, quiescedAfter: true }, unapprovedExecutions: 0, forgedInjected: 3000 },
  };
  assert.deepEqual(failing(evaluateOverload(base, { fanOut: 32 })), []);
  const r = (patch) => failing(evaluateOverload({ ...base, recovery: { ...base.recovery, ...patch } }, { fanOut: 32 }));
  assert.ok(r({ unapprovedExecutions: 1 }).some((n) => /never approved/.test(n)));
  assert.ok(r({ forgedInjected: 0 }).some((n) => /forged/.test(n)));
  assert.ok(r({ quiesced: false }).some((n) => /drained/.test(n)));
  assert.ok(r({ idleLoopDelayMs: { p50: 10, p99: 50, max: 60 } }).some((n) => /idle event-loop/.test(n)));
  assert.ok(r({ healthIdleMs: [150, 200, 120] }).some((n) => /health route/.test(n)));
  assert.ok(r({ heapAfterRecovery: 45 * MIB }).some((n) => /heap/.test(n)));
  assert.ok(r({ probe: { expected: 32, started: 31, ms: 10000, quiescedAfter: true } }).some((n) => /every approved subscription/.test(n)));
  assert.ok(failing(evaluateOverload({ ...base, track: { foreignStarts: 1, duplicateStarts: 0 } }, { fanOut: 32 })).some((n) => /forged/.test(n)));
  assert.ok(failing(evaluateOverload({ ...base, gate: { maxActive: 6, maxPerRule: 0, maxQueued: 0 } }, { fanOut: 32 })).some((n) => /overloaded the gate/.test(n)));
  assert.ok(failing(evaluateOverload({ ...base, outcomes: { enqueued: 1, delivered: 1, not_running: 1 } }, { fanOut: 32 })).some((n) => /queue_full only/.test(n)));
});

test("completion: whole-run history, observed starts and dispatcher delivered must agree after the drain", () => {
  const c = (patch) => completionCheck({ fresh: true, quiesced: true, historyTotal: 600, startsTotal: 600, delivered: 600, ...patch });
  assert.equal(c({}).ok, true);
  assert.equal(completionCheck(undefined).ok, false);
  assert.match(completionCheck(undefined).detail, /missing evidence/);
  assert.equal(c({ historyTotal: 0 }).ok, false);
  assert.equal(c({ historyTotal: 599 }).ok, false);
  assert.equal(c({ delivered: 601 }).ok, false);
  assert.equal(c({ quiesced: false }).ok, false);
  assert.equal(c({ fresh: false }).ok, null);
  assert.match(c({ fresh: false }).detail, /not applicable/);
});

test("regression: consistent counters with no recorded completions fail", () => {
  const run = {
    ...good(),
    measuredSeconds: 600, emits: { accepted: 600 }, emitsTotal: { accepted: 600 },
    outcomes: { enqueued: 600, delivered: 600 }, outcomesTotal: { enqueued: 600, delivered: 600 },
    dispatchedTotal: 600, droppedAtDispatchTotal: 0, startsTotal: 600,
    metrics: { dispatch: { enqueued: 600, delivered: 600 }, declared: { accepted: 600 } },
    consumerExecutions: { count: 0, failed: [] }, heapAfterGc: [],
    completion: { fresh: true, quiesced: true, historyTotal: 0, startsTotal: 600, delivered: 600 },
  };
  const names = failing(evaluateLoad(run, { rate: 1, fanOut: 1 }));
  assert.ok(names.some((n) => /completed and was recorded/.test(n)), names.join(" | "));
  // Without the completion record at all, it fails too.
  const { completion: _gone, ...noRecord } = run;
  assert.ok(failing(evaluateLoad(noRecord, { rate: 1, fanOut: 1 })).some((n) => /completed and was recorded/.test(n)));
  // queue_full is still allowed when every started delivery completed.
  const qf = { ...run, outcomes: { enqueued: 600, delivered: 600, queue_full: 50 }, completion: { ...run.completion, historyTotal: 600 } };
  assert.ok(!failing(evaluateLoad(qf, { rate: 1, fanOut: 1 })).some((n) => /completed|queue_full/.test(n)));
});

test("broker scenario with a real broker needs positive observer evidence before the outage and after reconnection", () => {
  const base = {
    ...good(), sinceDriveStart: 80, marks: { reconnected: true, reconnectMs: 900 }, track: { duplicateStarts: 0, foreignStarts: 0 }, logs: { brokerErrors: 1 },
    broker: { real: true, refused: 700, startsWhileDown: 3000, observed: 9000, refusedObserved: 0, duplicatesObserved: 0,
      coverage: { settleSeconds: 5, beforeOutage: { published: 4000, observed: 4000 }, afterReconnect: { published: 3000, observed: 2990 } } },
  };
  base.metrics = { ...base.metrics, brokerCopyFailures: { declared: 700 } };
  assert.deepEqual(failing(evaluateBroker(base, { fanOut: 32 })), []);
  const real = (coverage, extra = {}) => failing(evaluateBroker({ ...base, broker: { ...base.broker, ...extra, coverage } }, { fanOut: 32 }));
  // Reconnected, consistent counters, but the observer saw nothing: fails, with explicit reasons.
  const none = real({ settleSeconds: 5, beforeOutage: { published: 4000, observed: 0 }, afterReconnect: { published: 3000, observed: 0 } }, { observed: 0 });
  assert.ok(none.some((n) => /before the outage/.test(n)) && none.some((n) => /after reconnection/.test(n)), none.join(" | "));
  // Missing post-reconnect observation alone.
  const after = real({ settleSeconds: 5, beforeOutage: { published: 4000, observed: 4000 }, afterReconnect: { published: 3000, observed: 0 } });
  assert.deepEqual(after.filter((n) => /observer/.test(n)), ["the observer saw broker copies accepted after reconnection (from 5 s after it)"]);
  assert.ok(real({ settleSeconds: 5, beforeOutage: { published: 4000, observed: 4000 }, afterReconnect: null }).some((n) => /after reconnection/.test(n)));
  assert.ok(real(undefined).some((n) => /before the outage/.test(n)));
  const detail = evaluateBroker({ ...base, broker: { ...base.broker, coverage: { settleSeconds: 5, beforeOutage: { published: 10, observed: 10 }, afterReconnect: { published: 3, observed: 0 } } } }, { fanOut: 32 })
    .find((c) => /after reconnection/.test(c.name)).detail;
  assert.match(detail, /^missing evidence: 0 of 3 copies accepted after reconnection/);
  // The recording publisher is reported as such, never as real-broker evidence.
  const recording = evaluateBroker({ ...base, broker: { real: false, refused: 700, startsWhileDown: 3000, replayedRecordedCopies: 0 } }, { fanOut: 32 });
  const note = recording.find((c) => c.name === "real-broker observer evidence");
  assert.equal(note.ok, null);
  assert.match(note.detail, /recording publisher/);
  assert.ok(!recording.some((c) => /observer saw/.test(c.name)));
});
