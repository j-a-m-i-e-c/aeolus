// src/automations/automation-engine.events-trigger.test.ts — the engine side of F3-E2-C3:
// an `events` rule is woken only by a trusted delivery (never by device state, a broker
// event or Shared State, whatever its topic), a fire never carries `context.event`, and
// every execution records how its trigger arrived.
import { describe, expect, it, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import { AutomationEngine } from "./automation-engine.js";
import { currentExecutionContext, type TriggerOrigin } from "./execution-context.js";
import { AUTOMATION_EVENT, DEVICE_STATE_CHANGE, SHARED_STATE_CHANGE } from "../core/event-bus.js";
import { newEventMetadata } from "../core/event-metadata.js";
import { AUTOMATION_EVENT_SCHEMA } from "./automation-event-service.js";
import type { EventContext, NormalizedEvent, Rule } from "../core/types.js";
import logger from "../logger.js";

const engines: AutomationEngine[] = [];
afterEach(() => { for (const e of engines.splice(0)) e.dispose(); });
const tick = () => new Promise((r) => setTimeout(r, 10));

function setup() {
  const bus = new EventEmitter();
  const engine = new AutomationEngine(bus);
  engines.push(engine);
  const seen: Array<{ rule: string; context: EventContext; origin?: TriggerOrigin; trusted: boolean }> = [];
  const rule = (id: string, extra: Partial<Rule>): Rule => ({
    id, topic: "#", action: (context) => {
      const ctx = currentExecutionContext();
      seen.push({ rule: id, context, ...(ctx?.triggerOrigin ? { origin: ctx.triggerOrigin } : {}), trusted: Boolean(ctx?.trustedEvent) });
    }, ...extra,
  });
  return { bus, engine, seen, rule };
}
const device = (overrides: Partial<NormalizedEvent>): NormalizedEvent => ({ deviceId: "d", deviceType: "sensor", topic: "sensor/x", state: { v: 1 }, timestamp: 1, ...overrides });

describe("an events rule", () => {
  it("is not woken by device state, broker events or Shared State, even with a matching pattern", async () => {
    const { bus, engine, seen, rule } = setup();
    engine.register(rule("consumer", { triggerType: "events", topic: "#" }));
    engine.register(rule("listener", { triggerType: "mqtt", topic: "#" }));
    bus.emit(DEVICE_STATE_CHANGE, device({ integration: "mqtt" }));
    bus.emit(AUTOMATION_EVENT, { topic: "aeolus/events/p/tank.low", envelope: { schema: AUTOMATION_EVENT_SCHEMA, name: "tank.low", payload: {}, meta: newEventMetadata({ kind: "automation", id: "p" }) } });
    bus.emit(SHARED_STATE_CHANGE, { bucket: "b", key: "k", value: 1, deleted: false, timestamp: 1, source: { kind: "system", id: "s" } });
    await tick();
    expect(seen.map((s) => s.rule).sort()).toEqual(["listener", "listener"]);
  });

  it("runs from a trusted delivery with context.event and its host origin, and a fire never carries one", async () => {
    const { engine, seen, rule } = setup();
    const consumer = rule("consumer", { triggerType: "events", topic: "" });
    engine.register(consumer);
    const delivery = {
      alias: "tank", name: "tank.low", version: 1, payload: 5, eventId: "e1", emittedAt: 7,
      producer: { automationId: "p", deploymentGeneration: 2 }, traceId: "e1", depth: 1, cause: { provenance: "mqtt" as const, path: "device-state" }, trusted: true as const,
    };
    let started = 0;
    const admitted = engine.submitTrustedDelivery(consumer, delivery,
      { subscriptionId: "s", eventId: "e1", traceId: "e1", depth: 1, producer: delivery.producer, causeProvenance: "mqtt" },
      { isCurrent: () => true, onStart: () => { started += 1; }, onSuperseded: () => undefined });
    expect(admitted.status).toBe("admitted");
    await tick();
    expect(started).toBe(1);
    expect(seen[0]).toMatchObject({
      rule: "consumer", origin: { provenance: "host", path: "trusted-event" }, trusted: true,
      context: { topic: "events/tank", deviceId: "", state: { value: 5 }, meta: { eventId: "e1", source: { kind: "automation", id: "p" }, depth: 1 }, event: { ...delivery, receivedAt: expect.any(Number) } },
    });
    await engine.fire("consumer", { topic: "x", deviceId: "d", state: {}, timestamp: 1, event: { ...delivery, receivedAt: 1 } });
    expect(seen[1]!.context.event).toBeUndefined();
    expect(seen[1]).toMatchObject({ origin: { provenance: "host", path: "fire" }, trusted: false });
  });

  it("a queued delivery whose hook says it is no longer current is dropped, not run", async () => {
    const bus = new EventEmitter();
    const engine = new AutomationEngine(bus, { gateConfig: { maxActive: 1 } });
    engines.push(engine);
    let release!: () => void;
    let ran = 0;
    engine.register({ id: "blocker", topic: "", action: () => new Promise<void>((r) => { release = r; }) });
    void engine.fire("blocker", { topic: "x", deviceId: "d", state: {}, timestamp: 1 });
    const consumer: Rule = { id: "consumer", topic: "", triggerType: "events", action: () => { ran += 1; } };
    engine.register(consumer);
    let current = true;
    let superseded = 0;
    const d = { alias: "a", name: "n", version: 1, payload: {}, eventId: "e", emittedAt: 1, producer: { automationId: "p" }, traceId: "e", depth: 1, cause: { provenance: "host" as const, path: "fire" }, trusted: true as const };
    expect(engine.submitTrustedDelivery(consumer, d, { subscriptionId: "s", eventId: "e", traceId: "e", depth: 1, producer: d.producer, causeProvenance: "host" },
      { isCurrent: () => current, onStart: () => undefined, onSuperseded: () => { superseded += 1; } }).status).toBe("queued");
    current = false;
    release();
    await tick();
    expect(ran).toBe(0);
    expect(superseded).toBe(1);
  });
  it("a full queue drops a delivery without the gate's per-drop warning; other requests keep it (F3-E2-C4)", async () => {
    const warn = vi.spyOn(logger, "warn").mockImplementation(() => undefined);
    try {
      const engine = new AutomationEngine(new EventEmitter(), { gateConfig: { maxActive: 1, maxQueuePerRule: 1 } });
      engines.push(engine);
      let release!: () => void;
      engine.register({ id: "blocker", topic: "", action: () => new Promise<void>((r) => { release = r; }) });
      void engine.fire("blocker", { topic: "x", deviceId: "d", state: {}, timestamp: 1 });
      const consumer: Rule = { id: "consumer", topic: "", triggerType: "events", action: () => undefined };
      engine.register(consumer);
      const submit = (eventId: string) => {
        const d = { alias: "a", name: "n", version: 1, payload: {}, eventId, emittedAt: 1, producer: { automationId: "p" }, traceId: eventId, depth: 1, cause: { provenance: "host" as const, path: "fire" }, trusted: true as const };
        return engine.submitTrustedDelivery(consumer, d, { subscriptionId: "s", eventId, traceId: eventId, depth: 1, producer: d.producer, causeProvenance: "host" },
          { isCurrent: () => true, onStart: () => undefined, onSuperseded: () => undefined }).status;
      };
      expect(submit("e1")).toBe("queued");
      expect(submit("e2")).toBe("dropped");
      const gateWarnings = () => warn.mock.calls.filter((c) => c[1] === "Execution gate: request dropped (queue full)").length;
      expect(gateWarnings()).toBe(0);
      void engine.fire("blocker", { topic: "x", deviceId: "d2", state: {}, timestamp: 1 });
      await engine.fire("blocker", { topic: "x", deviceId: "d3", state: {}, timestamp: 1 });
      expect(gateWarnings()).toBe(1);
      release();
      await tick();
    } finally {
      warn.mockRestore();
    }
  });
});

describe("a queued delivery whose rule was replaced", () => {
  it("is dropped at dequeue even when the replacement skipped unregister (no purge)", async () => {
    const bus = new EventEmitter();
    const engine = new AutomationEngine(bus, { gateConfig: { maxActive: 1 } });
    engines.push(engine);
    let release!: () => void;
    let ran = 0;
    let superseded = 0;
    engine.register({ id: "blocker", topic: "", action: () => new Promise<void>((r) => { release = r; }) });
    void engine.fire("blocker", { topic: "x", deviceId: "d", state: {}, timestamp: 1 });
    const consumer: Rule = { id: "consumer", topic: "", triggerType: "events", action: () => { ran += 1; } };
    engine.register(consumer);
    const d = { alias: "a", name: "n", version: 1, payload: {}, eventId: "e", emittedAt: 1, producer: { automationId: "p" }, traceId: "e", depth: 1, cause: { provenance: "host" as const, path: "fire" }, trusted: true as const };
    engine.submitTrustedDelivery(consumer, d, { subscriptionId: "s", eventId: "e", traceId: "e", depth: 1, producer: d.producer, causeProvenance: "host" },
      { isCurrent: () => true, onStart: () => undefined, onSuperseded: () => { superseded += 1; } });
    engine.register({ ...consumer, action: () => { ran += 100; } });
    release();
    await tick();
    expect(ran).toBe(0);
    expect(superseded).toBe(1);
  });
});

describe("trigger origin", () => {
  it.each([
    ["MQTT device state", { integration: "mqtt", meta: newEventMetadata({ kind: "mqtt-device", id: "d" }) }, { provenance: "mqtt", path: "device-state" }],
    ["MQTT metadata wins over any other field", { integration: "service", connectorInstanceId: "c1", meta: newEventMetadata({ kind: "mqtt-device", id: "d" }) }, { provenance: "mqtt", path: "device-state" }],
    ["device state with MQTT metadata only", { meta: newEventMetadata({ kind: "mqtt-device", id: "d" }) }, { provenance: "mqtt", path: "device-state" }],
    ["the admin service trigger", { integration: "service" }, { provenance: "host", path: "service-trigger" }],
    ["a connector named service", { integration: "service", connectorInstanceId: "c1" }, { provenance: "host", path: "connector" }],
    ["a connector poll", { integration: "hue", connectorInstanceId: "c1" }, { provenance: "host", path: "connector" }],
    ["an unknown source", { integration: "other" }, { provenance: "mqtt", path: "device-state" }],
  ] as const)("%s", async (_what, event, origin) => {
    const { bus, engine, seen, rule } = setup();
    engine.register(rule("r", { triggerType: "mqtt", topic: "#" }));
    bus.emit(DEVICE_STATE_CHANGE, device(event as Partial<NormalizedEvent>));
    await tick();
    expect(seen[0]!.origin).toEqual(origin);
  });

  it("a broker event is mqtt, Shared State and cron are host", async () => {
    const { bus, engine, seen, rule } = setup();
    engine.register(rule("listener", { triggerType: "mqtt", topic: "aeolus/events/#" }));
    engine.register(rule("shared", { triggerType: "shared-state", topic: "b/#" }));
    bus.emit(AUTOMATION_EVENT, { topic: "aeolus/events/p/x", envelope: { schema: AUTOMATION_EVENT_SCHEMA, name: "x", payload: {}, meta: newEventMetadata({ kind: "automation", id: "p" }) } });
    bus.emit(SHARED_STATE_CHANGE, { bucket: "b", key: "k", value: 1, deleted: false, timestamp: 1, source: { kind: "system", id: "s" } });
    await tick();
    expect(seen.find((s) => s.rule === "listener")!.origin).toEqual({ provenance: "mqtt", path: "broker-event" });
    expect(seen.find((s) => s.rule === "shared")!.origin).toEqual({ provenance: "host", path: "shared-state" });
  });
});
