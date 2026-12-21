// src/__test-helpers__/event-load-worker.ts — one run of the F3-E2-C4 event-dispatch load
// test in its own process, driven by scripts/h6/event-load.mjs (application-events §9,
// decision 13). Not part of the unit or integration suites.
//
//   node --expose-gc --no-node-snapshot --import tsx event-load-worker.ts '<config JSON>'
//
// It composes the real app (createTestApp with runLogic: real isolates, the real routes,
// approvals, journal on disk, SQLite in WAL mode, the trusted dispatcher, rate limiter,
// gate and Prometheus counters), binds and approves subscriptions through the routes,
// then fires producers through the engine, as a fire does, and records:
//
//   event-loop delay, host emit and dispatch latency, emit-to-start latency, CPU, RSS and
//   heap, gate occupancy, every emit and dispatch outcome, the Prometheus counters, the
//   recorded executions, and the cost of the dispatcher's SQLite read.
//
// In probe mode it instead measures what one execution costs the main thread, part by part.
// The logger is the real one, at LOG_LEVEL, writing to stdout; the driver counts its lines.
// A `stop` message over IPC ends the measurement early (repeated windows failing p99).
// Results go to `config.out` as JSON and progress over IPC. The kill action writes what was
// queued to `<out>.killed` and sends this process SIGKILL.
//
// DB_PATH must name config.dbPath: the auth middleware reads users through getDatabase().
import fs from "node:fs";
import { randomUUID } from "node:crypto";
import os from "node:os";
import { EventEmitter } from "node:events";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { monitorEventLoopDelay, createHistogram, performance, type RecordableHistogram } from "node:perf_hooks";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import request from "supertest";
import jwt from "jsonwebtoken";
import client from "prom-client";
import mqtt, { type MqttClient } from "mqtt";
import type { Express } from "express";
import { createTestApp, TEST_JWT_SECRET } from "./app-factory.js";
import logger from "../logger.js";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import { createKeyringExclusive, generateKeyring, loadKeyring } from "../secrets/keyring.js";
import { createSecretCodec, installSecretCodec } from "../secrets/secret-store.js";
import { installMachineAccess, MachineAccessService } from "../access/service.js";
import { reconcileEventSubscriptions } from "../event-subscriptions/re-evaluation.js";
import { AutomationEventService } from "../automations/automation-event-service.js";
import { EventRateLimiter } from "../automations/event-rate-limiter.js";
import { ExecutionLog, type ExecutionLogEntry } from "../automations/execution-log.js";
import { metricsService as metrics } from "../metrics/metrics-service.js";
import { MqttService } from "../mqtt/mqtt-service.js";
import { AUTOMATION_EVENT_SCHEMA } from "../automations/automation-event-service.js";
import { newEventMetadata } from "../core/event-metadata.js";
import { eventBus as globalBus, CONFIGURATION_INVALIDATED } from "../core/event-bus.js";
import type { AutomationEngine } from "../automations/automation-engine.js";
import type { ActivationService } from "../project-deployments/activation-service.js";
import type { TrustedEventDispatcher, DispatchInput } from "../automations/trusted-event-dispatcher.js";
import type { DeviceRegistry } from "../core/device-registry.js";
import type { ActionResult, Rule, TrustedEventDelivery } from "../core/types.js";
import type { CommandService } from "../automations/command-service.js";
import type { TrustedEventContext } from "../automations/execution-context.js";

const execFileAsync = promisify(execFile);

export type LoadAction = "broker-down" | "broker-up" | "withdraw" | "replace" | "kill";
export interface LoadConfig {
  /** load: the primary test and its scenarios; churn: the bucket map; probe: the cost of one execution. */
  mode: "load" | "churn" | "probe";
  dbPath: string;
  secretsDir: string;
  /** Create the database, keyring, automations and approvals; otherwise start on the existing ones. */
  fresh: boolean;
  producers: number;
  consumers: number;
  /** Offered declared emits per second, across all producers. */
  rate: number;
  /** Emits per producer run. */
  batch: number;
  warmupSeconds: number;
  seconds: number;
  /** Seconds after the start of measurement. */
  actions: Array<{ at: number; action: LoadAction }>;
  /** Record every delivery start (subscription, event, generation, time): scenarios only. */
  track: boolean;
  /**
   * Consumer Logic sends one device command, which a simulated actuator holds this long, so
   * deliveries stay queued while the loop is free for routes (the dequeue scenario). Absent:
   * consumer Logic returns at once.
   */
  consumerHoldMs?: number;
  /** A real broker for the broker copy, and the container to stop and start for an outage. */
  mqtt?: { url: string; container?: string };
  /** probe: iterations of each measurement. */
  probeIterations?: number;
  /**
   * Overload (the safe-degradation test): forged envelopes injected through MQTT ingest
   * while the load runs, a consumer bound but never approved, then an idle recovery window
   * and one emit that must reach every subscription.
   */
  overload?: { forgedPerSecond: number; recoverySeconds: number };
  out: string;
}

const config = JSON.parse(process.argv[2] ?? "{}") as LoadConfig;
const send = (message: Record<string, unknown>) => { process.send?.(message); };
const ms = (ns: number) => ns / 1e6;
const sleep = (n: number) => new Promise((r) => setTimeout(r, n));

// ─── Composition ────────────────────────────────────────────────────────────
type File = { path: string; content: string };
const keyringFile = `${config.secretsDir}/keyring.json`;
const admin = () => {
  const now = Date.now();
  return `Bearer ${jwt.sign({ userId: "u-admin", username: "admin", role: "admin", groupId: null, iat: Math.floor(now / 1000), iatMs: now }, TEST_JWT_SECRET, { expiresIn: "15m" })}`;
};
const contracts = (body: Record<string, unknown>): File => ({ path: "contracts/events.json", content: JSON.stringify({ formatVersion: 1, ...body }) });
const SEQ = { type: "object", properties: { seq: { type: "number" } } };
const PRODUCER: File[] = [
  { path: "logic/index.ts", content: "export default async function run() {\n  const n = Number((context.state as { n?: number }).n ?? 1);\n  for (let i = 0; i < n; i++) events.emit(\"load.tick\", { seq: i });\n}\n" },
  contracts({ publishes: [{ name: "load.tick", version: 1, schema: SEQ }] }),
];
const CHURN_EVENTS = 32;
const CHURN_PRODUCER: File[] = [
  { path: "logic/index.ts", content: `export default async function run() {\n  for (let i = 0; i < ${CHURN_EVENTS}; i++) events.emit("load.e" + i, { seq: i });\n}\n` },
  contracts({ publishes: Array.from({ length: CHURN_EVENTS }, (_, i) => ({ name: `load.e${i}`, version: 1, schema: SEQ })) }),
];
const alias = (p: number) => `p${p}`;
/** Consumer Logic returns at once (or sends one held command); `revision` only changes the source, for a replacement. */
const CONSUMER = (producers: number, revision = 1): File[] => [
  { path: "logic/index.ts", content: `export default async function run() {${config.consumerHoldMs ? "\n  await devices.action(\"pump-a\", \"on\", {});\n" : ""}}\n// revision ${revision}\n` },
  contracts({ subscribes: Array.from({ length: producers }, (_, p) => ({ alias: alias(p), event: "load.tick", version: 1 })) }),
];

function openDb(file: string): DatabaseType {
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  return db;
}
if (config.fresh) {
  fs.mkdirSync(config.secretsDir, { recursive: true });
  createKeyringExclusive(keyringFile, generateKeyring());
}
const keyring = loadKeyring(keyringFile);
installSecretCodec(createSecretCodec(keyring));
const db = openDb(config.dbPath);
if (config.fresh) {
  runMigrations(db, migrations, { skipCheckpoint: true });
  db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u-admin', 'admin', 'x', 'admin', 1)").run();
  db.prepare(`INSERT INTO devices (id, name, type, capabilities, state, integration, last_seen) VALUES ('pump-a', 'Bore pump', 'pump', '["on/off"]', '{}', 'mqtt', 1)`).run();
}
// Startup order as src/index.ts: the journal verified and replayed, subscriptions
// reconciled, then registration (activation.startup), then dispatch.
const machineAccess = new MachineAccessService(db, { secretsDir: config.secretsDir, keyringFile, keyring }).start();
installMachineAccess(machineAccess);
reconcileEventSubscriptions(db);

const bus = new EventEmitter();
bus.setMaxListeners(100);

let mqttService: MqttService | null = null;
if (config.mqtt) {
  mqttService = new MqttService({ brokerUrl: config.mqtt.url, topics: [], automationEventTopicFilter: "aeolus/events/#" } as never, bus);
  await mqttService.connect();
}
// The real logger for the event service too, so its log volume is what production's is.
const app: Express = createTestApp(db, bus, { runLogic: true, eventServiceLogger: logger, ...(mqttService ? { eventPublisher: mqttService } : {}) });
const engine = app.locals.engine as AutomationEngine;
const activation = app.locals.activation as ActivationService;
const dispatcher = app.locals.trustedEventDispatcher as TrustedEventDispatcher;
const limiter = app.locals.eventRateLimiter as EventRateLimiter;
const broker = app.locals.broker as { down: boolean };
const eventPublishes = app.locals.eventPublishes as Array<{ topic: string; payload: string }>;
(app.locals.registry as DeviceRegistry).loadFromDb();
// A simulated actuator for consumerHoldMs: it accepts every command after holding it.
const holdMs = config.consumerHoldMs;
if (holdMs) {
  (app.locals.commandService as CommandService).registerHandler("device_action", async (): Promise<ActionResult> => {
    await sleep(holdMs);
    return { success: true, lifecycleState: "DISPATCHED" };
  });
}
metrics.initialize({ eventBus: bus, getDeviceCount: () => 0, getRuleCount: () => engine.ruleCount });
const startup = activation.startup();

// ─── Instruments ────────────────────────────────────────────────────────────
const rec = {
  measuring: false,
  emitNs: createHistogram(),
  dispatchNs: createHistogram(),
  startLatencyMs: createHistogram(),
  emits: {} as Record<string, number>,
  dispatched: 0,
  droppedAtDispatch: 0,
  brokerRefused: new Set<string>(),
  brokerPublished: 0,
  ownEvents: new Set<string>(),
  starts: 0,
  duplicateStarts: 0,
  seenStarts: new Set<string>(),
  foreignStarts: 0,
  startLog: [] as Array<[string, string, number | null, number]>,
  acceptedPerKey: new Map<string, number>(),
  firesDropped: {} as Record<string, number>,
  startsWhileBrokerDown: 0,
  replayedBrokerCopies: 0,
  fires: 0,
  driverSkipped: 0,
  publishedAt: [] as Array<[string, number]>,
};
let brokerOutage = false;
const bump = (bag: Record<string, number>, key: string, by = 1) => { bag[key] = (bag[key] ?? 0) + by; };

// Every declared emit's host latency and result, in the real event service.
const emitOriginal = AutomationEventService.prototype.emit;
AutomationEventService.prototype.emit = function emit(this: AutomationEventService, name: unknown, payload: unknown) {
  const start = process.hrtime.bigint();
  const result = emitOriginal.call(this, name, payload);
  const ns = Number(process.hrtime.bigint() - start);
  if (!result.declared) return result;
  rec.emitNs.record(Math.max(1, ns));
  const accepted = result.published || result.reason === "broker";
  bump(rec.emits, accepted ? "accepted" : String(result.reason));
  if (accepted) {
    rec.dispatched += result.dispatched ?? 0;
    rec.droppedAtDispatch += result.dropped ?? 0;
    if (config.mode === "churn" && result.topic) rec.acceptedPerKey.set(result.topic, (rec.acceptedPerKey.get(result.topic) ?? 0) + 1);
  }
  if (result.reason === "broker" && result.eventId) rec.brokerRefused.add(result.eventId);
  if (result.published) {
    rec.brokerPublished += 1;
    // With a real broker: when each copy was accepted, to match against what the observer saw.
    if (config.mqtt && result.eventId) rec.publishedAt.push([result.eventId, performance.now() - measureStart]);
  }
  return result;
};
// The dispatcher's own cost: the SQLite read and up to 32 admissions.
const dispatchOriginal = dispatcher.dispatch.bind(dispatcher);
dispatcher.dispatch = (input: DispatchInput) => {
  // Before dispatching: an admitted delivery starts inside dispatch, synchronously.
  if (config.track) rec.ownEvents.add(input.eventId);
  const start = process.hrtime.bigint();
  const result = dispatchOriginal(input);
  rec.dispatchNs.record(Math.max(1, Number(process.hrtime.bigint() - start)));
  // Gate occupancy right after the fan-out, when the queues are fullest. A timer would
  // only sample when the loop is free, which under load is when the queues are empty.
  sampleGate();
  // An armed scenario action starts here, while its targets have deliveries queued.
  if (armed.length && armed[0]!.ready()) armed.shift()!.run();
  return result;
};
// Each delivery as it starts: emit-to-start latency, and in scenarios what started.
const submitOriginal = engine.submitTrustedDelivery.bind(engine);
engine.submitTrustedDelivery = (rule: Rule, delivery: Omit<TrustedEventDelivery, "receivedAt">, trusted: TrustedEventContext,
  hooks: { isCurrent: () => boolean; onStart: () => void; onSuperseded: () => void }) => {
  // In scenarios: deliveries waiting in the gate, per subscription, and what became of them.
  let waiting = false;
  let started = false;
  const settle = (how: "started" | "superseded") => {
    started = true;
    if (!waiting) return;
    waiting = false;
    queuedBySubscription.set(trusted.subscriptionId, (queuedBySubscription.get(trusted.subscriptionId) ?? 0) - 1);
    queuedByConsumer.set(rule.id, (queuedByConsumer.get(rule.id) ?? 0) - 1);
    if (how === "superseded") supersededBySubscription.set(trusted.subscriptionId, (supersededBySubscription.get(trusted.subscriptionId) ?? 0) + 1);
  };
  const admitted = submitOriginal(rule, delivery, trusted, {
  ...hooks,
  onSuperseded: () => {
    settle("superseded");
    hooks.onSuperseded();
  },
  onStart: () => {
    settle("started");
    rec.starts += 1;
    if (brokerOutage) rec.startsWhileBrokerDown += 1;
    rec.startLatencyMs.record(Math.max(1, Date.now() - delivery.emittedAt));
    if (config.track) {
      const key = `${trusted.subscriptionId}:${delivery.eventId}`;
      if (rec.seenStarts.has(key)) rec.duplicateStarts += 1;
      rec.seenStarts.add(key);
      // A start of an event this process never emitted would be a replay.
      if (!rec.ownEvents.has(delivery.eventId)) rec.foreignStarts += 1;
      rec.startLog.push([trusted.subscriptionId, rule.id, rule.deploymentGeneration ?? null, performance.now()]);
    }
    hooks.onStart();
  },
  });
  if (config.track && admitted.status === "queued" && !started) {
    waiting = true;
    queuedBySubscription.set(trusted.subscriptionId, (queuedBySubscription.get(trusted.subscriptionId) ?? 0) + 1);
    queuedByConsumer.set(rule.id, (queuedByConsumer.get(rule.id) ?? 0) + 1);
  }
  return admitted;
};
const queuedBySubscription = new Map<string, number>();
const supersededBySubscription = new Map<string, number>();
const armed: Array<{ ready: () => boolean; run: () => void }> = [];
const queuedByConsumer = new Map<string, number>();
const queuedFor = (consumer: string) => queuedByConsumer.get(consumer) ?? 0;
// When a save's new generation is registered (the replacement scenario): synchronously,
// inside the save, so nothing runs between this snapshot and the registration.
const reconcileOriginal = activation.reconcile.bind(activation);
const registeredAt = new Map<string, { generation: number | null; at: number; queued: number }>();
activation.reconcile = (id: string) => {
  const queued = queuedFor(id);
  const status = reconcileOriginal(id);
  registeredAt.set(id, { generation: engine.getRule(id)?.deploymentGeneration ?? null, at: performance.now(), queued });
  return status;
};
// When a withdrawal commits: the route emits this synchronously after its transaction.
const withdrawnAt = new Map<string, { at: number; queued: number }>();
globalBus.on(CONFIGURATION_INVALIDATED, (event: { resource?: string; id?: string }) => {
  if (event.resource === "event-subscription" && event.id && !withdrawnAt.has(event.id) && withdrawing.has(event.id)) {
    withdrawnAt.set(event.id, { at: performance.now(), queued: queuedBySubscription.get(event.id) ?? 0 });
  }
});
const withdrawing = new Set<string>();

// ─── Setup through the routes ───────────────────────────────────────────────
async function create(name: string, files: File[], triggerType: string): Promise<string> {
  const res = await request(app).post("/api/automations").set("Authorization", admin()).send({ name, ruleType: "script", triggerType, project: { files } });
  if (res.status !== 200) throw new Error(`create ${name}: ${res.status} ${JSON.stringify(res.body)}`);
  return res.body.id as string;
}
const revisionOf = (id: string) => (db.prepare("SELECT revision FROM automation_rules WHERE id = ?").get(id) as { revision: number }).revision;
const subscriptionOf = (consumer: string, a: string) => db.prepare("SELECT id, revision, status, updated_at FROM project_event_subscriptions WHERE subscriber_automation_id = ? AND alias = ?")
  .get(consumer, a) as { id: string; revision: number; status: string; updated_at: number } | undefined;
const idsNamed = (prefix: string) => (db.prepare("SELECT id FROM automation_rules WHERE name LIKE ? ORDER BY name").pluck().all(`${prefix}%`) as string[]);
const pad = (n: number) => String(n).padStart(3, "0");

const setupStarted = performance.now();
let producers: string[];
let consumers: string[] = [];
if (config.mode === "churn") {
  producers = [];
  for (let i = 0; i < config.producers; i++) producers.push(await create(`churn-producer-${pad(i)}`, CHURN_PRODUCER, "none"));
} else if (config.fresh) {
  producers = [];
  for (let i = 0; i < config.producers; i++) producers.push(await create(`load-producer-${pad(i)}`, PRODUCER, "none"));
  for (let c = 0; c < config.consumers; c++) consumers.push(await create(`load-consumer-${pad(c)}`, CONSUMER(config.producers), "events"));
  const listed = await request(app).get("/api/event-producers?event=load.tick&version=1").set("Authorization", admin());
  const digest = new Map((listed.body.producers as Array<{ automationId: string; digest: string }>).map((p) => [p.automationId, p.digest]));
  for (const consumer of consumers) {
    for (let p = 0; p < producers.length; p++) {
      const base = `/api/automations/${consumer}/event-subscriptions/${alias(p)}`;
      const bound = await request(app).put(`${base}/binding`).set("Authorization", admin()).set("If-None-Match", "*").send({ producerAutomationId: producers[p] });
      if (bound.status !== 200) throw new Error(`bind: ${bound.status} ${JSON.stringify(bound.body)}`);
      const approved = await request(app).post(`${base}/approve`).set("Authorization", admin()).set("If-Match", `"${bound.body.subscription.revision}"`)
        .send({ expectedDigest: digest.get(producers[p]!) });
      if (approved.status !== 200) throw new Error(`approve: ${approved.status} ${JSON.stringify(approved.body)}`);
    }
  }
} else {
  producers = idsNamed("load-producer-");
  consumers = idsNamed("load-consumer-");
}
// Overload: one more events consumer, bound to producer 0 and never approved. It must never run.
let unapproved: string | null = null;
if (config.overload && config.fresh) {
  unapproved = await create("load-unapproved", CONSUMER(config.producers), "events");
  const bound = await request(app).put(`/api/automations/${unapproved}/event-subscriptions/${alias(0)}/binding`).set("Authorization", admin()).set("If-None-Match", "*").send({ producerAutomationId: producers[0] });
  if (bound.status !== 200 || bound.body.subscription.status !== "pending") throw new Error(`unapproved bind: ${bound.status} ${JSON.stringify(bound.body)}`);
}
const approvedAtStart = db.prepare("SELECT COUNT(*) FROM project_event_subscriptions WHERE status = 'approved'").pluck().get() as number;
const setupSeconds = (performance.now() - setupStarted) / 1000;

// ─── Probe: what one execution costs the main thread, part by part ──────────
// Each part is measured on its own, one at a time, with the event-loop utilisation (the
// main thread's busy time; isolate threads excluded) and wall time:
//   history   ExecutionLog.push, the one execution_history row every execution writes, on
//             this connection (synchronous=FULL, which machine access requires, H3a); and,
//             as a diagnostic only, on a scratch database with synchronous=NORMAL. The
//             app's connection is never changed;
//   isolate   an isolate's lifecycle alone, as the sandbox runs one per execution: create
//             (synchronous), a context, compile and run an empty script, dispose;
//   execution a full no-op execution through the engine (gate, sandbox with every API
//             wired, recorder and its history write), one at a time.
if (config.mode === "probe") {
  const n = config.probeIterations ?? 200;
  const pct = (xs: number[], q: number) => [...xs].sort((a, b) => a - b)[Math.min(xs.length - 1, Math.floor(q * xs.length))]!;
  const stats = (xs: number[]) => ({ n: xs.length, p50: pct(xs, 0.5), p99: pct(xs, 0.99), mean: xs.reduce((a, b) => a + b, 0) / xs.length });
  async function timed(each: () => unknown) {
    const wall: number[] = [];
    const before = performance.eventLoopUtilization();
    for (let i = 0; i < n; i++) {
      const t = performance.now();
      await each();
      wall.push(performance.now() - t);
    }
    return { wallMs: stats(wall), mainThreadMsPerOp: performance.eventLoopUtilization(before).active / n };
  }
  const entry = (): ExecutionLogEntry => ({ id: randomUUID(), ruleId: "probe", ruleName: "probe", ruleType: "script", triggerTopic: "probe", actions: [], duration: 1, timestamp: Date.now() });
  const historyOn = (target: DatabaseType) => { const log = new ExecutionLog(200, target); return timed(() => log.push(entry())); };
  const historyFull = { synchronous: db.pragma("synchronous", { simple: true }), ...(await historyOn(db)) };
  const scratch = openDb(`${config.dbPath}.scratch`);
  runMigrations(scratch, migrations, { skipCheckpoint: true });
  scratch.pragma("synchronous = NORMAL");
  const historyNormal = { synchronous: scratch.pragma("synchronous", { simple: true }), diagnosticOnly: true, ...(await historyOn(scratch)) };
  scratch.close();
  const ivm = ((await import("isolated-vm")) as unknown as { default: typeof import("isolated-vm") }).default;
  const constructMs: number[] = [];
  const isolate = await timed(async () => {
    const t = performance.now();
    const iso = new ivm.Isolate({ memoryLimit: 32 });
    constructMs.push(performance.now() - t);
    const context = await iso.createContext();
    const script = await iso.compileScript("undefined");
    await script.run(context);
    iso.dispose();
  });
  const noop = await create("probe-noop", [{ path: "logic/index.ts", content: "export default async function run() {}\n" }], "none");
  let failures = 0;
  const execution = await timed(async () => {
    const r = await engine.fire(noop, { topic: "probe", deviceId: `probe-${randomUUID()}`, state: {}, timestamp: Date.now() });
    if (!r.success) failures += 1;
  });
  const perExecution = execution.mainThreadMsPerOp;
  const probe = {
    config: { mode: "probe", iterations: n },
    runtime: { node: process.version, arch: process.arch, platform: process.platform, cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model ?? null },
    history: { full: historyFull, normalDiagnostic: historyNormal },
    isolate: { ...isolate, constructMs: stats(constructMs) },
    execution: { ...execution, failures },
    // What the main thread spends per execution besides the history write: the sandbox's
    // wiring and the engine, gate and recorder.
    restMainThreadMsPerExecution: perExecution - historyFull.mainThreadMsPerOp,
    // One emit's deliveries run back to back: the stretch it blocks the loop, per fan-out.
    predictedStretchMs: Object.fromEntries([1, 4, 8, 32].map((f) => [f, f * perExecution])),
  };
  fs.writeFileSync(config.out, JSON.stringify(probe, null, 1));
  send({ type: "done" });
  process.exit(0);
}

// ─── Real broker: an observer of what the broker delivers ───────────────────
const observed = { messages: 0, eventIds: new Map<string, number>() };
let observer: MqttClient | null = null;
if (config.mqtt) {
  observer = mqtt.connect(config.mqtt.url, { reconnectPeriod: 500, protocolVersion: 5 });
  observer.on("connect", () => { observer!.subscribe("aeolus/events/#"); });
  observer.on("message", (_topic, payload) => {
    observed.messages += 1;
    try {
      const id = (JSON.parse(payload.toString()) as { meta?: { eventId?: string } }).meta?.eventId;
      if (id) observed.eventIds.set(id, (observed.eventIds.get(id) ?? 0) + 1);
    } catch { /* not an envelope */ }
  });
}

// ─── Driver ─────────────────────────────────────────────────────────────────
// Fires producers round-robin on an absolute schedule; a tick more than four behind is
// skipped and counted, so a stalled loop shows as a lower offered rate, not a burst.
function drive(ids: () => string[], firesPerSecond: number, state: Record<string, unknown>) {
  const interval = 1000 / firesPerSecond;
  const t0 = performance.now();
  let k = 0;
  let timer: NodeJS.Timeout | undefined;
  let stopped = false;
  const fire = (id: string) => {
    rec.fires += 1;
    // A distinct deviceId per fire: the gate suppresses a duplicate of a queued request.
    engine.fire(id, { topic: "load/drive", deviceId: `fire-${rec.fires}`, state, timestamp: Date.now() })
      .then((r) => { if (!r.success) bump(rec.firesDropped, r.failureReason ?? "failed"); })
      .catch((e: Error) => bump(rec.firesDropped, e.message.slice(0, 80)));
  };
  const loop = () => {
    if (stopped) return;
    const now = performance.now();
    let n = 0;
    while (t0 + k * interval <= now) {
      const list = ids();
      if (n < 4 && list.length) { fire(list[k % list.length]!); n += 1; } else rec.driverSkipped += 1;
      k += 1;
    }
    timer = setTimeout(loop, Math.max(0, t0 + k * interval - performance.now()));
  };
  loop();
  return () => { stopped = true; clearTimeout(timer); };
}

// ─── Samplers ───────────────────────────────────────────────────────────────
const loop = monitorEventLoopDelay({ resolution: 10 });
const loopWindow = monitorEventLoopDelay({ resolution: 10 });
const gate = { maxActive: 0, maxQueued: 0, maxPerRule: 0, sumQueued: 0, samples: 0 };
const series: Array<Record<string, number>> = [];
const heapAfterGc: Array<[number, number]> = [];
const memory: Array<[number, number, number]> = [];
const limiterSizes = { max: 0 };
const gc = (globalThis as unknown as { gc?: () => void }).gc;
const sampleGate = () => {
  const stats = engine.gateStats;
  const depths = Object.values(stats.queueDepths);
  const queued = depths.reduce((a, b) => a + b, 0);
  gate.maxActive = Math.max(gate.maxActive, stats.activeCount);
  gate.maxQueued = Math.max(gate.maxQueued, queued);
  gate.maxPerRule = Math.max(gate.maxPerRule, ...depths, 0);
  gate.sumQueued += queued;
  gate.samples += 1;
  limiterSizes.max = Math.max(limiterSizes.max, limiter.size);
};
/**
 * A full collection, with the loop-delay monitors paused so the pause is not counted as load.
 * A monitor that was off stays off: re-enabling one makes its first sample span the whole
 * time it was off, since Node keeps the previous sample's timestamp across disable().
 */
const monitorsOn = { loop: false };
const collect = () => {
  if (!gc) return;
  const on = monitorsOn.loop;
  if (on) { loop.disable(); loopWindow.disable(); }
  gc();
  if (on) { loop.enable(); loopWindow.enable(); }
};

// ─── Run ────────────────────────────────────────────────────────────────────
const measureStartWall = { at: 0 };
let measureStart = 0;
let cpuStart = process.cpuUsage();
const baseline = { starts: 0, emits: {} as Record<string, number>, outcomes: {} as Record<string, number>, fires: 0, driverSkipped: 0, firesDropped: {} as Record<string, number> };
const marks: Record<string, unknown> = {};

async function brokerDown(): Promise<void> {
  if (!config.mqtt) { broker.down = true; brokerOutage = true; marks.brokerDownAt = performance.now() - measureStart; return; }
  if (!config.mqtt.container) throw new Error("a broker outage needs mqtt.container");
  await execFileAsync("docker", ["stop", "-t", "0", config.mqtt.container]);
  brokerOutage = true;
  marks.brokerDownAt = performance.now() - measureStart;
}
async function brokerUp(): Promise<void> {
  if (!config.mqtt) { broker.down = false; brokerOutage = false; marks.brokerUpAt = performance.now() - measureStart; return; }
  await execFileAsync("docker", ["start", config.mqtt.container!]);
  const started = performance.now();
  while (!mqttService!.isConnected() && performance.now() - started < 90_000) await sleep(100);
  brokerOutage = false;
  marks.brokerUpAt = performance.now() - measureStart;
  marks.reconnectMs = Math.round(performance.now() - started);
  marks.reconnected = mqttService!.isConnected();
}
const WITHDRAWN = 8;
const REPLACED = 4;
/** Withdraw eight subscriptions through the route, all at once, while their consumers have deliveries queued. */
async function withdraw(): Promise<void> {
  // For each consumer, the subscription with the most deliveries queued now.
  const targets = consumers.slice(0, WITHDRAWN).map((consumer) => {
    const rows = db.prepare("SELECT id, alias, revision FROM project_event_subscriptions WHERE subscriber_automation_id = ? AND status = 'approved' ORDER BY alias").all(consumer) as Array<{ id: string; alias: string; revision: number }>;
    const row = rows.reduce((best, r) => ((queuedBySubscription.get(r.id) ?? 0) > (queuedBySubscription.get(best.id) ?? 0) ? r : best), rows[0]!);
    return { consumer, row };
  });
  for (const t of targets) withdrawing.add(t.row.id);
  const responses = await Promise.all(targets.map((t) => request(app).post(`/api/automations/${t.consumer}/event-subscriptions/${t.row.alias}/withdraw`)
    .set("Authorization", admin()).set("If-Match", `"${t.row.revision}"`).send({})));
  marks.withdrawn = targets.map((t, i) => ({ subscription: t.row.id, http: responses[i]!.status, status: subscriptionOf(t.consumer, t.row.alias)!.status,
    at: withdrawnAt.get(t.row.id)?.at ?? null, queued: withdrawnAt.get(t.row.id)?.queued ?? null, supersededAfter: supersededBySubscription.get(t.row.id) ?? 0 }));
  marks.withdrawQueued = (marks.withdrawn as Array<{ queued: number | null }>).reduce((a, w) => a + (w.queued ?? 0), 0);
}
/** Replace four consumers by a project save through the route, all at once, while they have deliveries queued. */
async function replace(): Promise<void> {
  const targets = consumers.slice(WITHDRAWN, WITHDRAWN + REPLACED);
  const before = new Map(targets.map((c) => [c, engine.getRule(c)?.deploymentGeneration ?? null]));
  for (const c of targets) registeredAt.delete(c);
  const responses = await Promise.all(targets.map((c) => request(app).put(`/api/automations/${c}/project`).set("Authorization", admin())
    .set("If-Match", `"${revisionOf(c)}"`).send({ files: CONSUMER(producers.length, 2) })));
  marks.replaced = targets.map((consumer, i) => {
    const registered = registeredAt.get(consumer);
    return { consumer, http: responses[i]!.status, before: before.get(consumer) ?? null, after: registered?.generation ?? null, at: registered?.at ?? null, queued: registered?.queued ?? null,
      approved: (db.prepare("SELECT COUNT(*) FROM project_event_subscriptions WHERE subscriber_automation_id = ? AND status = 'approved'").pluck().get(consumer) as number) };
  });
  marks.replaceQueued = (marks.replaced as Array<{ queued: number | null }>).reduce((a, r) => a + (r.queued ?? 0), 0);
}
/** SIGKILL itself with deliveries queued, as the crash children do: nothing is flushed or closed. */
function kill(): void {
  const stats = engine.gateStats;
  fs.writeFileSync(`${config.out}.killed`, JSON.stringify({ active: stats.activeCount, queued: Object.values(stats.queueDepths).reduce((a, b) => a + b, 0), emitted: rec.emits.accepted ?? 0 }));
  process.kill(process.pid, "SIGKILL");
}
const anyQueued = () => Object.values(engine.gateStats.queueDepths).some((d) => d > 0);
/** Broker actions run on time; the others are armed and start at the next fan-out that leaves their targets queued. */
async function act(action: LoadAction): Promise<void> {
  if (action === "broker-down") { await brokerDown(); return; }
  if (action === "broker-up") { await brokerUp(); return; }
  marks[`${action}Armed`] = performance.now() - measureStart;
  const done = (error?: Error) => { marks[`${action}Done`] = performance.now() - measureStart; if (error) marks[`${action}Error`] = error.message; };
  if (action === "withdraw") armed.push({ ready: () => consumers.slice(0, WITHDRAWN).some((c) => queuedFor(c) > 0), run: () => { withdraw().then(() => done(), done); } });
  if (action === "replace") armed.push({ ready: () => consumers.slice(WITHDRAWN, WITHDRAWN + REPLACED).some((c) => queuedFor(c) > 0), run: () => { replace().then(() => done(), done); } });
  if (action === "kill") armed.push({ ready: anyQueued, run: kill });
}

let churnStop: (() => void) | null = null;
const firesPerSecond = config.mode === "churn" ? config.rate / CHURN_EVENTS : config.rate / config.batch;
const stopDriver = drive(() => producers, firesPerSecond, config.mode === "churn" ? {} : { n: config.batch });
if (config.mode === "churn") {
  // Producer churn: every ten seconds four producers are deleted and four new ones created.
  let next = config.producers;
  const timer = setInterval(() => {
    void (async () => {
      for (const id of producers.slice(0, 4)) {
        const res = await request(app).delete(`/api/automations/${id}`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`);
        if (res.status === 200 || res.status === 204) producers = producers.filter((p) => p !== id);
      }
      for (let i = 0; i < 4; i++) producers.push(await create(`churn-producer-${pad(next++)}`, CHURN_PRODUCER, "none"));
    })().catch((e: Error) => { marks.churnError = e.message; });
  }, 10_000);
  churnStop = () => clearInterval(timer);
}
const gateTimer = setInterval(sampleGate, 100);
// The recorded broker copies: checked for a refused event coming back (a replay), then dropped.
const prune = setInterval(() => {
  if (rec.brokerRefused.size) {
    for (const p of eventPublishes) {
      const id = (JSON.parse(p.payload) as { meta?: { eventId?: string } }).meta?.eventId;
      if (id && rec.brokerRefused.has(id)) rec.replayedBrokerCopies += 1;
    }
  }
  eventPublishes.length = 0;
}, 1000);
const driveStarted = performance.now();

await sleep(config.warmupSeconds * 1000);
// Measurement starts after the warm-up.
collect();
loop.reset(); loopWindow.reset();
loop.enable(); loopWindow.enable();
monitorsOn.loop = true;
rec.emitNs.reset(); rec.dispatchNs.reset(); rec.startLatencyMs.reset();
Object.assign(gate, { maxActive: 0, maxQueued: 0, maxPerRule: 0, sumQueued: 0, samples: 0 });
limiterSizes.max = 0;
baseline.starts = rec.starts;
baseline.emits = { ...rec.emits };
baseline.fires = rec.fires;
baseline.driverSkipped = rec.driverSkipped;
baseline.firesDropped = { ...rec.firesDropped };
baseline.outcomes = { ...dispatcher.outcomes() };
const heapAtStart = process.memoryUsage().heapUsed;
const rssAtStart = process.memoryUsage().rss;
measureStart = performance.now();
measureStartWall.at = Date.now();
cpuStart = process.cpuUsage();
send({ type: "measuring", setupSeconds });

// Overload: forged envelopes claiming the producers, through the real MQTT ingest boundary,
// and the health route timed every five seconds, as a dashboard would see it.
const forged = { injected: 0 };
const healthMs: number[] = [];
const timedHealth = async () => {
  const t = performance.now();
  const res = await request(app).get("/api/health").set("Authorization", admin());
  return { ms: performance.now() - t, status: res.status };
};
let forgeTimer: NodeJS.Timeout | undefined;
let healthTimer: NodeJS.Timeout | undefined;
if (config.overload) {
  const ingest = new MqttService({ brokerUrl: "mqtt://localhost:1883", topics: [], automationEventTopicFilter: "aeolus/events/#" } as never, bus);
  const each = Math.max(1, Math.round(config.overload.forgedPerSecond / 10));
  forgeTimer = setInterval(() => {
    for (let i = 0; i < each; i++) {
      const producer = producers[forged.injected % producers.length]!;
      const envelope = { schema: AUTOMATION_EVENT_SCHEMA, name: "load.tick", payload: { seq: 0 }, meta: newEventMetadata({ kind: "automation", id: producer }, { ruleId: producer, depth: 0 }) };
      (ingest as unknown as { handleMessage: (t: string, p: Buffer) => void }).handleMessage(`aeolus/events/${producer}/load.tick`, Buffer.from(JSON.stringify(envelope)));
      forged.injected += 1;
    }
  }, 100);
  healthTimer = setInterval(() => { void timedHealth().then((h) => healthMs.push(h.ms)); }, 5000);
}
const pending = [...config.actions].sort((a, b) => a.at - b.at);
let windowCpu = process.cpuUsage();
let windowAt = performance.now();
let windowStarts = rec.starts;
let windowAccepted = rec.emits.accepted ?? 0;
let lastGc = performance.now();
// The driver may end the measurement early, after repeated windows fail the p99 criterion.
let stopRequested: { at: number } | null = null;
process.on("message", (m: { type?: string }) => {
  if (m?.type === "stop" && !stopRequested) stopRequested = { at: (performance.now() - measureStart) / 1000 };
});
while (performance.now() - measureStart < config.seconds * 1000 && !stopRequested) {
  await sleep(1000);
  const elapsed = (performance.now() - measureStart) / 1000;
  while (pending.length && pending[0]!.at <= elapsed) await act(pending.shift()!.action);
  const mem = process.memoryUsage();
  if (Math.round(elapsed) % 5 === 0) memory.push([Math.round(elapsed), mem.rss, mem.heapUsed]);
  if (performance.now() - lastGc >= 60_000) {
    collect();
    heapAfterGc.push([Math.round(elapsed), process.memoryUsage().heapUsed]);
    lastGc = performance.now();
  }
  if (performance.now() - windowAt >= 10_000) {
    const cpu = process.cpuUsage(windowCpu);
    const wall = (performance.now() - windowAt) * 1000;
    series.push({
      t: Math.round(elapsed),
      acceptedPerSecond: ((rec.emits.accepted ?? 0) - windowAccepted) / (wall / 1e6),
      startsPerSecond: (rec.starts - windowStarts) / (wall / 1e6),
      loopP99Ms: ms(loopWindow.percentile(99)),
      loopMaxMs: ms(loopWindow.max),
      cpuPercent: ((cpu.user + cpu.system) / wall) * 100,
      rssMiB: mem.rss / 1048576,
      heapMiB: mem.heapUsed / 1048576,
      limiterSize: limiter.size,
    });
    send({ type: "window", ...series[series.length - 1] });
    loopWindow.reset();
    windowCpu = process.cpuUsage(); windowAt = performance.now(); windowStarts = rec.starts; windowAccepted = rec.emits.accepted ?? 0;
  }
}
const measuredSeconds = (performance.now() - measureStart) / 1000;
const cpu = process.cpuUsage(cpuStart);
stopDriver();
churnStop?.();
clearInterval(forgeTimer);
clearInterval(healthTimer);
const driveSeconds = (performance.now() - driveStarted) / 1000;
loop.disable(); loopWindow.disable();
monitorsOn.loop = false;
// Taken now, so nothing after the measurement (drain, recovery) can reach it.
const loopDelayMs = { p50: ms(loop.percentile(50)), p99: ms(loop.percentile(99)), max: ms(loop.max), mean: ms(loop.mean) };
const stoppedAt = performance.now();
// Let every admitted and queued delivery finish or drop, so the counts balance.
const idle = () => engine.gateStats.activeCount === 0 && Object.values(engine.gateStats.queueDepths).every((d) => d === 0);
while (!idle() && performance.now() - stoppedAt < 60_000) await sleep(20);
await sleep(200);
const quiesced = idle();
const drainMs = performance.now() - stoppedAt;
clearInterval(gateTimer);
clearInterval(prune);

// Overload recovery: an idle window (event-loop delay and the health route), the heap after
// a full collection against before the overload, then one emit that must reach every
// approved subscription and nothing else.
let recovery: Record<string, unknown> | null = null;
if (config.overload) {
  const idleLoop = monitorEventLoopDelay({ resolution: 10 });
  idleLoop.enable();
  const idleHealth: number[] = [];
  const until = performance.now() + config.overload.recoverySeconds * 1000;
  while (performance.now() < until) {
    idleHealth.push((await timedHealth()).ms);
    await sleep(1000);
  }
  idleLoop.disable();
  collect();
  const heapAfter = process.memoryUsage().heapUsed;
  const before = rec.starts;
  const t = performance.now();
  await engine.fire(producers[0]!, { topic: "load/drive", deviceId: "recovery-probe", state: { n: 1 }, timestamp: Date.now() });
  while (rec.starts - before < config.consumers && performance.now() - t < 10_000) await sleep(5);
  const probeMs = performance.now() - t;
  while (!idle() && performance.now() - t < 30_000) await sleep(20);
  recovery = {
    drainMs, quiesced,
    idleLoopDelayMs: { p50: ms(idleLoop.percentile(50)), p99: ms(idleLoop.percentile(99)), max: ms(idleLoop.max) },
    healthDuringOverloadMs: healthMs, healthIdleMs: idleHealth,
    heapAtStart, heapAfterRecovery: heapAfter, rssAtStart, rssAfterRecovery: process.memoryUsage().rss,
    probe: { expected: config.consumers, started: rec.starts - before, ms: probeMs, quiescedAfter: idle() },
    unapprovedExecutions: unapproved ? db.prepare("SELECT COUNT(*) FROM execution_history WHERE rule_id = ?").pluck().get(unapproved) as number : null,
    forgedInjected: forged.injected,
  };
}

// After the load: a quiet refill window, then one emit, so the time-based sweep runs.
const limiterBeforeQuiet = limiter.size;
let limiterAfterQuiet: number | null = null;
if (config.mode === "churn" && producers.length) {
  await sleep(2500);
  await engine.fire(producers[0]!, { topic: "load/drive", deviceId: "", state: {}, timestamp: Date.now() });
  limiterAfterQuiet = limiter.size;
}
/**
 * The limiter alone, on the real clock, for five seconds (several refill windows): takes
 * rotating over 350,000 distinct keys, paced so the installation bucket refills between them.
 */
function syntheticLimiter() {
  const l = new EventRateLimiter();
  collect();
  const before = process.memoryUsage().heapUsed;
  let maxSize = 0;
  let accepted = 0;
  let takes = 0;
  const t0 = performance.now();
  while (performance.now() - t0 < 5000) {
    for (let j = 0; j < 1000; j++, takes++) {
      if (l.take(`p${takes % 50_000}`, `e${takes % 7}`).ok) accepted += 1;
      maxSize = Math.max(maxSize, l.size);
    }
  }
  const seconds = (performance.now() - t0) / 1000;
  collect();
  return { takes, seconds, accepted, maxSize, sweepAbove: l.sweepAbove, sweeps: l.sweepCount, size: l.size, heapDeltaBytes: process.memoryUsage().heapUsed - before };
}
const synthetic = config.mode === "churn" ? syntheticLimiter() : null;

// ─── Results ────────────────────────────────────────────────────────────────
const diff = (now: Record<string, number>, before: Record<string, number>) =>
  Object.fromEntries(Object.entries(now).map(([k, v]) => [k, v - (before[k] ?? 0)]).filter(([, v]) => v !== 0));
const hist = (h: RecordableHistogram, scale: number) => h.count === 0 ? null : {
  count: h.count, p50: h.percentile(50) / scale, p99: h.percentile(99) / scale, max: h.max / scale, mean: h.mean / scale,
};
async function counter(name: string, label = "outcome"): Promise<Record<string, number>> {
  const metric = client.register.getSingleMetric(name);
  if (!metric) return {};
  const values = (await metric.get()).values;
  return Object.fromEntries(values.map((v) => [String(v.labels[label] ?? ""), v.value]));
}
const consumerIds = new Set(consumers);
const executions = (ids: string[]) => {
  if (!ids.length) return null;
  const holders = ids.map(() => "?").join(",");
  const where = `rule_id IN (${holders}) AND timestamp >= ?`;
  const count = db.prepare(`SELECT COUNT(*) FROM execution_history WHERE ${where}`).pluck().get(...ids, measureStartWall.at) as number;
  const failed = db.prepare(`SELECT failure_reason AS reason, COUNT(*) AS n FROM execution_history WHERE ${where} AND success = 0 GROUP BY failure_reason`).all(...ids, measureStartWall.at) as Array<{ reason: string; n: number }>;
  const at = (q: number) => count === 0 ? null : db.prepare(`SELECT duration_ms FROM execution_history WHERE ${where} ORDER BY duration_ms LIMIT 1 OFFSET ?`).pluck().get(...ids, measureStartWall.at, Math.min(count - 1, Math.floor(q * count))) as number;
  return { count, perSecond: count / measuredSeconds, durationMs: { p50: at(0.5), p99: at(0.99), max: at(1) }, failed };
};
/** The dispatcher's read, timed alone: as it runs (prepared per call) and with a cached statement. */
function sqliteRead() {
  if (!producers.length) return null;
  const sql = `SELECT id, subscriber_automation_id, alias, event_name, event_version, approval_id, approved_digest
      FROM project_event_subscriptions
      WHERE producer_automation_id = ? AND event_name = ? AND event_version = ? AND status = 'approved' ORDER BY id`;
  const n = 5000;
  const producer = producers[producers.length - 1]!;
  let rows = 0;
  let t = process.hrtime.bigint();
  for (let i = 0; i < n; i++) rows = (db.prepare(sql).all(producer, "load.tick", 1) as unknown[]).length;
  const preparedPerCall = Number(process.hrtime.bigint() - t) / n / 1000;
  const cached = db.prepare(sql);
  t = process.hrtime.bigint();
  for (let i = 0; i < n; i++) cached.all(producer, "load.tick", 1);
  const cachedStatement = Number(process.hrtime.bigint() - t) / n / 1000;
  const recheck = "SELECT 1 FROM project_event_subscriptions WHERE id = ? AND approval_id = ? AND status = 'approved'";
  t = process.hrtime.bigint();
  for (let i = 0; i < n; i++) db.prepare(recheck);
  const prepareRecheck = Number(process.hrtime.bigint() - t) / n / 1000;
  return { rows, readPreparedPerCallMicros: preparedPerCall, readCachedMicros: cachedStatement, prepareRecheckMicros: prepareRecheck };
}

/**
 * Whole-run completion, on one interval: every consumer execution this process recorded in
 * execution_history (no timestamp filter) against every delivery start it observed and the
 * dispatcher's `delivered`, all counted from process start to now, after the drain (and the
 * recovery emit). Only meaningful on a fresh database: on a restart the history also holds
 * the earlier process's executions.
 */
const completion = (() => {
  const ids = [...consumerIds, ...(unapproved ? [unapproved] : [])];
  const historyTotal = ids.length
    ? db.prepare(`SELECT COUNT(*) FROM execution_history WHERE rule_id IN (${ids.map(() => "?").join(",")})`).pluck().get(...ids) as number
    : 0;
  return { fresh: config.fresh, quiesced: idle(), historyTotal, startsTotal: rec.starts, delivered: dispatcher.outcomes().delivered };
})();
/**
 * With a real broker: positive evidence that the observer client saw the broker copies,
 * before the outage and again after reconnection. Copies accepted in the 5 s after the
 * broker came back are left out, so the observer's own resubscription has settled.
 */
function brokerCoverage() {
  if (!config.mqtt) return null;
  const down = typeof marks.brokerDownAt === "number" ? marks.brokerDownAt : null;
  const up = typeof marks.brokerUpAt === "number" ? marks.brokerUpAt : null;
  const settleMs = 5000;
  const window = (keep: (t: number) => boolean) => {
    const ids = rec.publishedAt.filter(([, t]) => keep(t)).map(([id]) => id);
    return { published: ids.length, observed: ids.filter((id) => observed.eventIds.has(id)).length };
  };
  return {
    settleSeconds: settleMs / 1000,
    beforeOutage: down === null ? null : window((t) => t < down),
    afterReconnect: up === null ? null : window((t) => t >= up + settleMs),
  };
}
const outcomes = diff(dispatcher.outcomes(), baseline.outcomes);
const result = {
  config: { ...config, mqtt: config.mqtt ? { url: "(set)", container: config.mqtt.container ?? null } : null },
  runtime: { node: process.version, arch: process.arch, platform: process.platform, cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model ?? null, totalMemMiB: Math.round(os.totalmem() / 1048576), loadavg: os.loadavg(), gcExposed: Boolean(gc) },
  setupSeconds,
  startup,
  approvedAtStart,
  measuredSeconds,
  driveSeconds,
  sinceDriveStart: (performance.now() - driveStarted) / 1000,
  quiesced,
  // Offered and admitted.
  // Windowed like fires: the measurement only. The totals include the warm-up.
  fires: rec.fires - baseline.fires,
  firesDropped: diff(rec.firesDropped, baseline.firesDropped),
  driverSkipped: rec.driverSkipped - baseline.driverSkipped,
  firesTotal: rec.fires,
  firesDroppedTotal: rec.firesDropped,
  driverSkippedTotal: rec.driverSkipped,
  emits: diff(rec.emits, baseline.emits),
  emitsTotal: rec.emits,
  dispatchedTotal: rec.dispatched,
  droppedAtDispatchTotal: rec.droppedAtDispatch,
  outcomesTotal: dispatcher.outcomes(),
  outcomes,
  metrics: { declared: await counter("aeolus_declared_events_total"), dispatch: await counter("aeolus_event_dispatch_total"),
    brokerCopyFailures: await counter("aeolus_event_broker_copy_failures_total", "kind") },
  stoppedEarly: stopRequested,
  starts: rec.starts - baseline.starts,
  startsTotal: rec.starts,
  // Latency and load.
  loopDelayMs,
  emitMicros: hist(rec.emitNs, 1000),
  dispatchMicros: hist(rec.dispatchNs, 1000),
  startLatencyMs: hist(rec.startLatencyMs, 1),
  cpuPercentOfOneCore: ((cpu.user + cpu.system) / (measuredSeconds * 1e6)) * 100,
  gate: { ...gate, meanQueued: gate.samples ? gate.sumQueued / gate.samples : 0 },
  memory,
  heapAfterGc,
  series,
  consumerExecutions: executions([...consumerIds]),
  completion,
  producerExecutions: executions(producers),
  dbBytes: fs.statSync(config.dbPath).size + (fs.existsSync(`${config.dbPath}-wal`) ? fs.statSync(`${config.dbPath}-wal`).size : 0),
  sqlite: config.mode === "load" ? sqliteRead() : null,
  limiter: { size: limiter.size, sweepAbove: limiter.sweepAbove, sweeps: limiter.sweepCount, maxSize: limiterSizes.max, beforeQuiet: limiterBeforeQuiet, afterQuiet: limiterAfterQuiet,
    keys: rec.acceptedPerKey.size, maxAcceptedPerKey: Math.max(0, ...rec.acceptedPerKey.values()), synthetic },
  // Scenario evidence.
  marks,
  broker: { real: Boolean(config.mqtt), refused: rec.brokerRefused.size, published: rec.brokerPublished, startsWhileDown: rec.startsWhileBrokerDown,
    replayedRecordedCopies: rec.replayedBrokerCopies, observed: observed.messages,
    refusedObserved: [...rec.brokerRefused].filter((id) => observed.eventIds.has(id)).length,
    coverage: brokerCoverage(),
    duplicatesObserved: [...observed.eventIds.values()].filter((n) => n > 1).length,
    connectedAtEnd: mqttService ? mqttService.isConnected() : null },
  track: config.track ? { duplicateStarts: rec.duplicateStarts, foreignStarts: rec.foreignStarts, ownEvents: rec.ownEvents.size } : null,
  violations: config.track ? violations() : null,
  recovery,
};
/** Deliveries that started after their approval was withdrawn, or on a replaced generation after the new one was registered. */
function violations() {
  const list = (marks.withdrawn ?? []) as Array<{ subscription: string; at: number | null; queued: number | null }>;
  const withdrawn = new Map(list.map((w) => [w.subscription, w.at]));
  const replaced = new Map(((marks.replaced ?? []) as Array<{ consumer: string; before: number | null; at: number | null }>).map((r) => [r.consumer, r]));
  let afterWithdrawal = 0;
  let oldGenerationAfterReplacement = 0;
  let newGenerationStarts = 0;
  for (const [subscription, rule, generation, at] of rec.startLog) {
    const w = withdrawn.get(subscription);
    if (w !== undefined && (w === null || at > w)) afterWithdrawal += 1;
    const r = replaced.get(rule);
    if (r && r.at !== null && at > r.at) {
      if (generation === r.before) oldGenerationAfterReplacement += 1;
      else newGenerationStarts += 1;
    }
  }
  // Every delivery queued for a withdrawn subscription at its commit was dropped at dequeue.
  const supersededWithdrawn = list.reduce((a, w) => a + (supersededBySubscription.get(w.subscription) ?? 0), 0);
  return { afterWithdrawal, oldGenerationAfterReplacement, newGenerationStarts, supersededWithdrawn, withdrawnCommitsSeen: list.filter((w) => w.at !== null).length };
}

fs.writeFileSync(config.out, JSON.stringify(result, null, 1));
observer?.end(true);
await mqttService?.disconnect();
send({ type: "done" });
// Abandon whatever the isolates still hold; the result is written.
process.exit(0);
