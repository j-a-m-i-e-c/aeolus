// src/automations/trusted-event-dispatcher.test.ts — the trusted dispatcher (F3-E2-C3) on a
// migrated database with a fake engine: every admission check and its drop reason, the
// dequeue recheck, diagnostics and counters; and, from the source, that nothing but the
// event service and the composition roots can reach it.
import { describe, expect, it, vi, beforeEach, afterEach } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import { parseEventContracts, type EventContracts } from "./event-contracts.js";
import { createEventSubscriptionStore } from "../event-subscriptions/subscription-store.js";
import { TrustedEventDispatcher, type DispatchInput, type TrustedEventDispatcherDeps } from "./trusted-event-dispatcher.js";
import type { Rule } from "../core/types.js";
import { EventEmitter } from "node:events";
import { AutomationEngine } from "./automation-engine.js";

vi.mock("../logger.js", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const PRODUCER: EventContracts = parseEventContracts(JSON.stringify({ formatVersion: 1, publishes: [{ name: "tank.low", version: 1, schema: { type: "object" } }] }));
const OTHER: EventContracts = parseEventContracts(JSON.stringify({ formatVersion: 1, publishes: [{ name: "tank.low", version: 1, schema: { type: "array" } }] }));
const CONSUMER: EventContracts = parseEventContracts(JSON.stringify({ formatVersion: 1, subscribes: [{ alias: "tank", event: "tank.low", version: 1 }] }));
const event = PRODUCER.publishes.get("tank.low")!;

let db: DatabaseType;
let subscriptionId: string;
let rule: Rule;
let submitted: Array<{ hooks: { isCurrent: () => boolean; onStart: () => void; onSuperseded: () => void } }>;
let admit: "admitted" | "queued" | "dropped";
let state: string | null;
let suspended: boolean | (() => boolean);
const counted: string[] = [];

function dispatcher(overrides: Partial<TrustedEventDispatcherDeps> = {}) {
  const d = new TrustedEventDispatcher({
    db,
    engine: {
      getRule: (id) => (id === "cons" ? rule : undefined),
      submitTrustedDelivery: (_rule, _delivery, _trusted, hooks) => {
        submitted.push({ hooks });
        return admit === "dropped" ? { status: "dropped", reason: "queue_full" } : { status: admit } as never;
      },
    },
    consumerState: () => state,
    suspended: () => (typeof suspended === "function" ? suspended() : suspended),
    count: (outcome) => counted.push(outcome),
    ...overrides,
  });
  d.enable();
  return d;
}
const input = (overrides: Partial<DispatchInput> = {}): DispatchInput => ({
  producerAutomationId: "prod", producerGeneration: 3, event, payload: { level: 1 }, eventId: "e1", emittedAt: 10,
  traceId: "e1", depth: 1, cause: { provenance: "host", path: "fire" }, ...overrides,
});

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db, migrations, { skipCheckpoint: true });
  for (const id of ["prod", "cons"]) db.prepare("INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, created_at) VALUES (?, ?, '', 'script', 1, 1)").run(id, id);
  const store = createEventSubscriptionStore(db);
  const bound = store.bind({ subscriberAutomationId: "cons", alias: "tank", eventName: "tank.low", eventVersion: 1, producerAutomationId: "prod" }, "u");
  subscriptionId = store.approve(bound.id, event.digest, "u").id;
  rule = { id: "cons", topic: "", triggerType: "events", eventContracts: CONSUMER, action: () => undefined } as Rule;
  submitted = [];
  admit = "admitted";
  state = "running";
  suspended = false;
  counted.length = 0;
});
afterEach(() => db.close());

describe("TrustedEventDispatcher", () => {
  it("enqueues one delivery per approved subscription, counts it, and records delivery when it starts", () => {
    const d = dispatcher();
    expect(d.dispatch(input())).toEqual({ dispatched: 1, dropped: 0 });
    expect(submitted).toHaveLength(1);
    expect(submitted[0]!.hooks.isCurrent()).toBe(true);
    submitted[0]!.hooks.onStart();
    expect(d.diagnostics(subscriptionId)).toMatchObject({ delivered: 1, dropped: {}, lastDeliveryAt: expect.any(Number) });
    expect(counted).toEqual(["enqueued", "delivered"]);
    expect(d.outcomes()).toMatchObject({ enqueued: 1, delivered: 1 });
  });

  it("drops queued deliveries exactly once on shutdown and classifies late arrivals as not running", async () => {
    const engine = new AutomationEngine(new EventEmitter(), { gateConfig: { maxActive: 1 } });
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    const action = vi.fn();
    engine.register({ id: "busy", topic: "test", action: () => held });
    engine.register({ ...rule, action });
    const active = engine.fire("busy", { topic: "test", deviceId: "test", state: {}, timestamp: 1 });
    const d = dispatcher({ engine });
    try {
      expect(d.dispatch(input())).toEqual({ dispatched: 1, dropped: 0 });
      expect(engine.gateStats.queueDepths).toEqual({ cons: 1 });
      engine.dispose();
      engine.dispose();
      expect(d.dispatch(input({ eventId: "e2" }))).toEqual({ dispatched: 0, dropped: 1 });
      expect(counted).toEqual(["enqueued", "superseded", "not_running"]);
    } finally {
      release();
    }
    await active;
    await engine.waitForIdle("busy", 100);
    expect(action).not.toHaveBeenCalled();
  });

  it("dispatches nothing for an event with no approved subscription", () => {
    expect(dispatcher().dispatch(input({ producerAutomationId: "cons" }))).toEqual({ dispatched: 0, dropped: 0 });
    expect(counted).toEqual([]);
  });

  it.each([
    ["not enabled yet", "not_ready", () => ({ enable: false })],
    ["machine access suspended", "suspended", () => { suspended = true; return {}; }],
    ["suspension unknown (fails closed)", "suspended", () => { suspended = () => { throw new Error("no service"); }; return {}; }],
    ["consumer not running", "not_running", () => { state = "stopped"; return {}; }],
    ["consumer held by a restore", "not_running", () => { state = "restoring"; return {}; }],
    ["consumer not registered", "not_running", () => { rule = undefined as never; return {}; }],
    ["consumer on another trigger", "not_events_trigger", () => { rule = { ...rule, triggerType: "mqtt" }; return {}; }],
    ["alias not declared by the running rule", "not_declared", () => { rule = { ...rule, eventContracts: parseEventContracts(JSON.stringify({ formatVersion: 1, subscribes: [{ alias: "tank", event: "tank.low", version: 2 }] })) }; return {}; }],
    ["consumer queue full", "queue_full", () => { admit = "dropped"; return {}; }],
  ] as const)("drops when %s, counting the reason", (_what, reason, setup) => {
    const options = setup() as { enable?: boolean };
    const d = new TrustedEventDispatcher({
      db,
      engine: {
        getRule: (id) => (id === "cons" ? rule : undefined),
        submitTrustedDelivery: (_r, _d, _t, hooks) => { submitted.push({ hooks }); return admit === "dropped" ? { status: "dropped", reason: "queue_full" } : { status: "admitted" } as never; },
      },
      consumerState: () => state,
      suspended: () => (typeof suspended === "function" ? suspended() : suspended),
      count: (outcome) => counted.push(outcome),
    });
    if (options.enable !== false) d.enable();
    expect(d.dispatch(input())).toEqual({ dispatched: 0, dropped: 1 });
    expect(d.diagnostics(subscriptionId)).toMatchObject({ delivered: 0, dropped: { [reason]: 1 }, lastDrop: { reason } });
    expect(counted).toEqual([reason]);
  });

  it("drops a digest it was not approved for as stale, and schedules one re-evaluation", async () => {
    const reevaluate = vi.fn();
    const d = dispatcher({ reevaluate });
    const stale = OTHER.publishes.get("tank.low")!;
    expect(d.dispatch(input({ event: stale }))).toEqual({ dispatched: 0, dropped: 1 });
    expect(d.dispatch(input({ event: stale, eventId: "e2" }))).toEqual({ dispatched: 0, dropped: 1 });
    expect(submitted).toEqual([]);
    await new Promise((r) => setImmediate(r));
    expect(reevaluate).toHaveBeenCalledTimes(1);
    expect(d.diagnostics(subscriptionId)!.dropped).toEqual({ stale: 2 });
  });

  it("a failing re-evaluation is logged, not thrown", async () => {
    const d = dispatcher({ reevaluate: () => { throw new Error("journal unavailable"); } });
    d.dispatch(input({ event: OTHER.publishes.get("tank.low")! }));
    await new Promise((r) => setImmediate(r));
    expect(d.diagnostics(subscriptionId)!.dropped).toEqual({ stale: 1 });
  });

  it("rechecks at dequeue: the same approval, and no suspension", () => {
    const d = dispatcher();
    d.dispatch(input());
    const { hooks } = submitted[0]!;
    expect(hooks.isCurrent()).toBe(true);
    suspended = true;
    expect(hooks.isCurrent()).toBe(false);
    suspended = false;
    // A re-approval gives a new approval id: the queued delivery no longer counts.
    const store = createEventSubscriptionStore(db);
    store.withdraw(subscriptionId, "u");
    expect(hooks.isCurrent()).toBe(false);
    store.bind({ subscriberAutomationId: "cons", alias: "tank", eventName: "tank.low", eventVersion: 1, producerAutomationId: "prod" }, "u");
    store.approve(subscriptionId, event.digest, "u");
    expect(hooks.isCurrent()).toBe(false);
    hooks.onSuperseded();
    expect(d.diagnostics(subscriptionId)).toMatchObject({ dropped: { superseded: 1 } });
    expect(d.diagnostics("never-seen")).toBeNull();
  });
});

describe("broker isolation, from the source", () => {
  const SRC = path.resolve(import.meta.dirname, "..");
  function files(dir: string): string[] {
    return readdirSync(dir).flatMap((name) => {
      const full = path.join(dir, name);
      if (statSync(full).isDirectory()) return name === "__integration__" ? [] : files(full);
      return /\.ts$/.test(name) && !/\.test\.ts$/.test(name) ? [full] : [];
    });
  }
  const sources = files(SRC).map((file) => ({ file: path.relative(SRC, file), text: readFileSync(file, "utf8") }));

  it("only the event service, the routes (types) and the composition roots use the dispatcher", () => {
    const users = sources.filter((s) => s.text.includes("trusted-event-dispatcher.js")).map((s) => s.file).sort();
    // The load-test worker (F3-E2-C4) composes the test app and times the dispatcher it built.
    expect(users).toEqual([
      "__test-helpers__/app-factory.ts", "__test-helpers__/event-load-worker.ts", "api/routes/event-subscription.routes.ts", "automations/automation-event-service.ts", "bootstrap/automation-runtime.ts",
    ]);
    // The routes, the event service and the load-test worker import types only.
    for (const file of ["__test-helpers__/event-load-worker.ts", "api/routes/event-subscription.routes.ts", "automations/automation-event-service.ts"]) {
      const text = sources.find((s) => s.file === file)!.text;
      expect(text).toMatch(/import type \{[^}]*\} from "[./]+(automations\/)?trusted-event-dispatcher\.js"/);
    }
  });

  it("only the dispatcher and the composition roots call the engine's trusted entry point", () => {
    const callers = sources.filter((s) => /submitTrustedDelivery\(/.test(s.text)).map((s) => s.file).sort();
    expect(callers).toEqual(["__test-helpers__/app-factory.ts", "automations/automation-engine.ts", "automations/trusted-event-dispatcher.ts", "bootstrap/automation-runtime.ts"]);
    const engine = sources.find((s) => s.file === "automations/automation-engine.ts")!.text;
    // The engine defines it, and no topic path calls it.
    expect(engine.match(/submitTrustedDelivery\(/g)).toHaveLength(1);
  });

  it("nothing on the MQTT or REST paths imports the event service's dispatcher", () => {
    for (const file of ["mqtt/mqtt-service.ts", "api/routes/mqtt.routes.ts", "automations/command-service.ts"]) {
      const text = sources.find((s) => s.file === file)!.text;
      expect(text, file).not.toMatch(/TrustedEventDispatcher|trusted-event-dispatcher|submitTrustedDelivery|AutomationEventService/);
    }
  });
});
