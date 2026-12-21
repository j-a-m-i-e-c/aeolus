#!/usr/bin/env node
// scripts/h6/event-load.mjs — F3-E2-C4: the trusted event-dispatch load test and its
// scenarios (docs/architecture/application-events.md §9, decision 13). Each run is a fresh
// process: src/__test-helpers__/event-load-worker.ts, the real app with real isolates.
//
//   node scripts/h6/event-load.mjs                       the primary test, then the scenarios
//   options:
//     --seconds 600 --warmup 60          the primary test's measured window and warm-up
//     --rates 200,100,50,20,10,5,2,1     tried in order until one passes (decision 13)
//     --scenario-seconds 60 --scenario-rate 200
//     --only load|scenarios              one part only
//     --mqtt-url <url> --mqtt-container <name>
//                                        a real broker for the broker scenario: an anonymous
//                                        listener this run may stop and start (H6 starts one)
//     --synchronous NORMAL               diagnostic only: SQLite synchronous=NORMAL instead of
//                                        FULL, which machine access requires of the connection
//                                        (H3a); never a pass
//     --consumers 32                     diagnostic only below 32: the fan-out per emit
//     --out <dir> --keep                 results directory; keep the databases
//
// Primary: 10 producers emit a combined <rate> declared events per second, 32 consumers are
// each subscribed (bound and approved through the routes) to all 10, and consumer Logic
// returns at once. Scenarios at --scenario-rate: a broker outage, withdrawal and consumer
// replacement with deliveries queued, SIGKILL and restart with deliveries queued, and the
// bucket map under more than 1,024 keys with producer churn.
//
// Results: <out>/event-load.json and event-load.md. Exit 0 when a rate passed and every
// scenario passed.
import { fork } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import { accounting, batchFor, countLogLine, evaluateBroker, evaluateChurn, evaluateDequeue, evaluateLoad, evaluateRestart, highestPassing, passed } from "./event-load-criteria.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const WORKER = path.join(ROOT, "src/__test-helpers__/event-load-worker.ts");
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const option = (name, fallback) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : fallback; };
const SECONDS = Number(option("--seconds", "600"));
const WARMUP = Number(option("--warmup", "60"));
const RATES = option("--rates", "200,100,50,20,10,5,2,1").split(",").map(Number).filter((n) => n > 0);
const SCENARIO_SECONDS = Number(option("--scenario-seconds", "60"));
const SCENARIO_RATE = Number(option("--scenario-rate", "200"));
const ONLY = option("--only", "");
const SYNCHRONOUS = option("--synchronous", undefined);
const MQTT = option("--mqtt-url") ? { url: option("--mqtt-url"), ...(option("--mqtt-container") ? { container: option("--mqtt-container") } : {}) } : undefined;
const OUT = path.resolve(option("--out", path.join(ROOT, "test-results", "event-load", new Date().toISOString().replace(/[:.]/g, "-"))));
const KEEP = flag("--keep");
const PRODUCERS = 10;
const CONSUMERS = Number(option("--consumers", "32"));
fs.mkdirSync(OUT, { recursive: true });

/** One worker process. Resolves with its result, or with the kill handshake when it asks to be killed. */
function work(name, config) {
  const site = path.join(OUT, "sites", config.site ?? name);
  if (config.fresh) fs.rmSync(site, { recursive: true, force: true });
  fs.mkdirSync(path.join(site, "data"), { recursive: true });
  const full = {
    mode: "load", producers: PRODUCERS, consumers: CONSUMERS, actions: [], track: false, ...config,
    dbPath: path.join(site, "data", "aeolus.db"), secretsDir: path.join(site, "secrets"), out: path.join(OUT, `${name}.json`),
    ...(SYNCHRONOUS ? { synchronous: SYNCHRONOUS } : {}),
  };
  delete full.site;
  fs.rmSync(full.out, { force: true });
  fs.rmSync(`${full.out}.killed`, { force: true });
  console.log(`\n== ${name}: ${full.mode}, ${full.rate}/s, batch ${full.batch}, ${full.warmupSeconds}+${full.seconds} s${full.mqtt ? ", real broker" : ""}`);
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
    const limit = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, (full.warmupSeconds + full.seconds + 900) * 1000);
    child.on("message", (m) => {
      if (m.type === "measuring") console.log(`   set up in ${m.setupSeconds.toFixed(1)} s; measuring`);
    });
    child.on("exit", (code, signal) => {
      clearTimeout(limit);
      const logSummary = { lines, top: Object.entries(logs).sort((a, b) => b[1] - a[1]).slice(0, 12) };
      // The kill action: the worker wrote what was queued, then sent itself SIGKILL.
      const marker = `${full.out}.killed`;
      if (signal === "SIGKILL" && !timedOut && fs.existsSync(marker)) {
        resolve({ killed: JSON.parse(fs.readFileSync(marker, "utf8")), logSummary });
      } else if (code !== 0 || !fs.existsSync(full.out)) {
        reject(new Error(`${name} exited ${code ?? signal}: ${stderr.slice(-1500)}`));
      } else {
        const result = JSON.parse(fs.readFileSync(full.out, "utf8"));
        result.logs = logSummary;
        fs.writeFileSync(full.out, JSON.stringify(result, null, 1));
        resolve(result);
      }
    });
  });
}
const cleanSite = (name) => { if (!KEEP) fs.rmSync(path.join(OUT, "sites", name), { recursive: true, force: true }); };

function summary(result) {
  const r = result;
  const f = (x, d = 1) => (x === null || x === undefined ? "-" : Number(x).toFixed(d));
  return {
    acceptedPerSecond: f((r.emits?.accepted ?? 0) / r.measuredSeconds),
    deliveriesStartedPerSecond: f(r.starts / r.measuredSeconds),
    queueFullPerSecond: f((r.outcomes?.queue_full ?? 0) / r.measuredSeconds),
    loopDelayMs: `${f(r.loopDelayMs.p50)} / ${f(r.loopDelayMs.p99)} / ${f(r.loopDelayMs.max)}`,
    emitMicros: r.emitMicros ? `${f(r.emitMicros.p50, 0)} / ${f(r.emitMicros.p99, 0)} / ${f(r.emitMicros.max, 0)}` : "-",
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

const report = { started: new Date().toISOString(), host: { arch: process.arch, platform: process.platform, release: os.release(), cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model ?? null, totalMemMiB: Math.round(os.totalmem() / 1048576), node: process.version },
  diagnosticSynchronous: SYNCHRONOUS ?? null, rungs: [], highestPassingRate: null, scenarios: {} };
const save = () => {
  fs.writeFileSync(path.join(OUT, "event-load.json"), JSON.stringify(report, null, 1));
  fs.writeFileSync(path.join(OUT, "event-load.md"), markdown());
};
function markdown() {
  const lines = [`# F3-E2-C4 event-dispatch load test`, "", `${report.started}; ${report.host.cpuModel ?? "?"} (${report.host.cpus} CPUs, ${report.host.totalMemMiB} MiB), ${report.host.platform} ${report.host.release} ${report.host.arch}, Node ${report.host.node}.`];
  if (report.diagnosticSynchronous) lines.push("", `**Diagnostic run: SQLite synchronous=${report.diagnosticSynchronous}, not the production setting. Not a pass.**`);
  if (CONSUMERS !== 32) lines.push("", `**Diagnostic run: ${CONSUMERS} consumers per producer, not the fan-out of 32 that decision 13 is tested at. Not a pass.**`);
  if (report.rungs.length) {
    lines.push("", `## Primary: ${PRODUCERS} producers, ${CONSUMERS} consumers each subscribed to all, ${WARMUP} s warm-up + ${SECONDS} s`, "",
      `Highest passing rate: **${report.highestPassingRate ?? "none"}**.`, "",
      "| Rate | Batch | Pass | Accepted/s | Started/s | queue_full/s | Loop p50/p99/max ms | Emit µs p50/p99/max | Dispatch µs p50/p99 | Emit→start ms p50/p99 | Consumer run ms p50/p99 | CPU % of a core | RSS MiB | Log lines/s |",
      "|---|---|---|---|---|---|---|---|---|---|---|---|---|---|");
    for (const r of report.rungs) {
      const s = r.summary;
      lines.push(`| ${r.rate} | ${r.batch} | ${passed(r.checks) ? "pass" : "**fail**"} | ${s.acceptedPerSecond} | ${s.deliveriesStartedPerSecond} | ${s.queueFullPerSecond} | ${s.loopDelayMs} | ${s.emitMicros} | ${s.dispatchMicros} | ${s.emitToStartMs} | ${s.consumerExecutionMs} | ${s.cpuPercentOfOneCore} | ${s.rssMiB} | ${s.logLinesPerSecond} |`);
    }
    for (const r of report.rungs) {
      lines.push("", `### ${r.rate}/s`, "", `Heap after GC (MiB, one a minute): ${r.summary.heapAfterGcMiB}. Gate: ${r.summary.gate}. SQLite read (µs): ${r.summary.sqliteReadMicros}.`, "", "| Check | Result | Detail |", "|---|---|---|",
        ...r.checks.map((c) => `| ${c.name} | ${c.ok === null ? "not measured" : c.ok ? "pass" : "**FAIL**"} | ${c.detail.replace(/\|/g, "/")} |`),
        "", "Most frequent log lines: " + r.logs.top.map(([k, n]) => `\`${k}\` ${n}`).join("; "));
    }
  }
  for (const [name, s] of Object.entries(report.scenarios)) {
    lines.push("", `## Scenario: ${name}${s.error ? " (**did not complete**)" : ""}`, "");
    if (s.error) { lines.push(s.error); continue; }
    lines.push(...(s.notes ?? []).map((n) => `- ${n}`), "", "| Check | Result | Detail |", "|---|---|---|",
      ...s.checks.map((c) => `| ${c.name} | ${c.ok === null ? "not measured" : c.ok ? "pass" : "**FAIL**"} | ${c.detail.replace(/\|/g, "/")} |`));
  }
  return lines.join("\n") + "\n";
}

async function primary() {
  for (const rate of RATES) {
    const batch = batchFor(rate);
    const name = `load-${rate}`;
    const result = await work(name, { fresh: true, rate, batch, warmupSeconds: WARMUP, seconds: SECONDS });
    const checks = evaluateLoad(result, { rate, fanOut: CONSUMERS });
    report.rungs.push({ rate, batch, checks, summary: summary(result), logs: result.logs });
    cleanSite(name);
    console.log(`   ${passed(checks) ? "pass" : "FAIL"}: ${JSON.stringify(summary(result))}`);
    for (const c of checks.filter((c) => c.ok === false)) console.log(`   FAIL ${c.name}: ${c.detail}`);
    save();
    if (passed(checks)) break;
  }
  report.highestPassingRate = SYNCHRONOUS || CONSUMERS !== 32 ? null : highestPassing(report.rungs);
  save();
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
  const base = { rate: SCENARIO_RATE, batch: batchFor(SCENARIO_RATE), warmupSeconds: 10, seconds: SCENARIO_SECONDS, track: true };
  const third = Math.round(SCENARIO_SECONDS / 3);
  await scenario("broker-outage", async () => {
    const result = await work("broker-outage", { ...base, fresh: true, ...(MQTT ? { mqtt: MQTT } : {}),
      actions: [{ at: third, action: "broker-down" }, { at: 2 * third, action: "broker-up" }] });
    return {
      checks: evaluateBroker(result, { fanOut: CONSUMERS }),
      notes: [
        MQTT ? "A real Mosquitto broker, stopped and started with docker; an observer client records every copy it delivers." : "No broker was given (--mqtt-url): the broker is the test app's recording publisher, which throws while down as MqttService.publish does when not connected.",
        `Outage from ${(result.marks.brokerDownAt / 1000).toFixed(1)} s to ${(result.marks.brokerUpAt / 1000).toFixed(1)} s of the measured window; ${result.broker.refused} emits returned reason "broker"; ${result.broker.startsWhileDown} deliveries started meanwhile.`,
        "No Prometheus counter records a failed broker copy: it is logged at error level for every emit and returned to Logic as reason \"broker\" (the MQTT connection gauge shows the outage).",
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
      checks: evaluateRestart(killed.killed, after, { fanOut: CONSUMERS, producers: PRODUCERS }),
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
  if (ONLY !== "scenarios") await primary();
  if (ONLY !== "load") await scenarios();
} finally {
  save();
  if (!KEEP) fs.rmSync(path.join(OUT, "sites"), { recursive: true, force: true });
}
const ok = !SYNCHRONOUS && CONSUMERS === 32 && (ONLY === "scenarios" || report.highestPassingRate !== null) && Object.values(report.scenarios).every((s) => passed(s.checks));
console.log(`\n${ok ? "Passed" : "Not passed"}. Highest passing rate: ${report.highestPassingRate ?? "none"}. Report: ${path.relative(ROOT, path.join(OUT, "event-load.md"))}`);
process.exit(ok ? 0 : 1);
