// src/automations/automation-event-service.test.ts — phase-1 Task 8.
import { describe, it, expect, vi } from "vitest";
import {
  AutomationEventService,
  isValidEventName,
  parseAutomationEventEnvelope,
  AUTOMATION_EVENT_SCHEMA,
  MAX_EVENT_DEPTH,
  MAX_ENVELOPE_BYTES,
  type AutomationEventEnvelopeV1,
  type EmissionEligibilityCheck,
} from "./automation-event-service.js";
import { runInExecutionContext } from "./execution-context.js";
import { parseEventContracts, type EventContracts } from "./event-contracts.js";
import { newEventMetadata } from "../core/event-metadata.js";
import type { EventMetadata } from "../core/types.js";
import type { MqttService } from "../mqtt/mqtt-service.js";

const silentLogger = () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }) as never;

function buildService(publish = vi.fn()) {
  const mqttService = { isConnected: () => true, publish } as unknown as MqttService;
  return { service: new AutomationEventService({ mqttService, logger: silentLogger() }), publish };
}

describe("isValidEventName", () => {
  it.each(["tank.low", "tank/low", "a_b-c.d", "x"]) ("accepts %s", (n) => {
    expect(isValidEventName(n)).toBe(true);
  });
  it.each([
    ["wildcard +", "tank/+"],
    ["wildcard #", "tank/#"],
    ["leading slash", "/tank"],
    ["trailing slash", "tank/"],
    ["empty segment", "a//b"],
    ["traversal", "a/../b"],
    ["empty", ""],
    ["space", "tank low"],
  ])("rejects %s", (_l, n) => {
    expect(isValidEventName(n)).toBe(false);
  });
});

describe("AutomationEventService.emit", () => {
  it("publishes a versioned envelope to the reserved namespace with host-derived rule id", () => {
    const { service, publish } = buildService();
    const trigger = newEventMetadata({ kind: "mqtt-device", id: "tank" });
    const result = runInExecutionContext(
      { executionId: "X1", automationId: "rule-A", causationId: trigger.eventId, triggerMeta: trigger },
      () => service.emit("tank.low", { level: 18 }),
    );

    expect(result.published).toBe(true);
    expect(result.topic).toBe("aeolus/events/rule-A/tank.low");
    expect(publish).toHaveBeenCalledTimes(1);
    const [topic, payload] = publish.mock.calls[0];
    expect(topic).toBe("aeolus/events/rule-A/tank.low");
    const env = JSON.parse(payload) as AutomationEventEnvelopeV1;
    expect(env.schema).toBe(AUTOMATION_EVENT_SCHEMA);
    expect(env.name).toBe("tank.low");
    expect(env.payload).toEqual({ level: 18 });
    expect(env.meta.ruleId).toBe("rule-A");
    expect(env.meta.executionId).toBe("X1");
    expect(env.meta.causationId).toBe(trigger.eventId);
    expect(env.meta.traceId).toBe(trigger.traceId);
    expect(env.meta.depth).toBe(1); // trigger depth 0 + 1
  });

  it("refuses to emit outside an automation execution context", () => {
    const { service, publish } = buildService();
    const result = service.emit("tank.low", {});
    expect(result.published).toBe(false);
    expect(publish).not.toHaveBeenCalled();
  });

  it("refuses an event name that tries to escape the reserved namespace", () => {
    const { service, publish } = buildService();
    const result = runInExecutionContext({ executionId: "X", automationId: "A" }, () =>
      service.emit("../../acks/evil", {}),
    );
    expect(result.published).toBe(false);
    expect(publish).not.toHaveBeenCalled();
  });

  it("refuses emission at the maximum causal depth (A -> B -> A guard)", () => {
    const { service, publish } = buildService();
    const trigger = newEventMetadata({ kind: "automation", id: "A" }, { depth: MAX_EVENT_DEPTH });
    const result = runInExecutionContext(
      { executionId: "X", automationId: "B", triggerMeta: trigger },
      () => service.emit("loop", {}),
    );
    expect(result.published).toBe(false);
    expect(result.error).toMatch(/depth/i);
    expect(publish).not.toHaveBeenCalled();
  });

  it("normalizes the topic to the reserved namespace regardless of payload", () => {
    const { service, publish } = buildService();
    runInExecutionContext({ executionId: "X", automationId: "rule-Z" }, () => service.emit("a/b", 42));
    expect(publish.mock.calls[0][0]).toBe("aeolus/events/rule-Z/a/b");
  });
});

// F3-E1: declared events, strict mode, generation eligibility and byte-accurate limits.
describe("AutomationEventService.emit with contracts/events.json (F3-E1)", () => {
  const LEVEL = { name: "tank.low", version: 3, schema: { type: "object", required: ["levelPercent"], additionalProperties: false, properties: { levelPercent: { type: "number", minimum: 0, maximum: 100 }, note: { type: "string" } } } };
  const contracts = (body: Record<string, unknown> = {}) => parseEventContracts(JSON.stringify({ formatVersion: 1, publishes: [LEVEL], ...body }));
  function emitAs(service: AutomationEventService, name: string, payload: unknown, options: { contracts?: EventContracts; generation?: number; activationId?: number; triggerMeta?: EventMetadata } = {}) {
    return runInExecutionContext({
      executionId: "X", automationId: "rule-A",
      ...(options.contracts ? { eventContracts: options.contracts } : {}),
      ...(options.generation !== undefined ? { deploymentGeneration: options.generation } : {}),
      ...(options.activationId !== undefined ? { activationId: options.activationId } : {}),
      ...(options.triggerMeta ? { triggerMeta: options.triggerMeta } : {}),
    }, () => service.emit(name, payload));
  }

  it("publishes a declared event whose payload matches, naming the contract", () => {
    const { service, publish } = buildService();
    const result = emitAs(service, "tank.low", { levelPercent: 18 }, { contracts: contracts() });
    expect(result).toMatchObject({ published: true, declared: true, contract: { name: "tank.low", version: 3 }, topic: "aeolus/events/rule-A/tank.low" });
    expect(JSON.parse(publish.mock.calls[0][1]).payload).toEqual({ levelPercent: 18 });
  });

  it("refuses a payload that does not match, is not JSON, or is over 16 KiB in UTF-8, with no broker effect", () => {
    const { service, publish } = buildService();
    const c = contracts();
    expect(emitAs(service, "tank.low", { levelPercent: 180 }, { contracts: c })).toMatchObject({ published: false, reason: "invalid-payload", declared: true, error: expect.stringMatching(/tank\.low version 3/) });
    expect(emitAs(service, "tank.low", { levelPercent: 18, extra: 1 }, { contracts: c })).toMatchObject({ reason: "invalid-payload" });
    expect(emitAs(service, "tank.low", undefined, { contracts: c })).toMatchObject({ reason: "invalid-payload" });
    const cyclic: Record<string, unknown> = { levelPercent: 1 };
    cyclic.self = cyclic;
    expect(emitAs(service, "tank.low", cyclic, { contracts: c })).toMatchObject({ reason: "not-serializable" });
    expect(emitAs(service, "tank.low", { levelPercent: 1, note: 10n } as never, { contracts: c })).toMatchObject({ reason: "not-serializable" });
    // 6,000 three-byte characters: 18,000 bytes, though only 6,000 code units.
    expect(emitAs(service, "tank.low", { levelPercent: 1, note: "€".repeat(6_000) }, { contracts: c })).toMatchObject({ published: false, reason: "payload-too-large" });
    // Just under the byte limit is fine.
    expect(emitAs(service, "tank.low", { levelPercent: 1, note: "€".repeat(5_400) }, { contracts: c })).toMatchObject({ published: true });
    expect(publish).toHaveBeenCalledTimes(1);
  });

  it("sends the payload as validated: what consumers receive is its JSON round trip", () => {
    const { service, publish } = buildService();
    emitAs(service, "tank.low", { levelPercent: 18, note: undefined }, { contracts: contracts() });
    expect(JSON.parse(publish.mock.calls[0][1]).payload).toEqual({ levelPercent: 18 });
  });

  it("sends exactly the value it validated, even if the payload would serialise differently a second time", () => {
    const { service, publish } = buildService();
    let reads = 0;
    const shifting = { get levelPercent() { reads += 1; return reads === 1 ? 18 : 500; } };
    expect(emitAs(service, "tank.low", shifting, { contracts: contracts() })).toMatchObject({ published: true });
    expect(JSON.parse(publish.mock.calls[0][1]).payload).toEqual({ levelPercent: 18 });
  });

  it("refuses an undeclared name in strict mode, and keeps the legacy behaviour otherwise", () => {
    const { service, publish } = buildService();
    expect(emitAs(service, "tank.empty", { x: 1 }, { contracts: contracts() })).toMatchObject({ published: false, reason: "undeclared", error: expect.stringMatching(/not declared/) });
    expect(emitAs(service, "legacy/name", { x: 1 }, { contracts: contracts() })).toMatchObject({ reason: "undeclared" });
    expect(publish).not.toHaveBeenCalled();
    // strict: false lets undeclared names through as legacy events, unvalidated.
    const lenient = contracts({ strict: false });
    expect(emitAs(service, "legacy/name", { anything: true }, { contracts: lenient })).toMatchObject({ published: true });
    expect(emitAs(service, "legacy/name", { anything: true }, { contracts: lenient })).not.toHaveProperty("declared");
    // A declared name is still validated in a lenient project.
    expect(emitAs(service, "tank.low", { levelPercent: -1 }, { contracts: lenient })).toMatchObject({ reason: "invalid-payload" });
    // No contracts at all: exactly as before.
    expect(emitAs(service, "tank.empty", { x: 1 })).toEqual({ published: true, eventId: expect.any(String), topic: "aeolus/events/rule-A/tank.empty" });
  });

  it("lets only the active, running generation and activation emit a declared event, and leaves legacy events alone", () => {
    const checks: Array<[string, Parameters<EmissionEligibilityCheck>[1]]> = [];
    let verdict: ReturnType<EmissionEligibilityCheck> = { ok: true };
    const publish = vi.fn();
    const service = new AutomationEventService({
      mqttService: { isConnected: () => true, publish } as unknown as MqttService, logger: silentLogger(),
      emissionEligibility: (id, run) => { checks.push([id, run]); return verdict; },
    });
    const c = contracts({ strict: false });
    // The check receives what the execution context captured at its start.
    expect(emitAs(service, "tank.low", { levelPercent: 1 }, { contracts: c, generation: 4, activationId: 9 })).toMatchObject({ published: true });
    expect(emitAs(service, "tank.low", { levelPercent: 1 }, { contracts: c })).toMatchObject({ published: true });
    expect(checks).toEqual([["rule-A", { generation: 4, activationId: 9 }], ["rule-A", {}]]);
    for (const reason of ["superseded", "disabled", "paused", "not-running"] as const) {
      verdict = { ok: false, reason };
      expect(emitAs(service, "tank.low", { levelPercent: 1 }, { contracts: c, generation: 3 }), reason).toMatchObject({ published: false, reason, declared: true });
    }
    // Eligibility is for declared events; an undeclared name in a lenient project is legacy.
    expect(emitAs(service, "other.event", {}, { contracts: c, generation: 3 })).toMatchObject({ published: true });
    expect(publish).toHaveBeenCalledTimes(3);
  });

  it("measures the envelope in UTF-8 bytes for legacy events too", () => {
    const { service, publish } = buildService();
    // 30,000 three-byte characters: about 90 KB, under 64 Ki code units.
    expect(emitAs(service, "legacy", { note: "€".repeat(30_000) })).toMatchObject({ published: false, reason: "too-large", error: "Automation event too large" });
    expect(emitAs(service, "legacy", { note: "€".repeat(20_000) })).toMatchObject({ published: true });
    expect(Buffer.byteLength(publish.mock.calls[0][1], "utf8")).toBeLessThanOrEqual(MAX_ENVELOPE_BYTES);
  });

  it("reports a broker failure with its reason", () => {
    const { service } = buildService(vi.fn(() => { throw new Error("MQTT client not connected"); }));
    expect(emitAs(service, "tank.low", { levelPercent: 1 }, { contracts: contracts() })).toMatchObject({ published: false, reason: "broker", declared: true, error: "MQTT client not connected" });
  });
});

describe("parseAutomationEventEnvelope", () => {
  it("parses a well-formed envelope", () => {
    const env: AutomationEventEnvelopeV1 = {
      schema: AUTOMATION_EVENT_SCHEMA,
      name: "tank.low",
      payload: { level: 1 },
      meta: newEventMetadata({ kind: "automation", id: "A" }),
    };
    expect(parseAutomationEventEnvelope(JSON.stringify(env))?.name).toBe("tank.low");
  });

  it.each([
    ["not json", "{["],
    ["wrong schema", JSON.stringify({ schema: "other", name: "x", meta: {} })],
    ["bad name", JSON.stringify({ schema: AUTOMATION_EVENT_SCHEMA, name: "a/#", meta: { eventId: "e", timestamp: 1 } })],
    ["missing meta", JSON.stringify({ schema: AUTOMATION_EVENT_SCHEMA, name: "x" })],
  ])("rejects %s", (_l, raw) => {
    expect(parseAutomationEventEnvelope(raw)).toBeUndefined();
  });
});
