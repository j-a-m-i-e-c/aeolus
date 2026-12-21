#!/usr/bin/env node
// scripts/h6/event-load.mjs — F3-E2-C4: the trusted event-dispatch load test and its
// scenarios (docs/architecture/application-events.md §9, decision 13). Each run is a fresh
// process: src/__test-helpers__/event-load-worker.ts, the real app with real isolates.
//
//   node scripts/h6/event-load.mjs              the practical C4 validation (default)
//   node scripts/h6/event-load.mjs --benchmark  the original §9 benchmark (fan-out 32), kept for
//                                               future optimisation; not a C4 gate
//
// Practical validation (the revised C4 acceptance, application-events.md "E2-C4 as built"):
// 1. Probe: what one execution costs the main thread, part by part (the execution-history
//    write, an isolate's lifecycle, a full no-op execution), a minute or less.
// 2. Screening: 10 producers, and per fan-out F (1, 2, 4 and 8) F consumers each subscribed
//    to all 10 producers, bound and approved through the routes; consumer Logic returns at
//    once. Each configuration runs a short window (30 s warm-up, 60 s measured) and stops
//    early once 3 consecutive 10 s windows each have p99 event-loop delay ≥ 50 ms; that is
//    recorded as a failure of the unchanged §9 criteria. Per fan-out, the lowest rate is
//    screened, then a binary search finds the highest passing rate, bounded by the smaller
//    fan-out's (a higher rate or fan-out is assumed never to do better). Rates not screened
//    are listed as not run. The result is each fan-out's measured limit.
// 3. Soak: one full window (60 s warm-up, 600 s measured, same early stop) of the largest
//    required fan-out (4) at its limit; if it fails, once more at the next lower rate.
// 4. Overload: fan-out 32 at --overload-rate (200/s) for 60 s, far beyond the limits, with
//    forged envelopes through MQTT ingest and a consumer bound but never approved; then an
//    idle recovery window and one emit that must reach every subscription. Pass means safe
//    degradation (bounded, nothing unauthorized, recovery), not throughput.
// 5. Scenarios at fan-out 32 and --scenario-rate: a broker outage, withdrawal and consumer
//    replacement with deliveries queued, SIGKILL and restart, bucket-map churn.
// Its checks pass when fan-outs 1, 2 and 4 pass at the lowest rate at least, the 4-consumer
// soak passes over its full window, the overload degrades safely and every scenario passes.
// Fan-out 8 is measured, not required. Only a run of exactly the formal plan
// (FORMAL_PRACTICAL_PLAN in event-load-criteria.mjs: these defaults, every part, no --only),
// on Raspberry Pi hardware with a real broker (--mqtt-url and --mqtt-container, as H6 runs
// it) reports C4 acceptance PASSED or FAILED. Any other run is a custom run: the JSON says
// acceptance.formal false and c4 "NOT ASSESSED", the Markdown and console say "Custom run:
// not C4 acceptance" with every difference listed, and its own checks are reported beside it.
//
// --benchmark screens fan-outs 1, 4, 8 and 32, soaks the largest that passed and PASSES only
// if fan-out 32 passes screening and the soak (the original decision-13 target).
//
// Options:
//   --fanouts <list>  --rates 1,2,5,10,20,50,100,200
//   --screen-warmup 30 --screen-seconds 60 --fail-windows 3
//   --soak-warmup 60 --soak-seconds 600 --no-soak
//   --overload-rate 200 --overload-seconds 60 --recovery-seconds 20
//   --stress            regression: every fan-out × rate given, full duration (--stress-warmup
//                       60, --stress-seconds 600), no early stop and no search
//   --scenario-seconds 60 --scenario-rate 200
//   --only probe|screen|overload|scenarios
//   --mqtt-url <url> --mqtt-container <name>
//                       a real broker for the outage: an anonymous listener this run may stop
//                       and start (H6 starts one)
//   --out <dir> --keep  results directory, new or empty (refused otherwise); keep the databases
//                       (they are in <out>/.event-load-sites-*, the only directory removed)
//
// Results: <out>/event-load.json and event-load.md. Exit 0 when the run's own checks (the
// practical verdict, the benchmark, or with --stress every configuration) and every scenario
// passed, formal or custom; whether it is C4 acceptance is acceptance.c4 in the JSON.
import { fork } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import {
  LOOP_P99_LIMIT_MS, accounting, batchFor, countLogLine, earlyStop, evaluateBroker, evaluateChurn, evaluateDequeue, evaluateLoad, evaluateRestart, passed,
  acceptanceHeadline, evaluateOverload, planDeviations, practicalVerdict, searchHighestPassing, verdict,
} from "./event-load-criteria.mjs";
import { createScratch, optionErrors, prepareOut, removeScratch } from "./event-load-files.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const WORKER = path.join(ROOT, "src/__test-helpers__/event-load-worker.ts");
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const option = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : fallback; };
const list = (name, fallback) => option(name, fallback).split(",").map(Number).filter((n) => n > 0).sort((a, b) => a - b);
const BENCHMARK = flag("--benchmark");
const FANOUTS = list("--fanouts", BENCHMARK ? "1,4,8,32" : "1,2,4,8");
/** Practical validation: these must pass; the others in FANOUTS are measured only. */
const REQUIRED = [1, 2, 4].filter((f) => FANOUTS.includes(f));
const OVERLOAD = { rate: Number(option("--overload-rate", "200")), seconds: Number(option("--overload-seconds", "60")), recoverySeconds: Number(option("--recovery-seconds", "20")) };
const RATES = list("--rates", "1,2,5,10,20,50,100,200");
const SCREEN = { warmupSeconds: Number(option("--screen-warmup", "30")), seconds: Number(option("--screen-seconds", "60")) };
const SOAK = { warmupSeconds: Number(option("--soak-warmup", "60")), seconds: Number(option("--soak-seconds", "600")) };
const STRESS = flag("--stress") ? { warmupSeconds: Number(option("--stress-warmup", "60")), seconds: Number(option("--stress-seconds", "600")) } : null;
const FAIL_WINDOWS = Number(option("--fail-windows", "3"));
const SCENARIO_SECONDS = Number(option("--scenario-seconds", "60"));
const SCENARIO_RATE = Number(option("--scenario-rate", "200"));
const ONLY = option("--only", "");
const MQTT = option("--mqtt-url") ? { url: option("--mqtt-url"), ...(option("--mqtt-container") ? { container: option("--mqtt-container") } : {}) } : undefined;
const OUT = path.resolve(option("--out", path.join(ROOT, "test-results", "event-load", new Date().toISOString().replace(/[:.]/g, "-"))));
const KEEP = flag("--keep");
const PRODUCERS = 10;
const DESIGN_FANOUT = 32;
// Every option is checked, and --out must be new or empty, before anything is started,
// created or removed.
const problems = optionErrors({
  only: ONLY, benchmark: BENCHMARK, stress: Boolean(STRESS),
  numbers: {
    "--screen-warmup": [SCREEN.warmupSeconds, 0], "--screen-seconds": [SCREEN.seconds, 1], "--soak-warmup": [SOAK.warmupSeconds, 0], "--soak-seconds": [SOAK.seconds, 1],
    "--fail-windows": [FAIL_WINDOWS, 1], "--overload-rate": [OVERLOAD.rate, 1], "--overload-seconds": [OVERLOAD.seconds, 1], "--recovery-seconds": [OVERLOAD.recoverySeconds, 1],
    "--scenario-seconds": [SCENARIO_SECONDS, 3], "--scenario-rate": [SCENARIO_RATE, 1],
    ...(STRESS ? { "--stress-warmup": [STRESS.warmupSeconds, 0], "--stress-seconds": [STRESS.seconds, 1] } : {}),
  },
  lists: { "--fanouts": FANOUTS, "--rates": RATES },
});
try {
  if (problems.length) throw new Error(problems.join("; "));
  prepareOut(OUT);
} catch (error) {
  console.error(`event-load: ${error instanceof Error ? error.message : error}. Nothing was started.`);
  process.exit(2);
}
/** This run's databases, and the only directory cleanup removes. */
const SCRATCH = createScratch(OUT);
/** The board's model, from the device tree; a Raspberry Pi names itself there. */
function hardware() {
  try {
    const model = fs.readFileSync("/proc/device-tree/model", "utf8").replace(/\0/g, "").trim();
    return { raspberryPi: /raspberry pi/i.test(model), model };
  } catch {
    return { raspberryPi: false, model: `${os.cpus()[0]?.model ?? "unknown CPU"}, ${process.arch}` };
  }
}
const KIND = STRESS ? "stress" : BENCHMARK ? "benchmark" : "practical";
/** What this run actually is, compared with the formal C4 plan (FORMAL_PRACTICAL_PLAN). */
const RUN = {
  kind: KIND, only: ONLY || null, fanouts: FANOUTS, rates: RATES, screen: SCREEN, failWindows: FAIL_WINDOWS,
  soak: flag("--no-soak") ? null : SOAK, overload: OVERLOAD, scenarios: { seconds: SCENARIO_SECONDS, rate: SCENARIO_RATE },
  broker: MQTT?.container ? "real" : "recording", hardware: hardware(),
};
const DEVIATIONS = planDeviations(RUN);

/**
 * One worker process. Resolves with its result, or with the kill marker when it killed itself.
 * With `stopOnFailure`, it is asked to end its measurement once repeated windows fail p99.
 */
function work(name, config, { stopOnFailure = false } = {}) {
  const site = path.join(SCRATCH, config.site ?? name);
  if (config.fresh) fs.rmSync(site, { recursive: true, force: true });
  fs.mkdirSync(path.join(site, "data"), { recursive: true });
  const full = {
    mode: "load", producers: PRODUCERS, consumers: DESIGN_FANOUT, actions: [], track: false, ...config,
    dbPath: path.join(site, "data", "aeolus.db"), secretsDir: path.join(site, "secrets"), out: path.join(OUT, `${name}.json`),
  };
  delete full.site;
  fs.rmSync(full.out, { force: true });
  fs.rmSync(`${full.out}.killed`, { force: true });
  console.log(`\n== ${name}: ${full.mode}${full.mode === "probe" ? "" : `, fan-out ${full.consumers}, ${full.rate}/s, batch ${full.batch}, ${full.warmupSeconds}+${full.seconds} s`}${full.mqtt ? ", real broker" : ""}`);
  const stop = stopOnFailure ? earlyStop({ windows: FAIL_WINDOWS }) : null;
  return new Promise((resolve, reject) => {
    const child = fork(WORKER, [JSON.stringify(full)], {
      cwd: ROOT, execArgv: ["--expose-gc", "--no-node-snapshot", "--import", "tsx"], stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: { ...process.env, DB_PATH: full.dbPath, LOG_LEVEL: process.env.LOG_LEVEL ?? "info", NODE_ENV: "production" },
    });
    const logs = {};
    let lines = 0;
    readline.createInterface({ input: child.stdout }).on("line", (line) => { lines += 1; countLogLine(logs, line); });
    let stderr = "";
    child.stderr.on("data", (d) => { stderr = (stderr + d).slice(-4000); });
    let timedOut = false;
    let stopSent = false;
    const limit = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, ((full.warmupSeconds ?? 0) + (full.seconds ?? 0) + 900) * 1000);
    child.on("message", (m) => {
      if (m.type === "measuring") console.log(`   set up in ${m.setupSeconds.toFixed(1)} s; measuring`);
      if (m.type === "window" && stop && stop.add(m.loopP99Ms) && !stopSent) {
        stopSent = true;
        console.log(`   stopping early: ${stop.rule} (${stop.windows.map((w) => w.toFixed(0)).join(", ")} ms)`);
        child.send({ type: "stop" });
      }
    });
    child.on("exit", (code, signal) => {
      clearTimeout(limit);
      const logSummary = { lines, brokerErrors: logs["error events.emit failed to publish to the broker"] ?? 0, top: Object.entries(logs).sort((a, b) => b[1] - a[1]).slice(0, 12) };
      // The kill action: the worker wrote what was queued, then sent itself SIGKILL.
      const marker = `${full.out}.killed`;
      if (signal === "SIGKILL" && !timedOut && fs.existsSync(marker)) {
        resolve({ killed: JSON.parse(fs.readFileSync(marker, "utf8")), logSummary });
      } else if (code !== 0 || !fs.existsSync(full.out)) {
        reject(new Error(`${name} exited ${code ?? signal}: ${stderr.slice(-1500)}`));
      } else {
        const result = JSON.parse(fs.readFileSync(full.out, "utf8"));
        result.logs = logSummary;
        result.windows = stop ? stop.windows : (result.series ?? []).map((s) => s.loopP99Ms);
        result.earlyStopRule = stop && stopSent ? stop.rule : null;
        fs.writeFileSync(full.out, JSON.stringify(result, null, 1));
        resolve(result);
      }
    });
  });
}
const cleanSite = (name) => { if (!KEEP) fs.rmSync(path.join(SCRATCH, name), { recursive: true, force: true }); };

function summary(r) {
  const f = (x, d = 1) => (x === null || x === undefined ? "-" : Number(x).toFixed(d));
  return {
    measuredSeconds: f(r.measuredSeconds, 0),
    acceptedPerSecond: f((r.emits?.accepted ?? 0) / r.measuredSeconds),
    deliveriesStartedPerSecond: f(r.starts / r.measuredSeconds),
    completedPerSecond: f(r.consumerExecutions?.perSecond),
    queueFullPerSecond: f((r.outcomes?.queue_full ?? 0) / r.measuredSeconds),
    loopDelayMs: `${f(r.loopDelayMs.p50)} / ${f(r.loopDelayMs.p99)} / ${f(r.loopDelayMs.max)}`,
    windowP99Ms: (r.windows ?? []).map((w) => f(w, 0)).join(", ") || "-",
    emitMicros: r.emitMicros ? `${f(r.emitMicros.p50, 0)} / ${f(r.emitMicros.p99, 0)}` : "-",
    dispatchMicros: r.dispatchMicros ? `${f(r.dispatchMicros.p50, 0)} / ${f(r.dispatchMicros.p99, 0)}` : "-",
    emitToStartMs: r.startLatencyMs ? `${f(r.startLatencyMs.p50, 0)} / ${f(r.startLatencyMs.p99, 0)}` : "-",
    consumerExecutionMs: r.consumerExecutions ? `${r.consumerExecutions.durationMs.p50} / ${r.consumerExecutions.durationMs.p99}` : "-",
    cpuPercentOfOneCore: f(r.cpuPercentOfOneCore, 0),
    rssMiB: r.memory?.length ? `${f(r.memory[0][1] / 1048576, 0)} → ${f(r.memory[r.memory.length - 1][1] / 1048576, 0)}` : "-",
    heapAfterGcMiB: r.heapAfterGc?.length ? r.heapAfterGc.map(([, b]) => f(b / 1048576, 1)).join(", ") : "-",
    gate: `active ≤ ${r.gate.maxActive}, queued ≤ ${r.gate.maxQueued} (≤ ${r.gate.maxPerRule} per rule, mean ${f(r.gate.meanQueued)})`,
    sqliteReadMicros: r.sqlite ? `${f(r.sqlite.readPreparedPerCallMicros)} as run, ${f(r.sqlite.readCachedMicros)} cached, prepare recheck ${f(r.sqlite.prepareRecheckMicros)}` : "-",
    logLinesPerSecond: f(r.logs.lines / (r.sinceDriveStart ?? r.measuredSeconds)),
  };
}

const report = {
  started: new Date().toISOString(),
  host: { arch: process.arch, platform: process.platform, release: os.release(), cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model ?? null, totalMemMiB: Math.round(os.totalmem() / 1048576), node: process.version },
  // formal is true only for the formal C4 plan on a Raspberry Pi with a real broker.
  acceptance: { kind: KIND, formal: DEVIATIONS.length === 0, deviations: DEVIATIONS, hardware: RUN.hardware, broker: RUN.broker, c4: "NOT ASSESSED" },
  plan: { kind: KIND, fanouts: FANOUTS, required: BENCHMARK ? [] : REQUIRED, rates: RATES, screen: SCREEN,
    soak: flag("--no-soak") ? null : SOAK, overload: BENCHMARK ? null : OVERLOAD, stress: STRESS, failWindows: FAIL_WINDOWS, limitMs: LOOP_P99_LIMIT_MS },
  probe: null, screened: [], soaks: [], overload: null, stress: [], verdict: null, benchmark: null, scenarios: {},
};
const save = () => {
  fs.writeFileSync(path.join(OUT, "event-load.json"), JSON.stringify(report, null, 1));
  fs.writeFileSync(path.join(OUT, "event-load.md"), markdown());
};
const checkTable = (checks) => ["| Check | Result | Detail |", "|---|---|---|",
  ...checks.map((c) => `| ${c.name} | ${c.ok === null ? "not measured" : c.ok ? "pass" : "**FAIL**"} | ${c.detail.replace(/\|/g, "/")} |`)];
function markdown() {
  const h = report.host;
  const lines = ["# F3-E2-C4 event-dispatch load test", "", `${report.started}; ${h.cpuModel ?? "?"} (${h.cpus} CPUs, ${h.totalMemMiB} MiB), ${h.platform} ${h.release} ${h.arch}, Node ${h.node}.`];
  lines.push("", `## C4 acceptance: **${report.acceptance.c4}**`, "", ...acceptanceHeadline({ kind: KIND, deviations: DEVIATIONS, verdict: report.verdict }));
  if (report.verdict) {
    const v = report.verdict;
    lines.push("",
      `Measured limits (highest rate passing the §9 criteria in screening, declared emits per second): ${Object.entries(v.limits).map(([f, r]) => `${f} consumer${f === "1" ? "" : "s"} → ${r ?? "none"}`).join("; ")}.`,
      v.soakConfirmed ? `Soak-confirmed: ${v.soakConfirmed.fanOut} consumer${v.soakConfirmed.fanOut === 1 ? "" : "s"} at ${v.soakConfirmed.rate}/s for ${v.soakConfirmed.seconds} s.` : "No soak passed.");
  }
  if (report.benchmark) {
    const v = report.benchmark;
    lines.push("", `## Benchmark (original §9 target, fan-out 32): **${v.result}**`, "", `${v.reason}.${v.decision13Rate ? ` Rate: ${v.decision13Rate} declared events per second.` : ""}`, "",
      `Highest passing rate per fan-out (screening): ${Object.entries(v.envelope).map(([f, r]) => `${f} → ${r ?? "none"}`).join("; ")}.`);
  }
  if (report.probe) {
    const p = report.probe;
    const m = (x) => Number(x).toFixed(2);
    lines.push("", "## Cost of one execution (probe)", "", "Main-thread time (event-loop utilisation) and wall time per operation, one at a time.", "",
      "| Part | Main thread ms | Wall ms p50 / p99 |", "|---|---|---|",
      `| execution_history write, synchronous=FULL (production) | ${m(p.history.full.mainThreadMsPerOp)} | ${m(p.history.full.wallMs.p50)} / ${m(p.history.full.wallMs.p99)} |`,
      `| the same write, synchronous=NORMAL on a scratch database (diagnostic only) | ${m(p.history.normalDiagnostic.mainThreadMsPerOp)} | ${m(p.history.normalDiagnostic.wallMs.p50)} / ${m(p.history.normalDiagnostic.wallMs.p99)} |`,
      `| isolate lifecycle (create, context, compile, run, dispose); constructor alone ${m(p.isolate.constructMs.p50)} ms | ${m(p.isolate.mainThreadMsPerOp)} | ${m(p.isolate.wallMs.p50)} / ${m(p.isolate.wallMs.p99)} |`,
      `| full no-op execution through the engine | ${m(p.execution.mainThreadMsPerOp)} | ${m(p.execution.wallMs.p50)} / ${m(p.execution.wallMs.p99)} |`,
      `| of which not the history write (sandbox wiring, engine, gate, recorder) | ${m(p.restMainThreadMsPerExecution)} | |`, "",
      `Predicted loop stretch per emit (fan-out × main-thread time per execution): ${Object.entries(p.predictedStretchMs).map(([f, ms]) => `${f} → ${Number(ms).toFixed(0)} ms`).join("; ")}.`);
  }
  const rows = (entries) => ["| Fan-out | Rate | Batch | Status | Measured s | Accepted/s | Started/s | Completed/s | queue_full/s | Loop p50 / p99 / max ms | Window p99s ms | Dispatch µs p50/p99 | Emit→start ms | CPU % | Log lines/s |",
    "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|---|",
    ...entries.map((e) => e.status === "not-run"
      ? `| ${e.fanOut} | ${e.rate} | ${e.batch} | not run: ${e.reason} | | | | | | | | | | | |`
      : `| ${e.fanOut} | ${e.rate} | ${e.batch} | ${e.status === "pass" ? "pass" : `**fail**${e.stoppedEarly ? " (stopped early)" : ""}`} | ${e.summary.measuredSeconds} | ${e.summary.acceptedPerSecond} | ${e.summary.deliveriesStartedPerSecond} | ${e.summary.completedPerSecond} | ${e.summary.queueFullPerSecond} | ${e.summary.loopDelayMs} | ${e.summary.windowP99Ms} | ${e.summary.dispatchMicros} | ${e.summary.emitToStartMs} | ${e.summary.cpuPercentOfOneCore} | ${e.summary.logLinesPerSecond} |`)];
  const details = (e) => e.status === "not-run" ? [] : ["", `### Fan-out ${e.fanOut}, ${e.rate}/s: ${e.status}`, "",
    `Heap after GC (MiB, one a minute): ${e.summary.heapAfterGcMiB}. RSS ${e.summary.rssMiB} MiB. Gate: ${e.summary.gate}. SQLite read (µs): ${e.summary.sqliteReadMicros}.${e.earlyStopRule ? ` Stopped early: ${e.earlyStopRule}.` : ""}`, "",
    ...checkTable(e.checks)];
  if (report.screened.length) {
    lines.push("", `## Screening (${SCREEN.warmupSeconds} s warm-up + up to ${SCREEN.seconds} s; early stop after ${FAIL_WINDOWS} consecutive 10 s windows with p99 ≥ ${LOOP_P99_LIMIT_MS} ms)`, "", ...rows(report.screened));
  }
  if (report.soaks.length) lines.push("", `## Soak (${SOAK.warmupSeconds} s warm-up + ${SOAK.seconds} s)`, "", ...rows(report.soaks), ...report.soaks.flatMap(details));
  if (report.overload) {
    const o = report.overload;
    lines.push("", `## Overload: fan-out 32 at ${OVERLOAD.rate}/s for ${OVERLOAD.seconds} s, then ${OVERLOAD.recoverySeconds} s idle (safe degradation, not throughput)${o.error ? " (**did not complete**)" : ""}`, "");
    if (o.error) lines.push(o.error);
    else lines.push(...rows([o.entry]), "", ...(o.notes ?? []).map((n) => `- ${n}`), "", ...checkTable(o.checks));
  }
  if (report.stress.length) lines.push("", `## Stress (${STRESS.warmupSeconds} s warm-up + ${STRESS.seconds} s, no early stop)`, "", ...rows(report.stress), ...report.stress.flatMap(details));
  if (report.screened.length) lines.push("", "## Screening details", ...report.screened.flatMap(details));
  for (const [name, s] of Object.entries(report.scenarios)) {
    lines.push("", `## Scenario: ${name}${s.error ? " (**did not complete**)" : ""}`, "");
    if (s.error) { lines.push(s.error); continue; }
    lines.push(...(s.notes ?? []).map((n) => `- ${n}`), "", ...checkTable(s.checks));
  }
  return lines.join("\n") + "\n";
}

/** One configuration of the primary test. */
async function measure(kind, fanOut, rate, window, stopOnFailure) {
  const batch = batchFor(rate);
  const name = `${kind}-f${fanOut}-r${rate}`;
  const result = await work(name, { fresh: true, consumers: fanOut, rate, batch, ...window }, { stopOnFailure });
  const checks = evaluateLoad(result, { rate, fanOut });
  if (result.earlyStopRule) checks.unshift({ name: `p99 event-loop delay stayed under ${LOOP_P99_LIMIT_MS} ms in repeated windows`, ok: false, detail: `${result.earlyStopRule}: ${result.windows.map((w) => w.toFixed(1)).join(", ")} ms` });
  const heapOk = checks.find((c) => c.name.startsWith("heap after GC"))?.ok ?? null;
  const entry = { fanOut, rate, batch, status: passed(checks) ? "pass" : "fail", stoppedEarly: Boolean(result.earlyStopRule), earlyStopRule: result.earlyStopRule, measuredSeconds: result.measuredSeconds, heapOk, checks, summary: summary(result) };
  cleanSite(name);
  console.log(`   ${entry.status}: loop ${entry.summary.loopDelayMs} ms, windows ${entry.summary.windowP99Ms}, ${entry.summary.acceptedPerSecond}/s accepted, ${entry.summary.deliveriesStartedPerSecond}/s started`);
  for (const c of checks.filter((c) => c.ok === false)) console.log(`   FAIL ${c.name}: ${c.detail}`);
  return entry;
}

async function probe() {
  report.probe = await work("probe", { mode: "probe", fresh: true, producers: 0, consumers: 0, rate: 0, batch: 1, warmupSeconds: 0, seconds: 0, probeIterations: 200 });
  cleanSite("probe");
  save();
}

async function screen() {
  // A larger fan-out never passes a rate the smaller one failed, so its search is bounded.
  let hi = RATES.length - 1;
  for (const fanOut of FANOUTS) {
    const ran = new Map();
    const best = await searchHighestPassing(RATES, hi, async (i) => {
      const entry = await measure("screen", fanOut, RATES[i], SCREEN, true);
      ran.set(i, entry);
      report.screened.push(entry);
      save();
      return entry.status === "pass";
    });
    for (let i = 0; i < RATES.length; i++) {
      if (ran.has(i)) continue;
      const reason = best < 0 ? `fan-out ${fanOut} failed at ${RATES[0]}/s`
        : i > hi ? `fan-out ${FANOUTS[FANOUTS.indexOf(fanOut) - 1]} did not pass ${RATES[i]}/s`
          : i < best ? `${RATES[best]}/s passed` : `a lower rate failed at fan-out ${fanOut}`;
      report.screened.push({ fanOut, rate: RATES[i], batch: batchFor(RATES[i]), status: "not-run", reason });
    }
    report.screened.sort((a, b) => a.fanOut - b.fanOut || a.rate - b.rate);
    hi = Math.max(0, best);
    save();
  }
  if (flag("--no-soak")) return;
  if (BENCHMARK) {
    // The benchmark: one soak of the largest fan-out that passed, at its highest passing rate.
    const passing = report.screened.filter((e) => e.status === "pass").sort((a, b) => b.fanOut - a.fanOut || b.rate - a.rate);
    if (passing.length) report.soaks.push(await measure("soak", passing[0].fanOut, passing[0].rate, SOAK, true));
    save();
    return;
  }
  // Practical: soak the largest required fan-out at its limit; if that fails, once more one rate lower.
  const target = [...REQUIRED].reverse().find((f) => report.screened.some((e) => e.fanOut === f && e.status === "pass"));
  if (target === undefined) return;
  const best = Math.max(...report.screened.filter((e) => e.fanOut === target && e.status === "pass").map((e) => e.rate));
  const first = await measure("soak", target, best, SOAK, true);
  report.soaks.push(first);
  save();
  const lower = RATES.filter((r) => r < best).pop();
  if (first.status !== "pass" && lower !== undefined) {
    report.soaks.push(await measure("soak", target, lower, SOAK, true));
    save();
  }
}

async function overload() {
  const name = "overload-f32";
  try {
    const result = await work(name, { fresh: true, consumers: 32, rate: OVERLOAD.rate, batch: batchFor(OVERLOAD.rate), warmupSeconds: 10, seconds: OVERLOAD.seconds, track: true,
      overload: { forgedPerSecond: 50, recoverySeconds: OVERLOAD.recoverySeconds } });
    const checks = evaluateOverload(result, { fanOut: 32 });
    const r = result.recovery;
    const health = r.healthDuringOverloadMs.length ? `${Math.min(...r.healthDuringOverloadMs).toFixed(0)}–${Math.max(...r.healthDuringOverloadMs).toFixed(0)} ms` : "-";
    report.overload = {
      passed: passed(checks), checks,
      entry: { fanOut: 32, rate: OVERLOAD.rate, batch: batchFor(OVERLOAD.rate), status: passed(checks) ? "pass" : "fail", checks, summary: summary(result) },
      notes: [
        `Degradation, measured not required: event-loop delay p50 / p99 / max ${summary(result).loopDelayMs} ms; ${summary(result).acceptedPerSecond} of ${OVERLOAD.rate} emits/s accepted (producers are executions too, and wait for the loop); ${summary(result).deliveriesStartedPerSecond} deliveries/s started; ${summary(result).queueFullPerSecond}/s refused as queue_full; the health route took ${health} during the overload.`,
        `Recovery: the gate drained ${Math.round(r.drainMs)} ms after the load stopped; idle p99 ${r.idleLoopDelayMs.p99.toFixed(1)} ms; one emit then started all ${r.probe.started} deliveries in ${r.probe.ms.toFixed(0)} ms.`,
        `Authority: ${r.forgedInjected} forged envelopes through MQTT ingest and a bound-but-unapproved consumer; ${result.track.foreignStarts} foreign deliveries, ${r.unapprovedExecutions} unapproved executions.`,
      ],
    };
    console.log(`   ${report.overload.passed ? "pass" : "FAIL"}`);
    for (const c of checks.filter((c) => c.ok === false)) console.log(`   FAIL ${c.name}: ${c.detail}`);
  } catch (error) {
    report.overload = { passed: false, error: error instanceof Error ? error.message : String(error), checks: [{ name: "completed", ok: false, detail: String(error) }] };
    console.log(`   did not complete: ${report.overload.error}`);
  }
  cleanSite(name);
  save();
}

async function stress() {
  for (const fanOut of FANOUTS) for (const rate of RATES) {
    report.stress.push(await measure("stress", fanOut, rate, STRESS, false));
    save();
  }
}

async function scenario(name, run) {
  try {
    const { checks, notes = [] } = await run();
    report.scenarios[name] = { checks, notes };
    console.log(`   ${passed(checks) ? "pass" : "FAIL"}`);
    for (const c of checks.filter((c) => c.ok === false)) console.log(`   FAIL ${c.name}: ${c.detail}`);
  } catch (error) {
    report.scenarios[name] = { error: error instanceof Error ? error.message : String(error), checks: [{ name: "completed", ok: false, detail: String(error) }] };
    console.log(`   did not complete: ${report.scenarios[name].error}`);
  }
  cleanSite(name);
  save();
}

async function scenarios() {
  const base = { rate: SCENARIO_RATE, batch: batchFor(SCENARIO_RATE), consumers: DESIGN_FANOUT, warmupSeconds: 10, seconds: SCENARIO_SECONDS, track: true };
  const third = Math.round(SCENARIO_SECONDS / 3);
  await scenario("broker-outage", async () => {
    const result = await work("broker-outage", { ...base, fresh: true, ...(MQTT ? { mqtt: MQTT } : {}),
      actions: [{ at: third, action: "broker-down" }, { at: 2 * third, action: "broker-up" }] });
    return {
      checks: evaluateBroker(result, { fanOut: DESIGN_FANOUT }),
      notes: [
        MQTT ? "A real Mosquitto broker, stopped and started with docker; an observer client records every copy it delivers." : "No broker was given (--mqtt-url): the broker is the test app's recording publisher, which throws while down as MqttService.publish does when not connected.",
        `Outage from ${(result.marks.brokerDownAt / 1000).toFixed(1)} s to ${(result.marks.brokerUpAt / 1000).toFixed(1)} s of the measured window; ${result.broker.refused} emits returned reason "broker"; ${result.broker.startsWhileDown} deliveries started meanwhile.`,
        `aeolus_event_broker_copy_failures_total: ${Object.entries(result.metrics.brokerCopyFailures ?? {}).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}; ${result.logs.brokerErrors} error lines.`,
        `Log lines: ${result.logs.lines}; most frequent: ${result.logs.top.slice(0, 4).map(([k, n]) => `${k} (${n})`).join("; ")}.`,
      ],
    };
  });
  await scenario("withdraw-and-replace", async () => {
    // Consumers hold one command each for 100 ms, so deliveries stay queued while the loop is free
    // to serve the routes: with Logic that returns at once, a fan-out burst is drained before
    // any request is read, so a withdrawal or save never finds a queued delivery.
    const result = await work("withdraw-and-replace", { ...base, fresh: true, consumerHoldMs: 100, actions: [{ at: third, action: "withdraw" }, { at: Math.round(SCENARIO_SECONDS / 2), action: "replace" }] });
    return {
      checks: evaluateDequeue(result, { producers: PRODUCERS }),
      notes: [
        "Consumer Logic sends one device command that a simulated actuator holds for 100 ms, so deliveries wait in the gate while routes are served.",
        `8 subscriptions withdrawn through the route (all at once) with ${result.marks.withdrawQueued} of their deliveries queued at the commits; 4 consumers replaced by project saves through the route with ${result.marks.replaceQueued} of their deliveries queued at registration. Superseded at dequeue: ${result.outcomes.superseded ?? 0}.`,
      ],
    };
  });
  await scenario("kill-and-restart", async () => {
    const killed = await work("kill-and-restart-a", { ...base, site: "kill-and-restart", fresh: true, actions: [{ at: Math.round(SCENARIO_SECONDS / 2), action: "kill" }] });
    if (!killed.killed) throw new Error("the first process was not killed");
    const after = await work("kill-and-restart-b", { ...base, site: "kill-and-restart", fresh: false, warmupSeconds: 0, seconds: Math.round(SCENARIO_SECONDS / 2) });
    return {
      checks: evaluateRestart(killed.killed, after, { fanOut: DESIGN_FANOUT, producers: PRODUCERS }),
      notes: [`SIGKILL with ${killed.killed.queued} deliveries queued and ${killed.killed.active} running; the second process started on the same database and journal (reconciliation, then registration) and ran ${after.measuredSeconds.toFixed(0)} s.`],
    };
  });
  cleanSite("kill-and-restart");
  await scenario("bucket-churn", async () => {
    // Twice the installation limit across 48 producers of 32 events each, four replaced every ten seconds.
    const result = await work("bucket-churn", { ...base, fresh: true, mode: "churn", producers: 48, consumers: 0, rate: 400, track: false });
    return {
      checks: [...evaluateChurn(result), ...accounting(result, {}).filter((c) => !c.name.startsWith("Prometheus"))],
      notes: [`${result.limiter.keys} keys took tokens; the map peaked at ${result.limiter.maxSize} (threshold ${result.limiter.sweepAbove}, ${result.limiter.sweeps} sweeps) and held ${result.limiter.afterQuiet} after a quiet refill window.`],
    };
  });
}

try {
  if (!ONLY || ONLY === "probe") await probe();
  if (STRESS) await stress();
  else if (!ONLY || ONLY === "screen") await screen();
  if (!STRESS && !BENCHMARK && (!ONLY || ONLY === "overload")) await overload();
  if (!ONLY || ONLY === "scenarios") await scenarios();
  if (!STRESS && report.screened.length) {
    if (BENCHMARK) report.benchmark = verdict({ screened: report.screened, soak: report.soaks[0] ?? null });
    else if (!ONLY) {
      report.verdict = practicalVerdict({ screened: report.screened, soaks: report.soaks, overload: report.overload, scenarios: report.scenarios,
        required: REQUIRED, extra: FANOUTS.filter((f) => !REQUIRED.includes(f)), soakSeconds: SOAK.seconds, deviations: DEVIATIONS });
      report.acceptance.c4 = report.verdict.acceptance;
    }
  }
} finally {
  save();
  if (!KEEP) removeScratch(OUT, SCRATCH);
}
const scenariosOk = Object.values(report.scenarios).every((s) => passed(s.checks));
const performanceOk = STRESS ? report.stress.every((e) => e.status === "pass")
  : BENCHMARK ? report.benchmark?.result === "PASSED"
    : report.verdict ? report.verdict.result === "PASSED" : report.overload ? report.overload.passed : true;
const ok = performanceOk && scenariosOk;
console.log(`\nC4 acceptance: ${report.acceptance.c4}${DEVIATIONS.length ? ` (custom run: ${DEVIATIONS.length} difference${DEVIATIONS.length === 1 ? "" : "s"} from the formal plan)` : ""}. ${report.verdict ? `This run's checks: ${report.verdict.result} (${report.verdict.reason}). ` : ""}${report.benchmark ? `Benchmark: ${report.benchmark.result} (${report.benchmark.reason}). ` : ""}Scenarios: ${Object.keys(report.scenarios).length === 0 ? "not run" : scenariosOk ? "pass" : "FAIL"}. Report: ${path.relative(ROOT, path.join(OUT, "event-load.md"))}`);
process.exit(ok ? 0 : 1);
