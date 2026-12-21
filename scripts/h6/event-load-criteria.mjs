// scripts/h6/event-load-criteria.mjs — the pass criteria of the F3-E2-C4 event-dispatch load
// test (docs/architecture/application-events.md §9, decision 13), as pure functions over
// the worker's results (src/__test-helpers__/event-load-worker.ts). Unit tested in
// event-load-criteria.test.mjs.

export const LOOP_P99_LIMIT_MS = 50;
/** Heap after a full GC may grow by this much over the measured window, or by 5 %. */
export const HEAP_GROWTH_ALLOWANCE_MIB = 4;
export const GATE = { maxActive: 10, maxQueuePerRule: 3 };
/** Dispatch outcomes that are not a drop at dispatch time. */
const NOT_DISPATCH_DROPS = new Set(["enqueued", "delivered", "superseded"]);
const MIB = 1048576;

/**
 * Early stop for a failing configuration: the measurement ends once this many consecutive
 * 10-second windows each have a p99 event-loop delay at or above the limit. The pass
 * criterion is unchanged (the whole window's p99 under the limit); a configuration stopped
 * early fails it, and the windows are kept as the evidence.
 */
export function earlyStop({ limitMs = LOOP_P99_LIMIT_MS, windows = 3 } = {}) {
  const seen = [];
  let run = 0;
  return {
    /** Record one window's p99; true when the configuration has clearly failed. */
    add(p99) {
      seen.push(p99);
      run = p99 >= limitMs ? run + 1 : 0;
      return run >= windows;
    },
    get windows() { return [...seen]; },
    rule: `${windows} consecutive 10 s windows with p99 ≥ ${limitMs} ms`,
  };
}

/**
 * The highest passing index of `rates` (ascending) up to `hi`, assuming that a higher rate
 * at the same fan-out never does better. `run(index)` screens one rate and resolves true
 * when it passes. Index 0 is screened first; above it, a binary search. Returns -1 when
 * index 0 fails. Every rate not screened is reported by the caller as not run.
 */
export async function searchHighestPassing(rates, hi, run) {
  if (!(await run(0))) return -1;
  let lo = 0;
  let top = Math.min(hi, rates.length - 1);
  while (lo < top) {
    const mid = Math.ceil((lo + top) / 2);
    if (await run(mid)) lo = mid;
    else top = mid - 1;
  }
  return lo;
}

/**
 * C4 performance validation: PASSED only when fan-out 32, the design's limit, passes both
 * screening and the full soak; its rate is then decision 13's value. Anything else FAILED,
 * with the envelope of what did pass as evidence.
 */
export function verdict({ screened, soak }) {
  const envelope = Object.fromEntries([...new Set(screened.map((s) => s.fanOut))].sort((a, b) => a - b).map((f) => {
    const passed = screened.filter((s) => s.fanOut === f && s.status === "pass").map((s) => s.rate);
    return [f, passed.length ? Math.max(...passed) : null];
  }));
  if (soak && soak.fanOut === 32 && soak.status === "pass") return { result: "PASSED", decision13Rate: soak.rate, envelope, reason: `fan-out 32 at ${soak.rate}/s passed screening and the soak` };
  const reason = envelope[32] === undefined ? "fan-out 32 was not screened"
    : envelope[32] === null ? "fan-out 32 failed screening at every rate screened"
    : !soak ? "no soak was run" : soak.status !== "pass" ? `the soak of fan-out ${soak.fanOut} at ${soak.rate}/s failed` : `the soak was of fan-out ${soak.fanOut}, not 32`;
  return { result: "FAILED", decision13Rate: null, envelope, reason };
}

/**
 * The formal C4 practical plan (revised acceptance, 2026-12-21). Only a run of exactly this
 * plan, on Raspberry Pi hardware with a real broker for the outage scenario, can be C4
 * acceptance. Any other run (a smoke, `--only`, shortened windows, other fan-outs or rates,
 * x86, the recording publisher) is a custom run: its checks are reported, never as C4 acceptance.
 */
export const FORMAL_PRACTICAL_PLAN = Object.freeze({
  fanouts: [1, 2, 4, 8],
  required: [1, 2, 4],
  rates: [1, 2, 5, 10, 20, 50, 100, 200],
  screen: { warmupSeconds: 30, seconds: 60 },
  failWindows: 3,
  soak: { fanOut: 4, warmupSeconds: 60, seconds: 600 },
  overload: { rate: 200, seconds: 60, recoverySeconds: 20 },
  scenarios: { seconds: 60, rate: 200 },
});

const sameList = (a, b) => Array.isArray(a) && a.length === b.length && a.every((x, i) => x === b[i]);

/**
 * How a run differs from the formal plan, one line per difference; [] means formal. `run` is
 * what was actually resolved: { kind, fanouts, rates, screen, failWindows, soak (null with
 * --no-soak), overload, scenarios, only, broker ('real' | 'recording'), hardware: { raspberryPi, model } }.
 */
export function planDeviations(run, plan = FORMAL_PRACTICAL_PLAN) {
  const d = [];
  if (run.kind !== "practical") d.push(`${run.kind} run (not the practical plan)`);
  if (run.only) d.push(`--only ${run.only} (formal: every part)`);
  if (!sameList(run.fanouts, plan.fanouts)) d.push(`--fanouts ${run.fanouts?.join(",")} (formal: ${plan.fanouts.join(",")})`);
  if (!sameList(run.rates, plan.rates)) d.push(`--rates ${run.rates?.join(",")} (formal: ${plan.rates.join(",")})`);
  if (run.screen?.warmupSeconds !== plan.screen.warmupSeconds || run.screen?.seconds !== plan.screen.seconds) {
    d.push(`screening ${run.screen?.warmupSeconds} + ${run.screen?.seconds} s (formal: ${plan.screen.warmupSeconds} + ${plan.screen.seconds} s)`);
  }
  if (run.failWindows !== plan.failWindows) d.push(`--fail-windows ${run.failWindows} (formal: ${plan.failWindows})`);
  if (!run.soak) d.push(`--no-soak (formal: a ${plan.soak.seconds} s soak)`);
  else if (run.soak.warmupSeconds !== plan.soak.warmupSeconds || run.soak.seconds !== plan.soak.seconds) {
    d.push(`soak ${run.soak.warmupSeconds} + ${run.soak.seconds} s (formal: ${plan.soak.warmupSeconds} + ${plan.soak.seconds} s)`);
  }
  const o = run.overload;
  if (!o || o.rate !== plan.overload.rate || o.seconds !== plan.overload.seconds || o.recoverySeconds !== plan.overload.recoverySeconds) {
    d.push(`overload ${o ? `${o.rate}/s for ${o.seconds} s, ${o.recoverySeconds} s recovery` : "not planned"} (formal: ${plan.overload.rate}/s for ${plan.overload.seconds} s, ${plan.overload.recoverySeconds} s recovery)`);
  }
  if (run.scenarios?.seconds !== plan.scenarios.seconds || run.scenarios?.rate !== plan.scenarios.rate) {
    d.push(`scenarios ${run.scenarios?.rate}/s for ${run.scenarios?.seconds} s (formal: ${plan.scenarios.rate}/s for ${plan.scenarios.seconds} s)`);
  }
  if (run.broker !== "real") d.push("the broker-outage scenario used the recording publisher (formal: a real broker, as H6 runs it)");
  if (!run.hardware?.raspberryPi) d.push(`not Raspberry Pi hardware (${run.hardware?.model ?? "unknown"})`);
  return d;
}

/**
 * The practical C4 validation (revised acceptance, 2026-12-21). The checks: every required
 * fan-out (1, 2 and 4 consumers) passes the §9 criteria at the lowest rate screened at least;
 * a soak of the largest required fan-out ran its full window and passed; the overload test
 * degrades safely; every scenario passes. The 8-consumer limit is measured, not required.
 * `result` is what the checks found; `acceptance` is C4's: PASSED or FAILED only for a formal
 * run (no deviations), NOT ASSESSED for any other. The original benchmark is `verdict()`.
 */
export const PRACTICAL_SCENARIOS = Object.freeze(["broker-outage", "withdraw-and-replace", "kill-and-restart", "bucket-churn"]);

export function practicalVerdict({ screened, soaks, overload, scenarios = {}, required = [1, 2, 4], extra = [8], soakSeconds = FORMAL_PRACTICAL_PLAN.soak.seconds, deviations = [] }) {
  const limit = (f) => {
    const ok = screened.filter((s) => s.fanOut === f && s.status === "pass").map((s) => s.rate);
    return ok.length ? Math.max(...ok) : null;
  };
  const limits = Object.fromEntries([...required, ...extra].map((f) => [f, limit(f)]));
  // The soak counts only for the largest required fan-out, over its whole window (the raw
  // measured seconds, no tolerance: the worker measures until the window has passed), not
  // stopped early, with the heap trend measured and passing (a soak too short to measure it does not count).
  const soakFanOut = required.length ? Math.max(...required) : null;
  const full = (s) => s.fanOut === soakFanOut && !s.stoppedEarly && (s.measuredSeconds ?? 0) >= soakSeconds && s.heapOk === true;
  const soaked = soaks.find((s) => s.status === "pass" && full(s)) ?? null;
  const reasons = [];
  for (const f of required) if (limits[f] === null) reasons.push(`${f} consumer${f === 1 ? "" : "s"} failed at every rate screened`);
  if (!required.length) reasons.push("no required fan-out was screened");
  // An informational fan-out still has to be measured: its result is part of the report.
  for (const f of extra) if (!screened.some((s) => s.fanOut === f && (s.status === "pass" || s.status === "fail"))) reasons.push(`${f} consumers were not measured`);
  if (!soaked) {
    reasons.push(soaks.length
      ? `no soak of ${soakFanOut} consumers passed its full ${soakSeconds} s with a measured heap trend (${soaks.map((s) => `fan-out ${s.fanOut} at ${s.rate}/s: ${s.status}, ${Math.round(s.measuredSeconds ?? 0)} s${s.stoppedEarly ? ", stopped early" : ""}${s.heapOk === true ? "" : s.heapOk === false ? ", heap grew" : ", heap not measured"}`).join("; ")})`
      : "no soak was run");
  }
  if (!overload) reasons.push("the overload test was not run");
  else if (!overload.passed) reasons.push("the overload test did not degrade safely");
  const missing = PRACTICAL_SCENARIOS.filter((n) => !scenarios[n]);
  const failedScenarios = PRACTICAL_SCENARIOS.filter((n) => scenarios[n] && !passed(scenarios[n].checks));
  if (missing.length) reasons.push(`scenarios not run: ${missing.join(", ")}`);
  if (failedScenarios.length) reasons.push(`scenarios failed: ${failedScenarios.join(", ")}`);
  const result = reasons.length ? "FAILED" : "PASSED";
  const formal = deviations.length === 0;
  return {
    result,
    formal,
    acceptance: formal ? result : "NOT ASSESSED",
    deviations,
    reason: reasons.length ? reasons.join("; ") : "realistic fan-outs pass, the soak passed and overload degrades safely",
    limits,
    soakConfirmed: soaked ? { fanOut: soaked.fanOut, rate: soaked.rate, seconds: Math.round(soaked.measuredSeconds) } : null,
  };
}

/**
 * The first lines of a report, the same in Markdown and on the console: whether this run is
 * C4 acceptance, and what its own checks found. A custom run never reads as C4 acceptance.
 */
export function acceptanceHeadline({ kind, deviations, verdict: v }) {
  if (kind === "benchmark" || kind === "stress") return [`**${kind === "benchmark" ? "Benchmark" : "Stress"} run: not C4 acceptance.**`];
  if (deviations.length === 0 && v) return [`**C4 practical validation (formal plan): ${v.result}.** ${v.reason}.`];
  const lines = ["**Custom run: not C4 acceptance (C4 acceptance: NOT ASSESSED).**", `Differences from the formal plan: ${deviations.join("; ")}.`];
  lines.push(v ? `This run's own checks: ${v.result === "PASSED" ? "all passed" : "FAILED"} (${v.reason}).` : "No practical verdict: the run did not include every part; see each section's checks.");
  return lines;
}

/** Overload at fan-out 32: bounded, nothing unauthorized runs, and the service recovers. */
export function evaluateOverload(result, { fanOut }) {
  const r = result.recovery ?? {};
  const allowance = Math.max(HEAP_GROWTH_ALLOWANCE_MIB * MIB, 0.05 * (r.heapAtStart ?? 0));
  const drops = Object.keys(result.outcomes ?? {}).filter((k) => !["enqueued", "delivered", "queue_full"].includes(k));
  const median = (xs) => (xs?.length ? [...xs].sort((a, b) => a - b)[Math.floor(xs.length / 2)] : null);
  const healthIdle = median(r.healthIdleMs);
  return [
    check("the load overloaded the gate (all 10 slots busy, deliveries refused as queue_full)", result.gate.maxActive === GATE.maxActive && (result.outcomes?.queue_full ?? 0) > 0,
      `max active ${result.gate.maxActive}, queue_full ${result.outcomes?.queue_full ?? 0}`),
    check("drops are queue_full only", drops.length === 0, `outcomes: ${fmt(result.outcomes)}`),
    ...accounting(result, { fanOut }),
    check("a consumer bound but never approved never ran", r.unapprovedExecutions === 0, `${r.unapprovedExecutions} executions`),
    check("forged envelopes through MQTT ingest started no trusted delivery", r.forgedInjected > 0 && result.track?.foreignStarts === 0,
      `${r.forgedInjected} injected; ${result.track?.foreignStarts} deliveries of events this process did not emit`),
    check("no trusted delivery started twice", result.track?.duplicateStarts === 0, `${result.track?.duplicateStarts} duplicates`),
    check("the gate drained within 60 s of the load stopping", r.quiesced === true, `${Math.round(r.drainMs ?? 0)} ms`),
    check(`idle event-loop delay after the overload: p99 under ${LOOP_P99_LIMIT_MS} ms`, (r.idleLoopDelayMs?.p99 ?? Infinity) < LOOP_P99_LIMIT_MS,
      r.idleLoopDelayMs ? `p50 ${r.idleLoopDelayMs.p50.toFixed(1)}, p99 ${r.idleLoopDelayMs.p99.toFixed(1)}, max ${r.idleLoopDelayMs.max.toFixed(1)} ms` : "not measured"),
    check("the health route answers promptly after the overload (median under 100 ms)", healthIdle !== null && healthIdle < 100,
      `idle median ${healthIdle?.toFixed(1) ?? "-"} ms; during the overload ${(r.healthDuringOverloadMs ?? []).map((x) => x.toFixed(0)).join(", ") || "-"} ms`),
    check("heap after a full collection returned to its pre-overload level", r.heapAfterRecovery !== undefined && r.heapAfterRecovery - r.heapAtStart <= allowance,
      `${((r.heapAtStart ?? 0) / MIB).toFixed(1)} → ${((r.heapAfterRecovery ?? 0) / MIB).toFixed(1)} MiB (allowance ${(allowance / MIB).toFixed(1)} MiB); RSS ${((r.rssAtStart ?? 0) / MIB).toFixed(0)} → ${((r.rssAfterRecovery ?? 0) / MIB).toFixed(0)} MiB`),
    check("after recovery one emit reached every approved subscription", r.probe?.started === r.probe?.expected && r.probe?.quiescedAfter === true,
      r.probe ? `${r.probe.started} of ${r.probe.expected} started in ${r.probe.ms.toFixed(0)} ms` : "not run"),
  ];
}

/** Emits per producer run: one below 80 per second, at most five, so lower rates are not bursts. */
export function batchFor(rate) {
  return Math.max(1, Math.min(5, Math.floor(rate / 40)));
}

const sum = (values) => values.reduce((a, b) => a + b, 0);
const check = (name, ok, detail = "") => ({ name, ok, detail: String(detail) });

/** Least-squares trend of heap-after-GC samples ([seconds, bytes]); null with fewer than three. */
export function heapTrend(samples) {
  if (!Array.isArray(samples) || samples.length < 3) return null;
  const xs = samples.map(([t]) => t / 60);
  const ys = samples.map(([, b]) => b / MIB);
  const mx = sum(xs) / xs.length;
  const my = sum(ys) / ys.length;
  const sxx = sum(xs.map((x) => (x - mx) ** 2));
  const slope = sxx === 0 ? 0 : sum(xs.map((x, i) => (x - mx) * (ys[i] - my))) / sxx;
  const minutes = xs[xs.length - 1] - xs[0];
  return { samples: samples.length, firstMiB: ys[0], lastMiB: ys[ys.length - 1], slopeMiBPerMin: slope, fittedGrowthMiB: slope * minutes };
}

/** No sustained growth: the fitted growth over the window is within the allowance. Null when not measurable. */
export function heapCheck(samples) {
  const trend = heapTrend(samples);
  if (!trend) return check("heap after GC does not grow after warm-up", null, `not measured: ${samples?.length ?? 0} samples (one a minute; run at least three minutes)`);
  const allowance = Math.max(HEAP_GROWTH_ALLOWANCE_MIB, 0.05 * trend.firstMiB);
  return check("heap after GC does not grow after warm-up", trend.fittedGrowthMiB <= allowance,
    `${trend.firstMiB.toFixed(1)} → ${trend.lastMiB.toFixed(1)} MiB over ${trend.samples} samples, fitted ${trend.fittedGrowthMiB.toFixed(2)} MiB (${trend.slopeMiBPerMin.toFixed(3)} MiB/min), allowance ${allowance.toFixed(1)} MiB`);
}

const dispatchDrops = (outcomes) => sum(Object.entries(outcomes ?? {}).filter(([k]) => !NOT_DISPATCH_DROPS.has(k)).map(([, v]) => v));
const refusals = (emits) => Object.fromEntries(Object.entries(emits ?? {}).filter(([k, v]) => k !== "accepted" && v > 0));
const fmt = (o) => Object.entries(o ?? {}).map(([k, v]) => `${k} ${v}`).join(", ") || "none";

/**
 * Accounting that must balance in every run, over the whole process (warm-up included):
 * the emit results, the dispatcher's counters and Prometheus agree, and every enqueued
 * delivery either started or was dropped at dequeue.
 */
export function accounting(result, { fanOut } = {}) {
  const totals = result.outcomesTotal ?? {};
  const enqueued = totals.enqueued ?? 0;
  const drops = dispatchDrops(totals);
  const accepted = result.emitsTotal?.accepted ?? 0;
  const checks = [];
  if (fanOut !== undefined) {
    checks.push(check(`every accepted emit reached its ${fanOut} approved subscriptions (enqueued or dropped at dispatch)`, enqueued + drops === fanOut * accepted,
      `${accepted} emits × ${fanOut} = ${fanOut * accepted}; enqueued ${enqueued} + dropped ${drops} = ${enqueued + drops}`));
  }
  checks.push(check("emit results agree with the dispatcher (dispatched = enqueued, dropped = dispatch drops)",
    result.dispatchedTotal === enqueued && result.droppedAtDispatchTotal === drops,
    `results: dispatched ${result.dispatchedTotal}, dropped ${result.droppedAtDispatchTotal}; dispatcher: enqueued ${enqueued}, drops ${drops}`));
  checks.push(check("every enqueued delivery started or was dropped at dequeue", result.quiesced === true && (totals.delivered ?? 0) + (totals.superseded ?? 0) === enqueued,
    `enqueued ${enqueued} = delivered ${totals.delivered ?? 0} + superseded ${totals.superseded ?? 0}${result.quiesced ? "" : "; the gate did not drain"}`));
  const metric = result.metrics?.dispatch ?? {};
  const keys = new Set([...Object.keys(metric), ...Object.keys(totals).filter((k) => totals[k] > 0)]);
  const mismatched = [...keys].filter((k) => (metric[k] ?? 0) !== (totals[k] ?? 0));
  const declared = result.metrics?.declared ?? {};
  const emits = result.emitsTotal ?? {};
  const declaredKeys = new Set([...Object.keys(declared), ...Object.keys(emits).map((k) => k.replace(/-/g, "_"))]);
  const declaredMismatch = [...declaredKeys].filter((k) => (declared[k] ?? 0) !== (emits[k] ?? emits[k.replace(/_/g, "-")] ?? 0));
  checks.push(check("Prometheus counters equal the dispatcher and the emit results", mismatched.length === 0 && declaredMismatch.length === 0,
    mismatched.length || declaredMismatch.length
      ? `aeolus_event_dispatch_total differs on ${mismatched.join(", ") || "-"}; aeolus_declared_events_total differs on ${declaredMismatch.join(", ") || "-"}`
      : `dispatch: ${fmt(metric)}; declared: ${fmt(declared)}`));
  checks.push(check("the gate bounds held (10 active, 3 queued per rule)", result.gate.maxActive <= GATE.maxActive && result.gate.maxPerRule <= GATE.maxQueuePerRule,
    `max active ${result.gate.maxActive}, max queued per rule ${result.gate.maxPerRule}, max queued ${result.gate.maxQueued}`));
  const failed = [...(result.consumerExecutions?.failed ?? []), ...(result.producerExecutions?.failed ?? [])];
  checks.push(check("no execution failed", failed.length === 0, failed.map((f) => `${f.reason}: ${f.n}`).join("; ") || "none"));
  checks.push(completionCheck(result.completion));
  return checks;
}

const COMPLETION = "every delivery that started completed and was recorded (whole run, after the drain)";
/**
 * Completion on one interval, the whole process: consumer rows in execution_history, the
 * delivery starts observed, and the dispatcher's `delivered` must be equal once the gate has
 * drained. No failed row is not proof of completed work; a missing row is a failure. On a
 * database an earlier process also wrote (a restart), it is not applicable.
 */
export function completionCheck(c) {
  if (!c) return check(COMPLETION, false, "missing evidence: no completion record");
  if (!c.fresh) return check(COMPLETION, null, `not applicable: the database also holds an earlier process's executions (history ${c.historyTotal}, starts here ${c.startsTotal})`);
  const ok = c.quiesced === true && c.historyTotal === c.startsTotal && c.delivered === c.startsTotal;
  return check(COMPLETION, ok, `execution_history ${c.historyTotal}, starts observed ${c.startsTotal}, dispatcher delivered ${c.delivered}${c.quiesced ? "" : "; the gate did not drain"}`);
}

/** One rung of the primary load test at `rate` declared emits per second. */
export function evaluateLoad(result, { rate, fanOut }) {
  const acceptedPerSecond = (result.emits?.accepted ?? 0) / result.measuredSeconds;
  const drops = Object.keys(result.outcomes ?? {}).filter((k) => !["enqueued", "delivered", "queue_full"].includes(k));
  return [
    check(`event-loop delay p99 under ${LOOP_P99_LIMIT_MS} ms`, result.loopDelayMs.p99 < LOOP_P99_LIMIT_MS,
      `p50 ${result.loopDelayMs.p50.toFixed(1)}, p99 ${result.loopDelayMs.p99.toFixed(1)}, max ${result.loopDelayMs.max.toFixed(1)} ms`),
    heapCheck(result.heapAfterGc),
    check("the offered rate was emitted (≥ 95 %, no driver tick skipped, no producer run dropped)",
      acceptedPerSecond >= 0.95 * rate && result.driverSkipped === 0 && Object.keys(result.firesDropped ?? {}).length === 0,
      `${acceptedPerSecond.toFixed(1)} of ${rate}/s accepted; ${result.driverSkipped} ticks skipped; producer runs not started: ${fmt(result.firesDropped)}`),
    check("no declared emit was refused", Object.keys(refusals(result.emits)).length === 0, fmt(refusals(result.emits))),
    check("drops are queue_full only", drops.length === 0, `outcomes: ${fmt(result.outcomes)}`),
    ...accounting(result, { fanOut }),
  ];
}

export const passed = (checks) => checks.every((c) => c.ok !== false);

const noReplay = (result) => [
  check("no trusted delivery started twice", result.track?.duplicateStarts === 0, `${result.track?.duplicateStarts} duplicates`),
  check("every delivery that started was emitted by this process", result.track?.foreignStarts === 0, `${result.track?.foreignStarts} foreign`),
];

/** Broker disconnect and reconnect under load: local dispatch continues and nothing is replayed. */
export function evaluateBroker(result, { fanOut }) {
  const b = result.broker;
  const checks = [
    check("local delivery continued while the broker was down", b.startsWhileDown > 0, `${b.startsWhileDown} deliveries started during the outage`),
    check("emits during the outage reported the broker failure", b.refused > 0, `${b.refused} emits returned reason "broker"`),
    b.real
      ? check("no broker copy refused during the outage reached the broker afterwards", b.refusedObserved === 0, `${b.refusedObserved} of ${b.refused} seen by the observer; ${b.observed} copies observed in all`)
      : check("no broker copy refused during the outage was sent afterwards", b.replayedRecordedCopies === 0, `${b.replayedRecordedCopies} replayed`),
    check("aeolus_event_broker_copy_failures_total counted every broker failure, by kind", (result.metrics?.brokerCopyFailures?.declared ?? 0) === b.refused && (result.metrics?.brokerCopyFailures?.legacy ?? 0) === 0,
      `declared ${result.metrics?.brokerCopyFailures?.declared ?? 0}, legacy ${result.metrics?.brokerCopyFailures?.legacy ?? 0}; ${b.refused} emits reported reason "broker"`),
    check("broker failures were logged at most once a minute", (result.logs?.brokerErrors ?? 0) <= Math.ceil((result.sinceDriveStart ?? 0) / 60) + 1,
      `${result.logs?.brokerErrors ?? 0} error lines in ${(result.sinceDriveStart ?? 0).toFixed(0)} s`),
    ...noReplay(result),
    ...accounting(result, { fanOut }),
  ];
  if (b.real) {
    // Reconnection alone proves nothing about what the broker delivered: the observer must
    // positively have seen known copies on both sides of the outage.
    const cov = b.coverage ?? {};
    const seen = (w, when) => (w
      ? `${w.observed} of ${w.published} copies accepted ${when} were seen by the observer`
      : `no record of copies accepted ${when}`);
    checks.push(check("the backend reconnected to the broker", result.marks.reconnected === true, `after ${result.marks.reconnectMs} ms`));
    checks.push(check("the observer saw broker copies accepted before the outage", (cov.beforeOutage?.observed ?? 0) > 0,
      (cov.beforeOutage?.observed ?? 0) > 0 ? seen(cov.beforeOutage, "before the outage") : `missing evidence: ${seen(cov.beforeOutage, "before the outage")}`));
    checks.push(check(`the observer saw broker copies accepted after reconnection (from ${cov.settleSeconds ?? 5} s after it)`, (cov.afterReconnect?.observed ?? 0) > 0,
      (cov.afterReconnect?.observed ?? 0) > 0 ? seen(cov.afterReconnect, "after reconnection") : `missing evidence: ${seen(cov.afterReconnect, "after reconnection")}`));
    checks.push(check("the broker delivered no copy twice", b.duplicatesObserved === 0, `${b.duplicatesObserved} duplicated`));
  } else {
    checks.push(check("real-broker observer evidence", null, "not applicable: the recording publisher stood in for the broker (no --mqtt-url and --mqtt-container); this is not the formal outage scenario"));
  }
  return checks;
}

/** Withdrawal and consumer replacement while deliveries are queued. */
export function evaluateDequeue(result, { producers }) {
  const v = result.violations ?? {};
  const withdrawn = result.marks.withdrawn ?? [];
  const replaced = result.marks.replaced ?? [];
  const drops = Object.keys(result.outcomes ?? {}).filter((k) => !["enqueued", "delivered", "queue_full", "superseded"].includes(k));
  return [
    check("deliveries were queued for the consumers when their approvals were withdrawn", result.marks.withdrawQueued > 0, `${result.marks.withdrawQueued} queued`),
    check("deliveries were queued for the consumers when they were replaced", result.marks.replaceQueued > 0, `${result.marks.replaceQueued} queued`),
    check("each withdrawal committed through the route", withdrawn.length > 0 && withdrawn.every((w) => w.status === "withdrawn" && w.http === 200 && w.at !== null),
      withdrawn.map((w) => `${w.http} ${w.status}${w.at === null ? " (commit not seen)" : ""}`).join(", ")),
    check("every delivery queued for a withdrawn subscription at its commit was dropped at dequeue", v.supersededWithdrawn >= result.marks.withdrawQueued,
      `${result.marks.withdrawQueued} queued at the commits, ${v.supersededWithdrawn} superseded`),
    check("no delivery started for a withdrawn subscription after its withdrawal", v.afterWithdrawal === 0, `${v.afterWithdrawal} started`),
    check("no delivery started on a replaced generation after the new one was registered", v.oldGenerationAfterReplacement === 0, `${v.oldGenerationAfterReplacement} started`),
    check("the new generations received deliveries", v.newGenerationStarts > 0, `${v.newGenerationStarts} started`),
    check("replaced consumers kept their approvals (unchanged contracts)", replaced.length > 0 && replaced.every((r) => r.http === 200 && r.approved === producers && r.after !== null && r.after !== r.before),
      replaced.map((r) => `${r.http} generation ${r.before}→${r.after}: ${r.approved} approved`).join("; ")),
    check("drops are queue_full or superseded only", drops.length === 0, `outcomes: ${fmt(result.outcomes)}`),
    ...noReplay(result),
    ...accounting(result, {}),
  ];
}

/** SIGKILL with deliveries queued, then a fresh process on the same database and journal. */
export function evaluateRestart(killed, after, { fanOut, producers }) {
  return [
    check("the process was killed with deliveries queued", killed?.queued > 0, killed ? `${killed.queued} queued, ${killed.active} running, ${killed.emitted} emits accepted` : "not killed"),
    check("every approval stands after the restart", after.approvedAtStart === fanOut * producers, `${after.approvedAtStart} approved`),
    check("no delivery queued before the kill started after the restart", after.track?.foreignStarts === 0, `${after.track?.foreignStarts} started`),
    check("no trusted delivery started twice", after.track?.duplicateStarts === 0, `${after.track?.duplicateStarts} duplicates`),
    check("delivery resumed for new emits", after.starts > 0, `${after.starts} started`),
    ...accounting(after, { fanOut }),
  ];
}

/** Bucket-map churn: more than 1,024 keys, producers deleted and created, and the synthetic limiter. */
export function evaluateChurn(result, { eventsPerProducer = 32, producerBucket = { capacity: 40, refill: 20 }, installation = { capacity: 400, refill: 200 } } = {}) {
  const l = result.limiter;
  const accepted = result.emitsTotal?.accepted ?? 0;
  const seconds = result.sinceDriveStart;
  const s = l.synthetic;
  const declared = result.metrics?.declared ?? {};
  return [
    check("more than 1,024 distinct producer-event keys took tokens", l.keys > 1024, `${l.keys} keys`),
    check("the installation bucket refused emits (the limit was exercised)", (result.emitsTotal?.["rate-limited"] ?? 0) > 0, `${result.emitsTotal?.["rate-limited"] ?? 0} refused`),
    check("the bucket map never exceeded its sweep threshold + 1", l.maxSize <= l.sweepAbove + 1, `max ${l.maxSize}, threshold ${l.sweepAbove}, ${l.sweeps} sweeps`),
    check("after a quiet refill window the map holds only the latest producer's buckets", l.afterQuiet !== null && l.afterQuiet <= eventsPerProducer, `${l.beforeQuiet} → ${l.afterQuiet}`),
    check("no rate-limit bypass: accepted emits within the installation bound", accepted <= installation.capacity + installation.refill * seconds,
      `${accepted} accepted in ${seconds.toFixed(1)} s; bound ${Math.floor(installation.capacity + installation.refill * seconds)}`),
    check("no rate-limit bypass: no key above its producer bound", l.maxAcceptedPerKey <= producerBucket.capacity + producerBucket.refill * seconds, `max ${l.maxAcceptedPerKey} per key`),
    check("synthetic: takes over 350,000 keys for five seconds keep the map bounded", s.maxSize <= s.sweepAbove + 1, `${s.takes} takes; max ${s.maxSize}, threshold ${s.sweepAbove}, ${s.sweeps} sweeps, final ${s.size}`),
    check("synthetic: accepted within the installation bound", s.accepted <= installation.capacity + installation.refill * s.seconds, `${s.accepted} in ${s.seconds.toFixed(2)} s`),
    check("synthetic: heap retained by the map under 1 MiB", s.heapDeltaBytes < MIB, `${(s.heapDeltaBytes / 1024).toFixed(0)} KiB`),
    check("producer churn ran without error", !result.marks.churnError, result.marks.churnError ?? "none"),
    check("Prometheus counted every accepted and refused emit", (declared.accepted ?? 0) === accepted && (declared.rate_limited ?? 0) === (result.emitsTotal?.["rate-limited"] ?? 0),
      `declared: ${fmt(declared)}`),
  ];
}

/** Count a logger line by level and message, with ids, numbers and paths folded so the keys stay few. */
export function countLogLine(counts, line) {
  const LEVELS = { 10: "trace", 20: "debug", 30: "info", 40: "warn", 50: "error", 60: "fatal" };
  let key;
  try {
    const entry = JSON.parse(line);
    const message = String(entry.msg ?? "").replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, "<id>").replace(/\d+/g, "#").slice(0, 120);
    key = `${LEVELS[entry.level] ?? entry.level} ${message}`;
  } catch {
    key = "(not JSON)";
  }
  counts[key] = (counts[key] ?? 0) + 1;
}
