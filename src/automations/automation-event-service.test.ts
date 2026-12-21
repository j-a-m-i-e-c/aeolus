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

// F3-E2-C3: the trusted depth, the rate limits, dispatch and the outcome counters.
describe("AutomationEventService.emit, trusted path (F3-E2-C3)", () => {
  const C3 = parseEventContracts(JSON.stringify({ formatVersion: 1, publishes: [{ name: "tank.low", version: 1, schema: { type: "object" } }] }));
  type Ctx = Parameters<typeof runInExecutionContext>[0];
  function build(overrides: { take?: () => { ok: true } | { ok: false; bucket: "producer" | "installation" }; publishThrows?: boolean } = {}) {
    const publish = vi.fn(() => { if (overrides.publishThrows) throw new Error("not connected"); });
    const dispatch = vi.fn(() => ({ dispatched: 2, dropped: 1 }));
    const take = vi.fn(overrides.take ?? (() => ({ ok: true as const })));
    const counted: string[] = [];
    const service = new AutomationEventService({
      mqttService: { isConnected: () => true, publish } as unknown as MqttService, logger: silentLogger(),
      dispatcher: { dispatch }, rateLimiter: { take }, count: (o) => counted.push(o),
    });
    const emit = (ctx: Partial<Ctx>, name = "tank.low", payload: unknown = { level: 1 }) =>
      runInExecutionContext({ executionId: "X", automationId: "prod", eventContracts: C3, ...ctx } as Ctx, () => service.emit(name, payload));
    return { publish, dispatch, take, counted, emit };
  }
  const trusted = (depth: number) => ({ subscriptionId: "s", eventId: "parent", traceId: "trace-1", depth, producer: { automationId: "up" }, causeProvenance: "host" as const });

  it("starts a new trusted chain at depth 1, ignoring the legacy trigger depth whether forged low or high", () => {
    const { emit, dispatch, publish } = build();
    for (const forged of [0, 15, 99]) {
      const meta = { ...newEventMetadata({ kind: "automation", id: "x" }, { depth: forged }) };
      expect(emit({ triggerMeta: meta, triggerOrigin: { provenance: "mqtt", path: "broker-event" } })).toMatchObject({ published: true, dispatched: 2, dropped: 1 });
    }
    for (const call of dispatch.mock.calls as unknown as Array<[{ depth: number; causationId?: string; cause: unknown }]>) {
      expect(call[0]).toMatchObject({ depth: 1, cause: { provenance: "mqtt", path: "broker-event" } });
      expect(call[0].causationId).toBeUndefined();
    }
    for (const call of publish.mock.calls as unknown as Array<[string, string]>) expect(JSON.parse(call[1]).meta.depth).toBe(1);
  });

  it("follows a trusted delivery's chain: same trace, the parent as cause, depth + 1, refused above 16", () => {
    const { emit, dispatch, counted } = build();
    expect(emit({ trustedEvent: trusted(15) })).toMatchObject({ published: true });
    expect((dispatch.mock.calls as unknown as Array<[Record<string, unknown>]>)[0]![0]).toMatchObject({ depth: 16, traceId: "trace-1", causationId: "parent" });
    expect(emit({ trustedEvent: trusted(16) })).toMatchObject({ published: false, reason: "depth", declared: true });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(counted).toEqual(["accepted", "depth"]);
  });

  it("an unknown trigger origin is an unverified cause", () => {
    const { emit, dispatch } = build();
    emit({});
    expect((dispatch.mock.calls as unknown as Array<[Record<string, unknown>]>)[0]![0]).toMatchObject({ cause: { provenance: "mqtt", path: "unknown" } });
  });

  it("a rate-limit refusal sends nothing anywhere", () => {
    const { emit, dispatch, publish, counted } = build({ take: () => ({ ok: false, bucket: "installation" }) });
    expect(emit({})).toMatchObject({ published: false, reason: "rate-limited", declared: true, dispatched: 0, dropped: 0, error: expect.stringMatching(/installation/) });
    expect(dispatch).not.toHaveBeenCalled();
    expect(publish).not.toHaveBeenCalled();
    expect(counted).toEqual(["rate_limited"]);
  });
  it("warns about rate-limit refusals at most once a minute per bucket, with the count since the last (F3-E2-C4)", () => {
    vi.useFakeTimers({ now: 1_000_000 });
    try {
      let bucket: "producer" | "installation" = "producer";
      const warn = vi.fn();
      const service = new AutomationEventService({
        mqttService: { isConnected: () => true, publish: vi.fn() } as unknown as MqttService,
        logger: { info: vi.fn(), warn, error: vi.fn(), debug: vi.fn() } as never,
        rateLimiter: { take: () => ({ ok: false, bucket }) },
      });
      const emit = () => runInExecutionContext({ executionId: "X", automationId: "prod", eventContracts: C3 } as Ctx, () => service.emit("tank.low", { level: 1 }));
      const warnings = () => warn.mock.calls.filter((c) => c[1] === "events.emit refused: rate limited").map((c) => c[0] as { bucket: string; refused: number });
      for (let i = 0; i < 50; i++) expect(emit()).toMatchObject({ reason: "rate-limited" });
      expect(warnings()).toEqual([expect.objectContaining({ bucket: "producer", refused: 1 })]);
      bucket = "installation";
      emit();
      expect(warnings()).toHaveLength(2);
      expect(warnings()[1]).toMatchObject({ bucket: "installation", refused: 1 });
      vi.advanceTimersByTime(59_999);
      bucket = "producer";
      emit();
      expect(warnings()).toHaveLength(2);
      vi.advanceTimersByTime(1);
      emit();
      expect(warnings()[2]).toMatchObject({ bucket: "producer", refused: 51 });
    } finally {
      vi.useRealTimers();
    }
  });

  it("takes a token only after every check passes", () => {
    const { emit, take, counted } = build();
    expect(emit({}, "tank.low", "not an object")).toMatchObject({ reason: "invalid-payload" });
    expect(emit({}, "undeclared.name")).toMatchObject({ reason: "undeclared" });
    expect(take).not.toHaveBeenCalled();
    expect(counted).toEqual(["invalid_payload", "undeclared"]);
  });

  it("reports local dispatch even when the broker copy fails", () => {
    const { emit } = build({ publishThrows: true });
    expect(emit({})).toMatchObject({ published: false, reason: "broker", declared: true, dispatched: 2, dropped: 1 });
  });
  it("counts every broker-copy failure by kind and logs it at most once a minute (F3-E2-C4)", () => {
    vi.useFakeTimers({ now: 5_000_000 });
    try {
      const error = vi.fn();
      const failures: string[] = [];
      let up = false;
      const service = new AutomationEventService({
        mqttService: { isConnected: () => up, publish: () => { if (!up) throw new Error("MQTT client not connected"); } } as unknown as MqttService,
        logger: { info: vi.fn(), warn: vi.fn(), error, debug: vi.fn() } as never,
        countBrokerFailure: (kind) => failures.push(kind),
      });
      // A project without contracts emits legacy events.
      const emit = (name: string) => runInExecutionContext({ executionId: "X", automationId: "prod", ...(name === "tank.low" ? { eventContracts: C3 } : {}) } as Ctx, () => service.emit(name, { level: 1 }));
      const logged = () => error.mock.calls.filter((c) => c[1] === "events.emit failed to publish to the broker").map((c) => (c[0] as { failed: number }).failed);
      for (let i = 0; i < 30; i++) expect(emit("tank.low")).toMatchObject({ reason: "broker", declared: true });
      expect(emit("legacy-thing")).toMatchObject({ reason: "broker" });
      expect(failures).toEqual([...Array(30).fill("declared"), "legacy"]);
      expect(logged()).toEqual([1]);
      vi.advanceTimersByTime(60_000);
      emit("tank.low");
      expect(logged()).toEqual([1, 31]);
      // A published copy counts nothing.
      up = true;
      expect(emit("tank.low")).toMatchObject({ published: true });
      expect(failures).toHaveLength(32);
    } finally {
      vi.useRealTimers();
    }
  });

  it("counts each eligibility refusal by its outcome", () => {
    for (const reason of ["superseded", "disabled", "paused", "not-running"] as const) {
      const counted: string[] = [];
      const service = new AutomationEventService({
        mqttService: { isConnected: () => true, publish: vi.fn() } as unknown as MqttService, logger: silentLogger(),
        emissionEligibility: () => ({ ok: false, reason }), count: (o) => counted.push(o),
      });
      runInExecutionContext({ executionId: "X", automationId: "prod", eventContracts: C3 }, () => service.emit("tank.low", {}));
      expect(counted).toEqual([reason === "not-running" ? "not_running" : reason]);
    }
  });

  it("legacy events keep the legacy depth rule and take no token", () => {
    const { emit, take, dispatch } = build();
    const deep = newEventMetadata({ kind: "automation", id: "x" }, { depth: 16 });
    expect(emit({ eventContracts: undefined, triggerMeta: deep }, "legacy/name", {})).toMatchObject({ published: false, reason: "depth" });
    expect(emit({ eventContracts: undefined }, "legacy/name", {})).toMatchObject({ published: true });
    expect(take).not.toHaveBeenCalled();
    expect(dispatch).not.toHaveBeenCalled();
  });
});
