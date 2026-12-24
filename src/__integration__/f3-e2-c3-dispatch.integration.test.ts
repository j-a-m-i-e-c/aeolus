// src/__integration__/f3-e2-c3-dispatch.integration.test.ts — F3-E2-C3: trusted host dispatch
// of declared events in real isolates, behind the real routes, with a real H3a journal on
// disk and a simulated actuator that records commands and can hold one open.
//
//   delivery      exactly once by host dispatch, beside one broker copy that reaches only
//                 legacy topic listeners; local dispatch while the broker is down.
//   forgery       envelopes through MQTT ingest, the REST publish route (retained) and an
//                 unrestricted automation's mqtt.publish never wake an `events` rule.
//   admission     consumer disabled, drained, held by a restore, failing registration,
//                 replaced or using another trigger; producer superseded, disabled, stale.
//   dequeue       withdraw, rebind, re-approve and consumer replacement while queued.
//   provenance    verified immediate provenance, unverified MQTT upstream causes, evidence.
//   depth         trusted cycles stop at 16; forged legacy depths do not affect declared emits.
//   limits        atomic rate limits, queue overflow, counters and per-subscription diagnostics.
//   suspension    and a restart: nothing queued is replayed.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
vi.setConfig({ testTimeout: 30_000 });
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { EventEmitter } from "node:events";
import express from "express";
import request from "supertest";
import type { Express } from "express";
import jwt from "jsonwebtoken";
import { createTestApp, cleanup } from "../__test-helpers__/index.js";
import { TEST_JWT_SECRET } from "../__test-helpers__/app-factory.js";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import { createKeyringExclusive, generateKeyring, loadKeyring } from "../secrets/keyring.js";
import { journalDir } from "../access/journal.js";
import { installMachineAccess, MachineAccessService, unjournaledMachineAccessForTests } from "../access/service.js";
import { DEVICE_STATE_CHANGE } from "../core/event-bus.js";
import { newEventMetadata } from "../core/event-metadata.js";
import { MqttService } from "../mqtt/mqtt-service.js";
import { createMqttRoutes } from "../api/routes/mqtt.routes.js";
import { errorHandler } from "../api/middleware/error-handler.js";
import { AUTOMATION_EVENT_SCHEMA, type AutomationEventEnvelopeV1 } from "../automations/automation-event-service.js";
import type { AutomationEngine } from "../automations/automation-engine.js";
import type { AutomationStateStore } from "../automations/automation-state-store.js";
import type { ActionDescriptor, CommandService } from "../automations/command-service.js";
import type { DeviceRegistry } from "../core/device-registry.js";
import type { ActivationService } from "../project-deployments/activation-service.js";
import type { TrustedEventDispatcher } from "../automations/trusted-event-dispatcher.js";
import type { ActionResult } from "../core/types.js";
import { createEventSubscriptionStore } from "../event-subscriptions/subscription-store.js";
import { activeEventContracts, reconcileEventSubscriptions } from "../event-subscriptions/re-evaluation.js";

vi.mock("../db/database.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../db/database.js")>();
  return { ...original, getDatabase: () => testDb };
});
let testDb: DatabaseType;
vi.mock("../logger.js", () => ({
  default: {
    info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn(),
    child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn() }),
  },
}));

let isolatedVmAvailable = true;
try {
  await import("isolated-vm");
} catch {
  isolatedVmAvailable = false;
}
const realIt = isolatedVmAvailable ? it : it.skip;

type File = { path: string; content: string };
/** A token issued now, to the millisecond (a detected restore refuses earlier ones, H3b). */
const admin = () => {
  const now = Date.now();
  return `Bearer ${jwt.sign({ userId: "u-admin", username: "admin", role: "admin", groupId: null, iat: Math.floor(now / 1000), iatMs: now }, TEST_JWT_SECRET, { expiresIn: "15m" })}`;
};
const SCHEMA = { type: "object", properties: { level: { type: "number" }, n: { type: "number" } } };
const contracts = (body: Record<string, unknown>): File => ({ path: "contracts/events.json", content: JSON.stringify({ formatVersion: 1, ...body }) });
const logic = (body: string): File => ({ path: "logic/index.ts", content: `export default async function run() {\n${body}\n}\n` });

/** Emits tank.low, records the result; with `hold`, then waits on a held command; with `holdFirst`, waits before emitting. */
const PRODUCER = [
  logic([
    `  const s = context.state as { level?: number; hold?: boolean; holdFirst?: boolean; times?: number };`,
    `  if (s.holdFirst) await devices.action("pump-a", "on", { marker: "producer-before" });`,
    `  const results = [];`,
    `  for (let i = 0; i < (s.times ?? 1); i++) results.push(events.emit("tank.low", { level: s.level ?? 1 }));`,
    `  state.set("emits", results);`,
    `  if (s.hold) await devices.action("pump-a", "on", { marker: "producer-after" });`,
  ].join("\n")),
  contracts({ publishes: [{ name: "tank.low", version: 1, schema: SCHEMA }] }),
];
/** Records each delivery, then sends one command named after the event. */
const CONSUMER = (subscribes = [{ alias: "tank", event: "tank.low", version: 1 }]) => [
  logic([
    `  const got = (state.get("got") as unknown[] | undefined) ?? [];`,
    `  got.push({ event: context.event ?? null, topic: context.topic, meta: context.meta ?? null });`,
    `  state.set("got", got);`,
    `  await devices.action("pump-a", "on", { marker: "consumer:" + (context.event ? context.event.eventId : "none") });`,
  ].join("\n")),
  contracts({ subscribes }),
];

/** A simulated actuator: records each command; holds those whose marker is listed. */
function simulatedActuator() {
  const received: string[] = [];
  const held = new Map<string, Array<() => void>>();
  const holding = new Set<string>();
  return {
    received,
    hold: (marker: string) => { holding.add(marker); },
    release: (marker: string) => {
      holding.delete(marker);
      for (const resolve of held.get(marker)?.splice(0) ?? []) resolve();
    },
    releaseAll: () => { holding.clear(); for (const list of held.values()) for (const resolve of list.splice(0)) resolve(); },
    handler: async (action: ActionDescriptor): Promise<ActionResult> => {
      const marker = (action.params as { marker?: string }).marker ?? "";
      received.push(marker);
      if (holding.has(marker)) await new Promise<void>((resolve) => { const list = held.get(marker) ?? []; list.push(resolve); held.set(marker, list); });
      return { success: true, lifecycleState: "DISPATCHED" };
    },
  };
}

async function until(check: () => boolean, what: string, ms = 8_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
}
const settle = () => new Promise((r) => setTimeout(r, 80));

interface Site { root: string; dbPath: string; secretsDir: string; keyringFile: string; db: DatabaseType }
let site: Site;
let app: Express;
let bus: EventEmitter;
let engine: AutomationEngine;
let activation: ActivationService;
let stateStore: AutomationStateStore;
let dispatcher: TrustedEventDispatcher;
let actuator: ReturnType<typeof simulatedActuator>;
let publishes: Array<{ topic: string; payload: string }>;
let loopback: Array<{ topic: string; message: string }>;
let service: MachineAccessService;
const engines: AutomationEngine[] = [];
const idle = () => engines.every((e) => e.gateStats.activeCount === 0 && Object.values(e.gateStats.queueDepths).every((d) => d === 0));

function openDb(file: string): DatabaseType {
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  return db;
}
function boot(options: Parameters<typeof createTestApp>[2] = {}): void {
  testDb = site.db;
  bus = new EventEmitter();
  app = createTestApp(site.db, bus, { runLogic: true, ...options });
  engine = app.locals.engine as AutomationEngine;
  engines.push(engine);
  activation = app.locals.activation as ActivationService;
  stateStore = app.locals.stateStore as AutomationStateStore;
  dispatcher = app.locals.trustedEventDispatcher as TrustedEventDispatcher;
  publishes = app.locals.eventPublishes as Array<{ topic: string; payload: string }>;
  (app.locals.registry as DeviceRegistry).loadFromDb();
  actuator ??= simulatedActuator();
  loopback = [];
  const commands = app.locals.commandService as CommandService;
  commands.registerHandler("device_action", actuator.handler);
  // An automation's mqtt.publish goes to "the broker": here, a list the test can loop back.
  commands.registerHandler("publish", (action) => { loopback.push({ topic: action.target, message: String((action.params as { payload?: unknown }).payload ?? "") }); });
}
function start(): MachineAccessService {
  service = new MachineAccessService(site.db, { secretsDir: site.secretsDir, keyringFile: site.keyringFile, keyring: loadKeyring(site.keyringFile) }).start();
  installMachineAccess(service);
  return service;
}
/**
 * A process restart, as after a crash: the old process's executions and queues are abandoned
 * (its held commands never return), then journal, reconciliation and a fresh composition.
 */
function restart(options: Parameters<typeof createTestApp>[2] = {}): void {
  for (const e of engines.splice(0)) e.dispose();
  actuator = simulatedActuator();
  site.db.close();
  site.db = openDb(site.dbPath);
  start();
  reconcileEventSubscriptions(site.db);
  boot(options);
  activation.startup();
}

/** What the broker delivers back to Aeolus: the real ingest boundary on the engine's bus. */
function ingest(topic: string, payload: string): void {
  const mqtt = new MqttService({ brokerUrl: "mqtt://localhost:1883", topics: [], automationEventTopicFilter: "aeolus/events/#" }, bus);
  (mqtt as unknown as { handleMessage: (t: string, p: Buffer) => void }).handleMessage(topic, Buffer.from(payload));
}
const forged = (producer: string, depth = 0) => JSON.stringify({
  schema: AUTOMATION_EVENT_SCHEMA, name: "tank.low", payload: { level: 99 },
  meta: newEventMetadata({ kind: "automation", id: producer }, { ruleId: producer, depth }),
});

const revisionOf = (id: string) => (site.db.prepare("SELECT revision FROM automation_rules WHERE id = ?").get(id) as { revision: number }).revision;
async function create(name: string, files: File[], trigger: Record<string, unknown> = { triggerType: "none" }): Promise<string> {
  const res = await request(app).post("/api/automations").set("Authorization", admin()).send({ name, ruleType: "script", ...trigger, project: { files } });
  expect(res.status, JSON.stringify(res.body)).toBe(200);
  return res.body.id as string;
}
const fire = (id: string, body: Record<string, unknown> = {}) =>
  request(app).post(`/api/automations/${id}/fire`).set("Authorization", admin()).send(body);
const toggle = (id: string, enabled: boolean) =>
  request(app).patch(`/api/automations/${id}/toggle`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send({ enabled });
const saveProject = (id: string, files: File[]) =>
  request(app).put(`/api/automations/${id}/project`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send({ files });
const putRule = (id: string, body: Record<string, unknown>) =>
  request(app).put(`/api/automations/${id}`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`).send(body);

const store = () => createEventSubscriptionStore(site.db);
function approve(consumer: string, producer: string, alias = "tank", event = "tank.low"): { id: string; approvalId: string } {
  const s = store();
  const bound = s.bind({ subscriberAutomationId: consumer, alias, eventName: event, eventVersion: 1, producerAutomationId: producer }, "u-admin");
  const active = activeEventContracts(site.db, producer);
  const digest = active.ok ? active.contracts!.publishes.get(event)!.digest : "";
  const row = s.approve(bound.id, digest, "u-admin");
  return { id: row.id, approvalId: row.approval_id! };
}
const got = (id: string) => (stateStore.get(id, "got") as Array<{ event: Record<string, unknown> | null; topic: string; meta: Record<string, unknown> | null }> | undefined) ?? [];
const emits = (id: string) => (stateStore.get(id, "emits") as Array<Record<string, unknown>> | undefined) ?? [];
const executions = (id: string) => site.db.prepare("SELECT COUNT(*) FROM execution_history WHERE rule_id = ?").pluck().get(id) as number;
const evidence = (id: string) => site.db.prepare(`SELECT trigger_kind, trigger_id, trigger_topic, trigger_provenance, trigger_deployment_generation, trigger_cause_provenance, trigger_subscription_id
  FROM command_records WHERE rule_id = ? ORDER BY requested_at, rowid`).all(id) as Array<Record<string, unknown>>;

/** A producer and an approved `events` consumer. */
async function pair(): Promise<{ producer: string; consumer: string; subscription: { id: string; approvalId: string } }> {
  const producer = await create("Producer", PRODUCER);
  const consumer = await create("Consumer", CONSUMER(), { triggerType: "events" });
  return { producer, consumer, subscription: approve(consumer, producer) };
}

beforeEach(() => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aeolus-f3e2c3-"));
  const dbPath = path.join(root, "data", "aeolus.db");
  const secretsDir = path.join(root, "secrets");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.mkdirSync(secretsDir);
  const keyringFile = path.join(secretsDir, "keyring.json");
  createKeyringExclusive(keyringFile, generateKeyring());
  const db = openDb(dbPath);
  runMigrations(db, migrations, { skipCheckpoint: true });
  db.exec(`INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u-admin', 'admin', 'x', 'admin', 1);
    INSERT INTO devices (id, name, type, capabilities, state, integration, last_seen) VALUES ('pump-a', 'Bore pump', 'pump', '["on/off"]', '{}', 'mqtt', 1);`);
  site = { root, dbPath, secretsDir, keyringFile, db };
  actuator = simulatedActuator();
  start();
});
afterEach(async () => {
  actuator?.releaseAll();
  // Let every execution finish before the database closes.
  await until(idle, "every execution to finish", 20_000);
  await settle();
  installMachineAccess(unjournaledMachineAccessForTests);
  cleanup({ engines: engines.splice(0), databases: [] });
  try { site.db.close(); } catch { /* closed */ }
  fs.rmSync(site.root, { recursive: true, force: true });
});

// ─── Delivery ───────────────────────────────────────────────────────────────

describe("trusted delivery", () => {
  realIt("delivers once by host dispatch; the one broker copy reaches only a legacy topic listener", async () => {
    boot();
    const { producer, consumer, subscription } = await pair();
    const legacy = await create("Legacy listener", [logic(`  const got = (state.get("got") as unknown[] | undefined) ?? []; got.push({ event: context.event ?? null, topic: context.topic, meta: context.meta ?? null }); state.set("got", got);`)],
      { triggerType: "mqtt", triggerTopic: "aeolus/events/+/tank.low" });
    expect((await fire(producer, { level: 7 })).status).toBe(200);
    expect(emits(producer)).toEqual([expect.objectContaining({ published: true, declared: true, dispatched: 1, dropped: 0 })]);
    await until(() => got(consumer).length === 1, "the trusted delivery");
    expect(publishes).toHaveLength(1);
    expect(publishes[0]!.topic).toBe(`aeolus/events/${producer}/tank.low`);
    // The broker hands its copy back to Aeolus.
    ingest(publishes[0]!.topic, publishes[0]!.payload);
    await until(() => got(legacy).length === 1, "the broker copy at the legacy listener");
    await settle();
    expect(got(consumer)).toHaveLength(1);
    expect(got(legacy)).toHaveLength(1);
    expect(got(legacy)[0]!.event).toBeNull();
    const delivered = got(consumer)[0]!;
    expect(delivered.topic).toBe("events/tank");
    expect(delivered.event).toMatchObject({
      alias: "tank", name: "tank.low", version: 1, payload: { level: 7 }, trusted: true, depth: 1,
      producer: { automationId: producer, deploymentGeneration: 1 }, cause: { provenance: "host", path: "fire" },
      eventId: emits(producer)[0]!.eventId,
    });
    expect(delivered.meta).toMatchObject({ source: { kind: "automation", id: producer }, depth: 1 });
    expect(dispatcher.diagnostics(subscription.id)).toMatchObject({ delivered: 1, dropped: {} });
    // The listing reports it.
    const listed = await request(app).get(`/api/automations/${consumer}/event-subscriptions`).set("Authorization", admin());
    expect(listed.body.aliases[0].subscription.delivery).toMatchObject({ delivered: 1, lastDeliveryAt: expect.any(Number) });
  });

  realIt("dispatches locally while the broker is down, and says so truthfully", async () => {
    boot();
    const { producer, consumer } = await pair();
    (app.locals.broker as { down: boolean }).down = true;
    await fire(producer);
    expect(emits(producer)).toEqual([expect.objectContaining({ published: false, reason: "broker", declared: true, dispatched: 1, dropped: 0 })]);
    await until(() => got(consumer).length === 1, "local delivery with the broker down");
    expect(publishes).toEqual([]);
  });
});

// ─── Forgery ────────────────────────────────────────────────────────────────

describe("forged envelopes", () => {
  realIt("through MQTT ingest, the REST publish route and an automation's mqtt.publish never wake an events rule", async () => {
    boot();
    const { producer, consumer } = await pair();
    const legacy = await create("Legacy listener", [logic(`  await devices.action("pump-a", "on", { marker: "legacy" });`)], { triggerType: "mqtt", triggerTopic: "aeolus/events/+/tank.low" });
    const topic = `aeolus/events/${producer}/tank.low`;
    // 1. Any broker client.
    ingest(topic, forged(producer));
    // 2. An admin through POST /api/mqtt/publish, retained: the broker echoes it back.
    const rest = express();
    rest.use(express.json());
    rest.use((req, _res, next) => { (req as unknown as { user: unknown }).user = { userId: "u-admin", username: "admin", role: "admin", groupId: null }; next(); });
    rest.use("/api/mqtt", createMqttRoutes({ publish: (t: string, m: string) => ingest(t, m), isConnected: () => true } as never,
      { userNamespacePrefix: "aeolus/pub/", reservedSystemPrefixes: ["aeolus/acks/"], maxPayloadBytes: 65_536 }, { isPrivate: () => false } as never));
    rest.use(errorHandler);
    const published = await request(rest).post("/api/mqtt/publish").send({ topic, payload: forged(producer), retain: true });
    expect(published.status, JSON.stringify(published.body)).toBe(200);
    // 3. An unrestricted automation's mqtt.publish, echoed by the broker.
    const forger = await create("Forger", [logic(`  mqtt.publish(${JSON.stringify(topic)}, ${JSON.stringify(forged(producer))});`)]);
    expect((await fire(forger)).status).toBe(200);
    await until(() => loopback.length === 1, "the forger's publish");
    ingest(loopback[0]!.topic, loopback[0]!.message);

    await until(() => executions(legacy) === 3, "the legacy listener, once per forged copy");
    await settle();
    expect(got(consumer)).toEqual([]);
    expect(executions(consumer)).toBe(0);
    expect(dispatcher.outcomes()).toMatchObject({ enqueued: 0, delivered: 0 });
    // The legacy listener's commands record the claim as MQTT-claimed, unverified.
    expect(evidence(legacy).map((e) => [e.trigger_provenance, e.trigger_kind, e.trigger_id])).toEqual([
      ["mqtt", "automation", producer], ["mqtt", "automation", producer], ["mqtt", "automation", producer],
    ]);
  });

  realIt("device state and Shared State never wake an events rule", async () => {
    boot();
    const consumer = await create("Consumer", CONSUMER(), { triggerType: "events" });
    expect(engine.getRule(consumer)).toMatchObject({ triggerType: "events", topic: "" });
    bus.emit(DEVICE_STATE_CHANGE, { deviceId: "tank", deviceType: "sensor", topic: "", state: { level: 1 }, timestamp: Date.now(), integration: "mqtt" });
    bus.emit(DEVICE_STATE_CHANGE, { deviceId: "tank", deviceType: "sensor", topic: "events/tank", state: { level: 1 }, timestamp: Date.now(), integration: "mqtt" });
    await settle();
    expect(executions(consumer)).toBe(0);
  });
});

// ─── Admission ──────────────────────────────────────────────────────────────

describe("consumer admission at dispatch", () => {
  realIt("refuses a disabled, drained, restoring or failing consumer, and one with another trigger, counting each reason", async () => {
    boot();
    const { producer, consumer, subscription } = await pair();
    const emitOnce = async () => { await fire(producer); return emits(producer)[0]!; };

    expect((await toggle(consumer, false)).status).toBe(200);
    expect(await emitOnce()).toMatchObject({ published: true, dispatched: 0, dropped: 1 });
    expect((await toggle(consumer, true)).status).toBe(200);

    await activation.drain(consumer, 1_000);
    expect(await emitOnce()).toMatchObject({ dispatched: 0, dropped: 1 });
    activation.resume(consumer);

    const lease = activation.beginRestore(consumer);
    expect(await emitOnce()).toMatchObject({ dispatched: 0, dropped: 1 });
    lease.end();

    // Another trigger: the approval stays (E2-9), delivery is refused.
    expect((await putRule(consumer, { name: "Consumer", triggerType: "none" })).status).toBe(200);
    expect(await emitOnce()).toMatchObject({ dispatched: 0, dropped: 1 });
    expect((await putRule(consumer, { name: "Consumer", triggerType: "events" })).status).toBe(200);

    // A registration failure (contracts that reached storage without a save).
    site.db.transaction(() => {
      site.db.prepare("UPDATE automation_project_files SET content = '{ not json' WHERE automation_id = ? AND path = 'contracts/events.json'").run(consumer);
      activation.commit(consumer, { origin: "source", actor: "direct" });
    })();
    expect(activation.reconcile(consumer)).toMatchObject({ state: "not-running", reason: "registration-failed" });
    expect(await emitOnce()).toMatchObject({ dispatched: 0, dropped: 1 });

    await settle();
    expect(got(consumer)).toEqual([]);
    expect(dispatcher.diagnostics(subscription.id)).toMatchObject({
      delivered: 0, dropped: { not_running: 4, not_events_trigger: 1 }, lastDrop: { reason: "not_running" },
    });
  });

  realIt("refuses a consumer whose running rule no longer declares the alias (a backstop)", async () => {
    boot();
    const { producer, consumer, subscription } = await pair();
    // A deployment that bypassed re-evaluation, registered directly.
    site.db.transaction(() => {
      site.db.prepare("UPDATE automation_project_files SET content = ? WHERE automation_id = ? AND path = 'contracts/events.json'")
        .run(contracts({ subscribes: [{ alias: "other", event: "tank.low", version: 1 }] }).content, consumer);
      activation.commit(consumer, { origin: "source", actor: "direct" });
    })();
    activation.reconcile(consumer);
    await fire(producer);
    expect(emits(producer)[0]).toMatchObject({ dispatched: 0, dropped: 1 });
    expect(dispatcher.diagnostics(subscription.id)!.dropped).toEqual({ not_declared: 1 });
  });
});

describe("producer eligibility and stale contracts", () => {
  realIt("a producer run disabled or superseded before it emits dispatches nothing", async () => {
    boot();
    const { producer, consumer } = await pair();
    actuator.hold("producer-before");
    const running = fire(producer, { holdFirst: true }).then((r) => r);
    await until(() => actuator.received.includes("producer-before"), "the producer to hold");
    expect((await toggle(producer, false)).status).toBe(200);
    actuator.release("producer-before");
    await running;
    expect(emits(producer)).toEqual([expect.objectContaining({ published: false, reason: "disabled" })]);
    expect((await toggle(producer, true)).status).toBe(200);
    // Superseded: a save while the run waits.
    actuator.hold("producer-before");
    const second = fire(producer, { holdFirst: true }).then((r) => r);
    await until(() => actuator.received.filter((m) => m === "producer-before").length === 2, "the producer to hold again");
    expect((await saveProject(producer, [PRODUCER[0]!, contracts({ publishes: [{ name: "tank.low", version: 1, description: "reworded", schema: SCHEMA }] })])).status).toBe(200);
    actuator.release("producer-before");
    await second;
    expect(emits(producer)).toEqual([expect.objectContaining({ published: false, reason: "superseded" })]);
    await settle();
    expect(got(consumer)).toEqual([]);
  });

  realIt("an approval for another digest is dropped as stale and ended by a journaled re-evaluation", async () => {
    boot();
    const { producer, subscription } = await pair();
    // The producer runs a new contract that bypassed re-evaluation.
    site.db.transaction(() => {
      site.db.prepare("UPDATE automation_project_files SET content = ? WHERE automation_id = ? AND path = 'contracts/events.json'")
        .run(contracts({ publishes: [{ name: "tank.low", version: 1, schema: { type: "object" } }] }).content, producer);
      activation.commit(producer, { origin: "source", actor: "direct" });
    })();
    activation.reconcile(producer);
    await fire(producer);
    expect(emits(producer)[0]).toMatchObject({ dispatched: 0, dropped: 1 });
    expect(dispatcher.diagnostics(subscription.id)!.dropped).toEqual({ stale: 1 });
    await until(() => (site.db.prepare("SELECT status FROM project_event_subscriptions WHERE id = ?").pluck().get(subscription.id)) === "stale", "the scheduled re-evaluation");
  });
});

// ─── Dequeue ────────────────────────────────────────────────────────────────

describe("a delivery waiting in the queue", () => {
  /**
   * Two active slots: a blocker holds one, the producer the other while it waits after
   * emitting, so the delivery waits in the consumer's queue until the producer is released.
   */
  async function queuedDelivery() {
    boot({ gateConfig: { maxActive: 2, maxQueuePerRule: 3 } });
    const parts = await pair();
    const blocker = await create("Blocker", [logic(`  await devices.action("pump-a", "on", { marker: "blocker" });`)]);
    actuator.hold("blocker");
    actuator.hold("producer-after");
    const blocking = fire(blocker).then((r) => r);
    await until(() => actuator.received.includes("blocker"), "the blocker to hold");
    const producing = fire(parts.producer, { hold: true }).then((r) => r);
    await until(() => actuator.received.includes("producer-after"), "the producer to emit and hold");
    expect(emits(parts.producer)[0]).toMatchObject({ dispatched: 1, dropped: 0 });
    expect(engine.gateStats.queueDepths[parts.consumer]).toBe(1);
    const releaseAll = async () => {
      actuator.release("producer-after");
      await producing;
      await settle();
      actuator.release("blocker");
      await blocking;
      await settle();
    };
    return { ...parts, blocker, releaseAll };
  }

  realIt("runs when nothing changed", async () => {
    const { consumer, subscription, releaseAll } = await queuedDelivery();
    await releaseAll();
    await until(() => got(consumer).length === 1, "the queued delivery");
    expect(dispatcher.diagnostics(subscription.id)).toMatchObject({ delivered: 1 });
  });

  realIt.each([
    ["withdrawn", (c: string, s: { id: string }) => { store().withdraw(s.id, "u-admin"); void c; }],
    ["rebound to the same producer and re-approved", (c: string, s: { id: string }, p: string) => {
      const st = store();
      st.bind({ subscriberAutomationId: c, alias: "tank", eventName: "tank.low", eventVersion: 1, producerAutomationId: p }, "u-admin");
      const active = activeEventContracts(site.db, p);
      st.approve(s.id, active.ok ? active.contracts!.publishes.get("tank.low")!.digest : "", "u-admin");
    }],
    ["withdrawn, rebound and re-approved", (c: string, s: { id: string }, p: string) => {
      const st = store();
      st.withdraw(s.id, "u-admin");
      st.bind({ subscriberAutomationId: c, alias: "tank", eventName: "tank.low", eventVersion: 1, producerAutomationId: p }, "u-admin");
      const active = activeEventContracts(site.db, p);
      st.approve(s.id, active.ok ? active.contracts!.publishes.get("tank.low")!.digest : "", "u-admin");
    }],
  ] as const)("is dropped at dequeue when the approval was %s meanwhile", async (_what, change) => {
    const { producer, consumer, subscription, releaseAll } = await queuedDelivery();
    change(consumer, subscription, producer);
    await releaseAll();
    expect(got(consumer)).toEqual([]);
    expect(dispatcher.diagnostics(subscription.id)).toMatchObject({ delivered: 0, dropped: { superseded: 1 } });
  });

  realIt("is dropped at dequeue when the consumer was replaced by a save", async () => {
    const { consumer, subscription, releaseAll } = await queuedDelivery();
    // A new version of the consumer, same alias: its approval stays, the rule object changes.
    const saved = await saveProject(consumer, [logic(`  state.set("got", [{ replaced: true }]);`), contracts({ subscribes: [{ alias: "tank", event: "tank.low", version: 1 }] })]);
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    await releaseAll();
    expect(got(consumer)).toEqual([]);
    expect(dispatcher.diagnostics(subscription.id)).toMatchObject({ delivered: 0, dropped: { superseded: 1 } });
  });

  realIt("is dropped at dequeue when machine access is suspended meanwhile", async () => {
    const { consumer, subscription, releaseAll } = await queuedDelivery();
    const suspended = vi.spyOn(service, "suspended").mockReturnValue(true);
    await releaseAll();
    suspended.mockRestore();
    expect(got(consumer)).toEqual([]);
    expect(dispatcher.diagnostics(subscription.id)).toMatchObject({ dropped: { superseded: 1 } });
  });

  realIt("a restart drops it: nothing queued is replayed, and the approval stands", async () => {
    const { producer, consumer, subscription } = await queuedDelivery();
    // Killed with the delivery still queued.
    restart();
    await settle();
    expect(got(consumer)).toEqual([]);
    expect(site.db.prepare("SELECT status FROM project_event_subscriptions WHERE id = ?").pluck().get(subscription.id)).toBe("approved");
    await fire(producer);
    await until(() => got(consumer).length === 1, "a delivery after the restart");
  });
});

// ─── Provenance and evidence ────────────────────────────────────────────────

describe("provenance", () => {
  realIt("a delivery is verified immediately; a producer woken by MQTT device state is an unverified cause", async () => {
    boot();
    const producer = await create("Producer", PRODUCER, { triggerType: "mqtt", triggerTopic: "sensor/tank" });
    const consumer = await create("Consumer", CONSUMER(), { triggerType: "events" });
    const subscription = approve(consumer, producer);
    bus.emit(DEVICE_STATE_CHANGE, {
      deviceId: "tank", deviceType: "sensor", topic: "sensor/tank", state: { level: 3 }, timestamp: Date.now(), integration: "mqtt",
      meta: newEventMetadata({ kind: "mqtt-device", id: "tank" }),
    });
    await until(() => got(consumer).length === 1 && evidence(consumer).length === 1, "the delivery and its command");
    expect(got(consumer)[0]!.event).toMatchObject({ trusted: true, cause: { provenance: "mqtt", path: "device-state" }, producer: { automationId: producer } });
    expect(evidence(consumer)[0]).toEqual({
      trigger_kind: "automation", trigger_id: producer, trigger_topic: "events/tank",
      trigger_provenance: "host", trigger_deployment_generation: 1, trigger_cause_provenance: "mqtt", trigger_subscription_id: subscription.id,
    });
    // A fired producer is a host-attested cause.
    await fire(producer);
    await until(() => evidence(consumer).length === 2, "the second command");
    expect(evidence(consumer)[1]).toMatchObject({ trigger_provenance: "host", trigger_cause_provenance: "host" });
  });
});

// ─── Depth ──────────────────────────────────────────────────────────────────

describe("trusted causal depth", () => {
  realIt("a trusted cycle stops at depth 16", async () => {
    boot();
    // The next delivery can run before its producer stores the result. Keep
    // one receipt per incoming depth instead of racing to append a shared array.
    const chain = (publish: string, alias: string, from: string) => [
      logic([
        `  const depth = context.event?.depth ?? 0;`,
        `  const r = events.emit(${JSON.stringify(publish)}, { n: depth });`,
        `  state.set("emit-" + depth, r);`,
      ].join("\n")),
      contracts({ publishes: [{ name: publish, version: 1, schema: SCHEMA }], subscribes: [{ alias, event: from, version: 1 }] }),
    ];
    const a = await create("A", chain("ping", "pong", "pong"), { triggerType: "events" });
    const b = await create("B", chain("pong", "ping", "ping"), { triggerType: "events" });
    approve(b, a, "ping", "ping");
    approve(a, b, "pong", "pong");
    await fire(a).expect(200);
    await until(() => stateStore.get(a, "emit-16") !== undefined && idle(),
      "the entire cycle to finish", 20_000);

    expect(executions(a)).toBe(9); // Manual fire and eight pong deliveries.
    expect(executions(b)).toBe(8);
    expect(dispatcher.outcomes()).toMatchObject({ enqueued: 16, delivered: 16 });
    expect(publishes).toHaveLength(16);
    const byDepth = new Map(publishes.map(({ payload }) => {
      const { meta } = JSON.parse(payload) as AutomationEventEnvelopeV1;
      return [meta.depth, meta.eventId];
    }));
    for (let depth = 0; depth < 16; depth++) {
      const eventId = byDepth.get(depth + 1);
      expect(eventId).toEqual(expect.any(String));
      expect(stateStore.get(depth % 2 === 0 ? a : b, "emit-" + depth)).toMatchObject({
        published: true, dispatched: 1, dropped: 0, eventId,
      });
    }
    expect(stateStore.get(a, "emit-16")).toMatchObject({ published: false, reason: "depth" });
  });

  realIt.each([[0], [99]])("a producer woken by a forged legacy event with depth %i emits its declared event at trusted depth 1", async (forgedDepth) => {
    boot();
    const producer = await create("Producer", PRODUCER, { triggerType: "mqtt", triggerTopic: "aeolus/events/+/forged" });
    const consumer = await create("Consumer", CONSUMER(), { triggerType: "events" });
    approve(consumer, producer);
    ingest("aeolus/events/someone/forged", JSON.stringify({ schema: AUTOMATION_EVENT_SCHEMA, name: "forged", payload: { level: 2 },
      meta: newEventMetadata({ kind: "automation", id: "someone" }, { depth: forgedDepth }) }));
    // Delivery can run before the producer records the result of events.emit().
    await until(() => got(consumer).length === 1 && emits(producer).length === 1, "the delivery and the producer's emit result");
    expect(emits(producer)[0]).toMatchObject({ published: true, dispatched: 1 });
    expect(got(consumer)[0]!.event).toMatchObject({ depth: 1, cause: { provenance: "mqtt", path: "broker-event" } });
  });
});

// ─── Limits ─────────────────────────────────────────────────────────────────

describe("rate limits and queue overflow", () => {
  realIt("40 emits pass the producer bucket and 5 are refused; overflowing deliveries are counted as queue_full", async () => {
    const clock = { now: 1_000 };
    boot({ eventRateLimits: { now: () => clock.now } });
    const { producer, consumer, subscription } = await pair();
    await fire(producer, { times: 45 });
    const results = emits(producer);
    const accepted = results.filter((r) => r.declared && r.reason !== "rate-limited");
    const limited = results.filter((r) => r.reason === "rate-limited");
    expect(accepted).toHaveLength(40);
    expect(limited).toHaveLength(5);
    for (const r of limited) expect(r).toMatchObject({ published: false, dispatched: 0, dropped: 0 });
    expect(publishes).toHaveLength(40);
    // Each accepted emit is one dispatch decision. Ten slots and a queue of three per rule
    // cannot take 40 occurrences at once: the rest are dropped as queue_full, and every
    // scheduled delivery runs exactly once.
    const dispatched = accepted.reduce((n, r) => n + (r.dispatched as number), 0);
    const dropped = accepted.reduce((n, r) => n + (r.dropped as number), 0);
    expect(dispatched + dropped).toBe(40);
    expect(dropped).toBeGreaterThan(0);
    // Counted by executions: concurrent runs overwrite each other's "got" list in state.
    await until(() => executions(consumer) === dispatched, "the admitted and queued deliveries");
    await settle();
    expect(executions(consumer)).toBe(dispatched);
    expect(dispatcher.diagnostics(subscription.id)).toMatchObject({ delivered: dispatched, dropped: { queue_full: dropped } });
    expect(dispatcher.outcomes()).toMatchObject({ enqueued: dispatched, delivered: dispatched, queue_full: dropped });
    // A second later the bucket holds 20 again.
    clock.now += 1_000;
    await fire(producer, { times: 21 });
    expect(emits(producer).filter((r) => r.reason === "rate-limited")).toHaveLength(1);
  });
});

// ─── Suspension ─────────────────────────────────────────────────────────────

describe("machine access suspended", () => {
  realIt("dispatches nothing while the journal cannot be trusted; the broker copy still goes", async () => {
    boot();
    const { producer, consumer, subscription } = await pair();
    const segment = fs.readdirSync(journalDir(site.secretsDir)).find((n) => n.endsWith(".jsonl"))!;
    fs.appendFileSync(path.join(journalDir(site.secretsDir), segment), "garbage\n");
    restart();
    expect(service.status().reason).toBe("journal-untrusted");
    await fire(producer);
    expect(emits(producer)[0]).toMatchObject({ published: true, dispatched: 0, dropped: 1 });
    await settle();
    expect(got(consumer)).toEqual([]);
    expect(dispatcher.diagnostics(subscription.id)!.dropped).toEqual({ suspended: 1 });
  });
});
