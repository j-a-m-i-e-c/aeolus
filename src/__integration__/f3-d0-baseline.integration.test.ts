// src/__integration__/f3-d0-baseline.integration.test.ts — F3-D0 design proof
// (docs/architecture/application-events.md). These tests change no product code: they pin
// what Automation Events are today, in a real isolated-vm sandbox, with the real event
// service, the real MQTT ingest boundary, the real engine and the real command service.
//
//   1. Emission is host-attributed: Logic cannot choose the producer id in the topic or
//      the envelope's source.
//   2. Delivery to other automations goes only through the broker (emit → MQTT → ingest
//      → engine), so with the broker down nothing is delivered and emit says so.
//   3. Proof of spoof: an envelope forged by any broker client is indistinguishable from
//      a real one to the consumer. Its claimed source reaches durable command evidence,
//      the topic's producer segment is not checked against it, and a forged depth resets
//      the causal-depth guard.
//   4. D0 found the 64 KiB envelope limit counting UTF-16 code units, and ingest parsing
//      any size. F3-E1 closed both; the test now pins the byte-accurate limits.
//   5. Who can put a message on aeolus/events/ today: an admin through the REST publish
//      API (retained, too), an unrestricted automation through mqtt.publish, and any
//      broker client in every security mode, since none writes an ACL.
//
// F3 must keep (1) and the legacy behaviour of (2), and must not rely on anything (3) and
// (5) show to be forgeable.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { EventEmitter } from "node:events";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import { AutomationEngine } from "../automations/automation-engine.js";
import { AutomationEventService, AUTOMATION_EVENT_SCHEMA, type AutomationEventEnvelopeV1 } from "../automations/automation-event-service.js";
import { CommandService, type ActionDescriptor, type CommandServiceDeps } from "../automations/command-service.js";
import { CommandHistoryStore } from "../automations/command-history-store.js";
import { currentExecutionContext, runInExecutionContext } from "../automations/execution-context.js";
import type { AuthorizationScope } from "../automations/automation-scope-resolver.js";
import { MqttService } from "../mqtt/mqtt-service.js";
import { evaluatePublish } from "../mqtt/publish-policy.js";
import { MosquittoConfigWriter } from "../mqtt/mosquitto-config-writer.js";
import { DEVICE_STATE_CHANGE } from "../core/event-bus.js";
import { newEventMetadata } from "../core/event-metadata.js";
import type { Device, NormalizedEvent, Rule } from "../core/types.js";

vi.mock("../logger.js", () => ({
  default: {
    info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn(),
    child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn() }),
  },
}));
const { Sandbox } = await import("../automations/sandbox.js");

let isolatedVmAvailable = true;
try {
  await import("isolated-vm");
} catch {
  isolatedVmAvailable = false;
}
const realIt = isolatedVmAvailable ? it : it.skip;

const silent = { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() };
const UNRESTRICTED: AuthorizationScope = { kind: "unrestricted" };
const pump: Device = { id: "pump-a", name: "Pump", type: "pump", capabilities: ["on/off"], state: {}, integration: "test", lastSeen: 1 } as Device;

/** The producer: emits tank.low, and tries to name another automation as the source. */
const PRODUCER = `
  automation({ actions: [async function run() {
    events.emit("tank.low", { levelPercent: context.state.level, sourceRuleId: "someone-else" });
    events.emit("../consumer-b/tank.low", {});
  }] });
`;
/** The consumer: acts on the pump, recording what it was told about the event, then emits. */
const CONSUMER = `
  automation({ actions: [async function run() {
    const m = context.meta || {};
    await devices.action("pump-a", "on", { claimedSource: m.source && m.source.id, depth: m.depth, topic: context.topic });
    events.emit("pump.started", {});
  }] });
`;

describe("F3-D0 baseline: Automation Events today", () => {
  let db: DatabaseType;
  let bus: EventEmitter;
  let engine: AutomationEngine;
  let sandbox: InstanceType<typeof Sandbox>;
  let published: Array<{ topic: string; payload: string }>;
  let brokerUp: boolean;
  let actions: Array<Record<string, unknown>>;
  let history: CommandHistoryStore;
  let ingest: MqttService;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    runMigrations(db, migrations, { skipCheckpoint: true });
    bus = new EventEmitter();
    published = [];
    actions = [];
    brokerUp = true;
    const mqtt = {
      isConnected: () => brokerUp,
      publish: (topic: string, payload: string) => {
        if (!brokerUp) throw new Error("MQTT client not connected");
        published.push({ topic, payload });
      },
    };
    history = new CommandHistoryStore(db);
    const scopeResolver = { resolve: () => UNRESTRICTED };
    const commands = new CommandService({
      mqttService: mqtt, connectorManager: { getAcknowledgementCapability: () => undefined }, logger: silent,
      scopeResolver, commandHistoryStore: history, executionContext: { current: () => currentExecutionContext() },
    } as unknown as CommandServiceDeps);
    commands.registerHandler("device_action", async (action: ActionDescriptor) => {
      actions.push(action.params as Record<string, unknown>);
      return { success: true, lifecycleState: "DISPATCHED" as const };
    });
    const events = new AutomationEventService({ mqttService: mqtt as never, logger: silent as never });
    sandbox = new Sandbox({
      commandService: commands,
      deviceRegistry: { getAll: () => [pump], getById: (id: string) => (id === pump.id ? pump : undefined) } as never,
      automationEventService: events,
      scopeResolver: scopeResolver as never,
    });
    engine = new AutomationEngine(bus, { sandbox, commandService: commands, scopeResolver: scopeResolver as never });
    // The real ingest boundary for the reserved namespace, as src/index.ts configures it.
    ingest = new MqttService(
      { brokerUrl: "mqtt://localhost:1883", topics: [], automationEventTopicFilter: "aeolus/events/#" },
      bus,
      { deviceRegistry: { getById: vi.fn(), resolveMqttDeviceId: vi.fn() } as never },
    );
    engine.register({ id: "producer-a", name: "Producer", topic: "sensor/tank", triggerType: "mqtt", compiled_js: PRODUCER, action: () => undefined } as Rule);
    engine.register({ id: "consumer-b", name: "Consumer", topic: "aeolus/events/+/tank.low", triggerType: "mqtt", compiled_js: CONSUMER, action: () => undefined } as Rule);
  });
  afterEach(() => {
    engine.dispose();
    db.close();
  });

  /** What the broker would hand back to Aeolus' own subscription. */
  const deliver = (topic: string, raw: string) =>
    (ingest as unknown as { handleMessage: (t: string, p: Buffer) => void }).handleMessage(topic, Buffer.from(raw));
  const sensor = (level: number): NormalizedEvent => ({ deviceId: "tank", deviceType: "sensor", topic: "sensor/tank", state: { level }, timestamp: Date.now() });
  async function until(check: () => boolean, what: string): Promise<void> {
    const deadline = Date.now() + 5_000;
    while (!check()) {
      if (Date.now() > deadline) throw new Error(`Timed out waiting for ${what}`);
      await new Promise((r) => setTimeout(r, 5));
    }
  }
  const settle = () => new Promise((r) => setTimeout(r, 50));
  const triggers = () => db.prepare("SELECT trigger_kind AS kind, trigger_id AS id, trigger_topic AS topic FROM command_records ORDER BY requested_at, rowid").all();

  realIt("refuses an event without execution context even when the sandbox has a producer id", async () => {
    const result = await sandbox.execute(`
      const refusal = events.emit("tank.low");
      if (refusal.published !== false || refusal.reason !== "no-context") {
        throw new Error("Expected an explicit refusal for missing execution context");
      }
    `, { topic: "sensor/tank", deviceId: "tank", state: {}, timestamp: 1 }, "producer-a");

    expect(result).toEqual({ success: true });
    expect(published).toEqual([]);
  });

  realIt("attributes emission on the host: Logic cannot choose the producer in the topic or the envelope", async () => {
    bus.emit(DEVICE_STATE_CHANGE, sensor(18));
    await until(() => published.length >= 1, "the producer's event");
    await settle();
    // The traversal attempt was refused; only one event went out.
    expect(published.map((p) => p.topic)).toEqual(["aeolus/events/producer-a/tank.low"]);
    const envelope = JSON.parse(published[0]!.payload) as AutomationEventEnvelopeV1;
    expect(envelope).toMatchObject({ schema: AUTOMATION_EVENT_SCHEMA, name: "tank.low", meta: { source: { kind: "automation", id: "producer-a" }, ruleId: "producer-a", depth: 1 } });
    // A claim in the payload is only data.
    expect(envelope.payload).toEqual({ levelPercent: 18, sourceRuleId: "someone-else" });
  });

  realIt("delivers to other automations only through the broker, and with the broker down delivers nothing", async () => {
    bus.emit(DEVICE_STATE_CHANGE, sensor(18));
    await until(() => published.length >= 1, "the producer's event");
    await settle();
    // Nothing reached the consumer: in-process emission does not dispatch.
    expect(actions).toEqual([]);
    // The broker's copy, returned to Aeolus' own subscription, is what triggers it.
    deliver(published[0]!.topic, published[0]!.payload);
    await until(() => actions.length === 1, "the consumer");
    expect(actions[0]).toMatchObject({ claimedSource: "producer-a", depth: 1, topic: "aeolus/events/producer-a/tank.low" });

    // Broker down: emit refuses (published: false) and there is no local delivery.
    brokerUp = false;
    published.length = 0;
    actions.length = 0;
    bus.emit(DEVICE_STATE_CHANGE, sensor(9));
    await settle();
    expect(published).toEqual([]);
    expect(actions).toEqual([]);
  });

  realIt("proof of spoof: a forged envelope is indistinguishable, its claimed source reaches command evidence, and nothing cross-checks it", async () => {
    // A real event first, for comparison.
    bus.emit(DEVICE_STATE_CHANGE, sensor(18));
    await until(() => published.length >= 1, "the producer's event");
    deliver(published[0]!.topic, published[0]!.payload);
    await until(() => actions.length === 1, "the consumer on the real event");

    // Any broker client can write this: no credential, signature or host attestation.
    const forged = (claimed: string, depth: number): string => JSON.stringify({
      schema: AUTOMATION_EVENT_SCHEMA, name: "tank.low", payload: { levelPercent: 1 },
      meta: { ...newEventMetadata({ kind: "automation", id: claimed }, { ruleId: claimed, depth }) },
    });
    deliver("aeolus/events/producer-a/tank.low", forged("producer-a", 1));
    await until(() => actions.length === 2, "the consumer on the forged event");
    // Same shape as the real one: the consumer cannot tell them apart.
    expect(actions[1]).toEqual(actions[0]);
    expect(actions[1]).toMatchObject({ claimedSource: "producer-a", depth: 1 });
    // The claim is now durable command evidence for the consumer's command.
    const evidence = triggers();
    expect(evidence[1]).toEqual(evidence[0]);
    expect(evidence[1]).toMatchObject({ kind: "automation", id: "producer-a", topic: "aeolus/events/producer-a/tank.low" });

    // The topic's producer segment and the envelope's claimed source are not cross-checked.
    deliver("aeolus/events/producer-a/tank.low", forged("an-automation-that-does-not-exist", 1));
    await until(() => actions.length === 3, "the consumer on a mismatched envelope");
    expect(actions[2]).toMatchObject({ claimedSource: "an-automation-that-does-not-exist", topic: "aeolus/events/producer-a/tank.low" });

    // A forged depth resets the causal-depth guard: the consumer's own event takes depth + 1 from it.
    const reemissions = () => published.filter((p) => p.topic.endsWith("/pump.started")).map((p) => (JSON.parse(p.payload) as AutomationEventEnvelopeV1).meta.depth);
    // Each of the three runs so far re-emitted once, at the depth it was given + 1.
    await until(() => reemissions().length === 3, "the three runs' re-emissions");
    expect(reemissions()).toEqual([2, 2, 2]);
    deliver("aeolus/events/producer-a/tank.low", forged("producer-a", 0));
    await until(() => reemissions().length === 4, "the re-emission after a forged depth of 0");
    expect(reemissions()[3]).toBe(1);
  });

  it("closed in F3-E1: the 64 KiB envelope limit counts UTF-8 bytes, and ingest is bounded before parsing", () => {
    const sent: string[] = [];
    const service = new AutomationEventService({ mqttService: { publish: (_t: string, p: string) => sent.push(p) } as never, logger: silent as never });
    const emit = (payload: unknown) => runInExecutionContext({ executionId: "x", automationId: "producer-a" }, () => service.emit("tank.low", payload));

    // ASCII over the limit is refused, as before.
    expect(emit({ note: "a".repeat(70_000) })).toMatchObject({ published: false, error: "Automation event too large" });
    // D0 found three-byte characters under the code-unit limit going out at nearly three
    // times 64 KiB. The limit now counts bytes, so they are refused too.
    expect(emit({ note: "€".repeat(60_000) })).toMatchObject({ published: false, reason: "too-large" });
    expect(sent).toEqual([]);

    // D0 found the ingest side parsing whatever arrived. It now drops a message over the
    // limit before decoding the Buffer.
    const large = JSON.stringify({ schema: AUTOMATION_EVENT_SCHEMA, name: "tank.low", payload: { note: "x".repeat(512 * 1024) }, meta: newEventMetadata({ kind: "automation", id: "producer-a" }) });
    const seen: unknown[] = [];
    bus.on("automation:event", (event: unknown) => seen.push(event));
    deliver("aeolus/events/producer-a/tank.low", large);
    expect(seen).toHaveLength(0);
    expect(ingest.droppedOversizeEvents).toBe(1);
  });

  it("who can publish into aeolus/events/ today", async () => {
    // The REST publish API, as src/index.ts configures it: only aeolus/acks/ is reserved.
    const policy = { userNamespacePrefix: "aeolus/pub/", reservedSystemPrefixes: ["aeolus/acks/"], maxPayloadBytes: 64 * 1024 };
    const forgedTopic = "aeolus/events/producer-a/tank.low";
    expect(evaluatePublish({ role: "admin", topic: forgedTopic, retain: false, payloadBytes: 200 }, policy)).toEqual({ allow: true });
    // Retained, so the broker hands the forged event to Aeolus again at every reconnect.
    expect(evaluatePublish({ role: "admin", topic: forgedTopic, retain: true, payloadBytes: 200 }, policy)).toEqual({ allow: true });
    expect(evaluatePublish({ role: "user", topic: forgedTopic, retain: false, payloadBytes: 200 }, policy)).toMatchObject({ allow: false, status: 403 });
    expect(evaluatePublish({ role: "admin", topic: "aeolus/acks/pump-a", retain: false, payloadBytes: 200 }, policy)).toMatchObject({ allow: false, status: 403 });

    // mqtt.publish from Logic: an unrestricted automation reaches the namespace; a scoped one cannot.
    const raw: string[] = [];
    const service = (scope: AuthorizationScope) => {
      const svc = new CommandService({
        mqttService: { isConnected: () => true, publish: (topic: string) => raw.push(topic) },
        connectorManager: { getAcknowledgementCapability: () => undefined }, logger: silent,
        scopeResolver: { resolve: () => scope },
      } as unknown as CommandServiceDeps);
      svc.registerHandler("publish", (action, _ruleId, deps) => { deps.mqttService.publish(action.target, String(action.params.payload)); });
      return svc;
    };
    await service(UNRESTRICTED).execute({ type: "publish", target: forgedTopic, params: { payload: "{}" } }, "admin-authored");
    const scoped = await service({ kind: "scoped", tabId: "t1", deviceIds: new Set(), collections: new Set() })
      .execute({ type: "publish", target: forgedTopic, params: { payload: "{}" } }, "tab-authored");
    expect(raw).toEqual([forgedTopic]);
    expect(scoped).toMatchObject({ success: false, failureKind: "unauthorized" });

    // The broker: no security mode writes an ACL, so every client that may connect may publish anywhere.
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aeolus-f3-d0-"));
    try {
      const configPath = path.join(dir, "mosquitto.conf");
      const writer = new MosquittoConfigWriter({ configPath });
      writer.writeOpenConfig();
      const open = fs.readFileSync(configPath, "utf8");
      writer.writeAuthenticatedConfig("/mosquitto/config/passwd");
      const authenticated = fs.readFileSync(configPath, "utf8");
      expect(open).toContain("allow_anonymous true");
      expect(authenticated).toContain("allow_anonymous false");
      for (const config of [open, authenticated]) expect(config).not.toMatch(/acl_file|^topic |^pattern /m);
    } finally {
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
