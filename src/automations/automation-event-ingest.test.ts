// src/automations/automation-event-ingest.test.ts — phase-1 Task 8.
// MQTT ingestion of the reserved namespace never creates a device, and the
// AutomationEngine triggers topic-matching rules on AUTOMATION_EVENT without the
// device-scope admission gate.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import { MqttService } from "../mqtt/mqtt-service.js";
import { AutomationEngine } from "./automation-engine.js";
import { AUTOMATION_EVENT, DEVICE_STATE_CHANGE, MQTT_MESSAGE_PROCESSED, MQTT_RAW_MESSAGE } from "../core/event-bus.js";
import { AUTOMATION_EVENT_SCHEMA, MAX_ENVELOPE_BYTES, type AutomationEventEnvelopeV1 } from "./automation-event-service.js";
import { newEventMetadata } from "../core/event-metadata.js";
import type { Rule, EventContext } from "../core/types.js";
import logger from "../logger.js";

vi.mock("../logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

function envelope(name = "tank.low", payload: unknown = { level: 18 }): AutomationEventEnvelopeV1 {
  return { schema: AUTOMATION_EVENT_SCHEMA, name, payload, meta: newEventMetadata({ kind: "automation", id: "rule-A" }) };
}

describe("MQTT ingestion of the reserved automation-event namespace (Req 6.7, 6.9)", () => {
  let eventBus: EventEmitter;
  let deviceRegistry: { getById: ReturnType<typeof vi.fn>; resolveMqttDeviceId: ReturnType<typeof vi.fn> };
  let svc: MqttService;

  beforeEach(() => {
    eventBus = new EventEmitter();
    deviceRegistry = { getById: vi.fn(), resolveMqttDeviceId: vi.fn() };
    svc = new MqttService(
      { brokerUrl: "mqtt://localhost:1883", topics: [], automationEventTopicFilter: "aeolus/events/#" },
      eventBus,
      { deviceRegistry: deviceRegistry as never },
    );
  });

  it("emits AUTOMATION_EVENT, keeps the raw message visible, and creates no device", () => {
    const onAutomationEvent = vi.fn();
    const onDeviceState = vi.fn();
    const onRaw = vi.fn();
    eventBus.on(AUTOMATION_EVENT, onAutomationEvent);
    eventBus.on(DEVICE_STATE_CHANGE, onDeviceState);
    eventBus.on(MQTT_RAW_MESSAGE, onRaw);

    const topic = "aeolus/events/rule-A/tank.low";
    (svc as unknown as { handleMessage: (t: string, p: Buffer) => void }).handleMessage(
      topic,
      Buffer.from(JSON.stringify(envelope())),
    );

    expect(onRaw).toHaveBeenCalledTimes(1); // still visible in the inspector
    expect(onAutomationEvent).toHaveBeenCalledTimes(1);
    expect(onAutomationEvent.mock.calls[0][0]).toMatchObject({ topic, envelope: { name: "tank.low" } });
    // Never treated as device state, never resolved to a device id.
    expect(onDeviceState).not.toHaveBeenCalled();
    expect(deviceRegistry.resolveMqttDeviceId).not.toHaveBeenCalled();
  });

  it("drops a malformed envelope without emitting AUTOMATION_EVENT or a device event", () => {
    const onAutomationEvent = vi.fn();
    const onDeviceState = vi.fn();
    eventBus.on(AUTOMATION_EVENT, onAutomationEvent);
    eventBus.on(DEVICE_STATE_CHANGE, onDeviceState);

    (svc as unknown as { handleMessage: (t: string, p: Buffer) => void }).handleMessage(
      "aeolus/events/rule-A/tank.low",
      Buffer.from("{not json"),
    );

    expect(onAutomationEvent).not.toHaveBeenCalled();
    expect(onDeviceState).not.toHaveBeenCalled();
    expect(deviceRegistry.resolveMqttDeviceId).not.toHaveBeenCalled();
  });
});

describe("MQTT ingest of the event namespace is bounded before decoding (F3-E1, F3-T7)", () => {
  let eventBus: EventEmitter;
  let svc: MqttService;
  const handle = (topic: string, payload: Buffer) =>
    (svc as unknown as { handleMessage: (t: string, p: Buffer) => void }).handleMessage(topic, payload);
  /** A Buffer that fails the test if anything decodes it. */
  const undecodable = (bytes: number): Buffer => {
    const buffer = Buffer.alloc(bytes, 0x61);
    buffer.toString = () => { throw new Error("decoded an oversized event"); };
    return buffer;
  };
  /** A valid envelope of exactly `bytes` UTF-8 bytes, padded with a multibyte payload. */
  const envelopeOfBytes = (bytes: number): Buffer => {
    const base = Buffer.byteLength(JSON.stringify(envelope("tank.low", { pad: "" })));
    const remaining = bytes - base;
    const pad = "é".repeat(Math.floor(remaining / 2)) + "a".repeat(remaining % 2);
    const buffer = Buffer.from(JSON.stringify(envelope("tank.low", { pad })));
    expect(buffer.length).toBe(bytes);
    return buffer;
  };

  beforeEach(() => {
    eventBus = new EventEmitter();
    svc = new MqttService(
      { brokerUrl: "mqtt://localhost:1883", topics: [], automationEventTopicFilter: "aeolus/events/#" },
      eventBus,
      { deviceRegistry: { getById: vi.fn(), resolveMqttDeviceId: vi.fn() } as never },
    );
  });

  it("drops a message over 64 KiB on the event namespace without decoding it, and counts it", () => {
    const onAutomationEvent = vi.fn();
    const onRaw = vi.fn();
    const onProcessed = vi.fn();
    eventBus.on(AUTOMATION_EVENT, onAutomationEvent);
    eventBus.on(MQTT_RAW_MESSAGE, onRaw);
    eventBus.on(MQTT_MESSAGE_PROCESSED, onProcessed);
    expect(() => handle("aeolus/events/rule-A/tank.low", undecodable(MAX_ENVELOPE_BYTES + 1))).not.toThrow();
    expect(() => handle("aeolus/events/rule-A/tank.low", undecodable(1024 * 1024))).not.toThrow();
    expect(svc.droppedOversizeEvents).toBe(2);
    expect(onAutomationEvent).not.toHaveBeenCalled();
    expect(onRaw).not.toHaveBeenCalled();
    expect(onProcessed).toHaveBeenCalledTimes(2);
  });

  it("warns at most once a minute however many are dropped", () => {
    vi.mocked(logger.warn).mockClear();
    const now = vi.spyOn(Date, "now").mockReturnValue(1_000_000);
    try {
      for (let i = 0; i < 5; i++) handle("aeolus/events/rule-A/x", undecodable(MAX_ENVELOPE_BYTES + 1));
      expect(vi.mocked(logger.warn)).toHaveBeenCalledTimes(1);
      now.mockReturnValue(1_000_000 + 60_000);
      handle("aeolus/events/rule-A/x", undecodable(MAX_ENVELOPE_BYTES + 1));
      expect(vi.mocked(logger.warn)).toHaveBeenCalledTimes(2);
      expect(svc.droppedOversizeEvents).toBe(6);
    } finally {
      now.mockRestore();
    }
  });

  it("accepts an envelope of exactly 64 KiB, counted in UTF-8 bytes", () => {
    const onAutomationEvent = vi.fn();
    eventBus.on(AUTOMATION_EVENT, onAutomationEvent);
    handle("aeolus/events/rule-A/tank.low", envelopeOfBytes(MAX_ENVELOPE_BYTES));
    expect(onAutomationEvent).toHaveBeenCalledTimes(1);
    handle("aeolus/events/rule-A/tank.low", envelopeOfBytes(MAX_ENVELOPE_BYTES + 1));
    expect(onAutomationEvent).toHaveBeenCalledTimes(1);
    expect(svc.droppedOversizeEvents).toBe(1);
  });

  it("does not apply the bound to device topics", () => {
    const onDeviceState = vi.fn();
    eventBus.on(DEVICE_STATE_CHANGE, onDeviceState);
    const large = Buffer.from(JSON.stringify({ value: "x".repeat(MAX_ENVELOPE_BYTES + 10) }));
    handle("sensor/tank", large);
    expect(onDeviceState).toHaveBeenCalledTimes(1);
    expect(svc.droppedOversizeEvents).toBe(0);
  });
});

describe("AutomationEngine triggers rules on AUTOMATION_EVENT without the device-scope gate (Req 6.10, 6.11)", () => {
  let eventBus: EventEmitter;
  let engine: AutomationEngine;

  beforeEach(() => {
    eventBus = new EventEmitter();
    // A scoped resolver with an EMPTY device set would block any device event;
    // automation events must still be delivered (no device-scope admission).
    engine = new AutomationEngine(eventBus, {
      scopeResolver: { resolve: () => ({ kind: "scoped", tabId: "t1", deviceIds: new Set<string>(), collections: new Set<string>() }) },
    });
  });

  afterEach(() => engine.dispose());

  it("delivers the payload and metadata to a matching rule, with no device id", async () => {
    let captured: EventContext | undefined;
    const rule: Rule = {
      id: "rule-B",
      topic: "aeolus/events/rule-A/tank.low",
      action: (ctx) => { captured = ctx; },
    };
    engine.register(rule);

    const env = envelope("tank.low", { level: 18 });
    eventBus.emit(AUTOMATION_EVENT, { topic: rule.topic, envelope: env });
    await new Promise((r) => setTimeout(r, 10));

    expect(captured).toBeDefined();
    expect(captured!.state).toEqual({ level: 18 });
    expect(captured!.deviceId).toBe("");
    expect(captured!.meta?.eventId).toBe(env.meta.eventId);
    expect(captured!.meta?.causationId).toBe(env.meta.causationId);
  });

  it("matches a wildcard subscription and normalizes a primitive payload", async () => {
    let captured: EventContext | undefined;
    engine.register({ id: "rule-C", topic: "aeolus/events/#", action: (ctx) => { captured = ctx; } });

    eventBus.emit(AUTOMATION_EVENT, { topic: "aeolus/events/rule-A/ping", envelope: envelope("ping", 42) });
    await new Promise((r) => setTimeout(r, 10));

    expect(captured?.state).toEqual({ value: 42 });
  });
});
