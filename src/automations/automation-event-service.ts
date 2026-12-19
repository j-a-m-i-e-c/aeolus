// src/automations/automation-event-service.ts
// phase-1-runtime-foundations Task 8 — safe automation-to-automation events over
// a reserved MQTT namespace. This is NOT a Verified Command: it never touches
// CommandService, produces no command record, and only ever publishes inside
// `aeolus/events/<sourceRuleId>/...`, so a scoped automation can emit without
// receiving arbitrary MQTT publish authority (Req 6).

import type { Logger } from "pino";
import type { MqttService } from "../mqtt/mqtt-service.js";
import type { EventMetadata } from "../core/types.js";
import { newEventMetadata } from "../core/event-metadata.js";
import { currentExecutionContext } from "./execution-context.js";
import { MAX_DECLARED_PAYLOAD_BYTES } from "./event-contracts.js";

/** Reserved MQTT namespace owned by Aeolus for automation events. */
export const RESERVED_EVENT_NAMESPACE = "aeolus/events";
/** Versioned envelope schema tag. */
export const AUTOMATION_EVENT_SCHEMA = "aeolus.automation-event.v1";
/** Maximum causal hop count before emission is refused (A -> B -> A guard). */
export const MAX_EVENT_DEPTH = 16;
/** Maximum serialized envelope size (bytes) — bounds payload growth. */
export const MAX_ENVELOPE_BYTES = 64 * 1024;

/** Versioned payload published to the reserved namespace. */
export interface AutomationEventEnvelopeV1 {
  schema: typeof AUTOMATION_EVENT_SCHEMA;
  name: string;
  payload: unknown;
  meta: EventMetadata;
}

/** Why an emit was refused (F3-E1). Absent when it reached the broker. */
export type EmitRefusal =
  | "no-context" | "invalid-name" | "depth" | "not-serializable" | "too-large" | "broker"
  /** Declared events (contracts/events.json) only. */
  | "undeclared" | "invalid-payload" | "payload-too-large"
  /** The execution may not emit a declared event now; see EmissionEligibility. */
  | "superseded" | "disabled" | "paused" | "not-running";

/** Truthful result of an emit attempt — reports local publish acceptance only. */
export interface AutomationEventEmitResult {
  published: boolean;
  eventId?: string;
  topic?: string;
  error?: string;
  reason?: EmitRefusal;
  /** The name is declared in the emitting generation's contracts/events.json. */
  declared?: boolean;
  contract?: { name: string; version: number };
}

/**
 * Whether an execution of an automation, started on a deployment generation, may emit a
 * declared event now. Supplied by the activation service (F2-D2), which knows the active
 * generation and the runtime state.
 */
export type EmissionEligibilityCheck = (automationId: string, run: { generation?: number; activationId?: number }) =>
  | { ok: true }
  | { ok: false; reason: "superseded" | "disabled" | "paused" | "not-running" };

const INELIGIBLE: Record<"superseded" | "disabled" | "paused" | "not-running", string> = {
  superseded: "This run started before the automation's current activation (a newer version, or the same version registered again), so it may not emit declared events",
  disabled: "This automation is disabled, so it may not emit declared events",
  paused: "This automation is paused for a restore or drain, so it may not emit declared events",
  "not-running": "This automation's active version is not running, so it may not emit declared events",
};

/**
 * Validate a single event name (which may contain a small path). Each segment
 * must be a safe topic segment so a caller cannot escape the reserved namespace
 * or inject MQTT wildcards (Req 6.5).
 */
export function isValidEventName(name: unknown): name is string {
  if (typeof name !== "string") return false;
  if (name.length < 1 || name.length > 128) return false;
  if (name.startsWith("/") || name.endsWith("/")) return false;
  const segments = name.split("/");
  for (const seg of segments) {
    if (seg.length === 0) return false; // empty segment (e.g. "a//b" or leading/trailing)
    if (seg === "." || seg === "..") return false; // traversal-like
    if (!/^[A-Za-z0-9_.-]+$/.test(seg)) return false; // no +, #, NUL, spaces, etc.
  }
  return true;
}

export interface AutomationEventServiceDeps {
  mqttService: MqttService;
  logger: Logger;
  /** Override the reserved namespace (defaults to {@link RESERVED_EVENT_NAMESPACE}). */
  namespace?: string;
  /** Override the maximum causal depth (defaults to {@link MAX_EVENT_DEPTH}). */
  maxDepth?: number;
  /**
   * Eligibility for declared events (F3-E1). Absent (a test composition): any execution
   * of the generation it started on may emit them.
   */
  emissionEligibility?: EmissionEligibilityCheck;
}

/**
 * Emits constrained domain events for automations. The source rule id is taken
 * from the trusted active execution context, never from the caller, so the
 * topic's `<sourceRuleId>` segment cannot be spoofed by user script.
 */
export class AutomationEventService {
  private readonly mqttService: MqttService;
  private readonly logger: Logger;
  private readonly namespace: string;
  private readonly maxDepth: number;
  private readonly emissionEligibility?: EmissionEligibilityCheck;

  constructor(deps: AutomationEventServiceDeps) {
    this.mqttService = deps.mqttService;
    this.logger = deps.logger;
    this.namespace = deps.namespace ?? RESERVED_EVENT_NAMESPACE;
    this.maxDepth = deps.maxDepth ?? MAX_EVENT_DEPTH;
    this.emissionEligibility = deps.emissionEligibility;
  }

  /**
   * Emit an automation event. Resolves the source rule and causal context from
   * the active execution context (host-derived), enforces the bounded causal
   * depth, and publishes a versioned envelope to the reserved namespace.
   *
   * Never throws into user script; returns a truthful result about local MQTT
   * publish acceptance only (it can never claim delivery to another automation).
   */
  emit(eventName: unknown, payload: unknown): AutomationEventEmitResult {
    const ctx = currentExecutionContext();
    const ruleId = ctx?.automationId;
    if (!ruleId) {
      this.logger.warn("events.emit called outside an automation execution context; refused");
      return { published: false, reason: "no-context", error: "No active automation execution context" };
    }

    if (!isValidEventName(eventName)) {
      this.logger.warn({ ruleId }, "events.emit refused: invalid event name");
      return { published: false, reason: "invalid-name", error: "Invalid event name" };
    }

    // F3-E1: the contracts of the generation this execution started on, never a newer
    // one's. A project without contracts/events.json keeps the legacy behaviour.
    const contracts = ctx.eventContracts;
    const declaredEvent = contracts?.publishes.get(eventName);
    const declared = declaredEvent ? { declared: true as const, contract: { name: declaredEvent.name, version: declaredEvent.version } } : {};
    if (contracts && !declaredEvent && contracts.strict) {
      this.logger.warn({ ruleId, name: eventName }, "events.emit refused: the event is not declared in contracts/events.json");
      return { published: false, reason: "undeclared", error: `"${eventName}" is not declared in contracts/events.json` };
    }

    // Bounded causal depth (Req 6.15, 6.16). The trigger's depth + 1 is this
    // event's depth; refuse before publishing when the ceiling is reached.
    const parentDepth = ctx?.triggerMeta?.depth ?? 0;
    const depth = parentDepth + 1;
    if (depth > this.maxDepth) {
      this.logger.warn(
        { ruleId, depth, maxDepth: this.maxDepth },
        "events.emit refused: maximum automation-event causal depth reached",
      );
      return { published: false, reason: "depth", error: "Maximum automation-event depth reached", ...declared };
    }

    if (declaredEvent) {
      // Only the active, running generation may emit under its contracts (ADR-0029).
      const run = {
        ...(ctx.deploymentGeneration !== undefined ? { generation: ctx.deploymentGeneration } : {}),
        ...(ctx.activationId !== undefined ? { activationId: ctx.activationId } : {}),
      };
      const eligible = this.emissionEligibility?.(ruleId, run) ?? { ok: true as const };
      if (!eligible.ok) {
        this.logger.warn({ ruleId, name: eventName, generation: ctx.deploymentGeneration, activationId: ctx.activationId, reason: eligible.reason }, "events.emit refused: this run may not emit declared events");
        return { published: false, reason: eligible.reason, error: INELIGIBLE[eligible.reason], ...declared };
      }
      // The payload is checked as consumers receive it: after its JSON round trip.
      let json: string;
      try {
        json = JSON.stringify(payload ?? null);
      } catch {
        return { published: false, reason: "not-serializable", error: "Payload is not JSON-serializable", ...declared };
      }
      const bytes = Buffer.byteLength(json, "utf8");
      if (bytes > MAX_DECLARED_PAYLOAD_BYTES) {
        this.logger.warn({ ruleId, name: eventName, bytes }, "events.emit refused: declared payload too large");
        return { published: false, reason: "payload-too-large", error: `The payload is ${bytes} bytes; a declared event allows ${MAX_DECLARED_PAYLOAD_BYTES}`, ...declared };
      }
      const value = JSON.parse(json) as unknown;
      if (!declaredEvent.validate(value)) {
        this.logger.warn({ ruleId, name: eventName, version: declaredEvent.version }, "events.emit refused: payload does not match the declared schema");
        return { published: false, reason: "invalid-payload", error: `The payload does not match ${declaredEvent.name} version ${declaredEvent.version} in contracts/events.json`, ...declared };
      }
      payload = value;
    }

    const meta = newEventMetadata(
      { kind: "automation", id: ruleId },
      {
        ...(ctx?.triggerMeta?.eventId ? { causationId: ctx.triggerMeta.eventId } : {}),
        ruleId,
        ...(ctx?.executionId ? { executionId: ctx.executionId } : {}),
        ...(ctx?.triggerMeta?.traceId ? { traceId: ctx.triggerMeta.traceId } : {}),
        depth,
      },
    );

    const envelope: AutomationEventEnvelopeV1 = {
      schema: AUTOMATION_EVENT_SCHEMA,
      name: eventName,
      payload,
      meta,
    };

    let serialized: string;
    try {
      serialized = JSON.stringify(envelope);
    } catch {
      this.logger.warn({ ruleId }, "events.emit refused: payload is not JSON-serializable");
      return { published: false, reason: "not-serializable", error: "Payload is not JSON-serializable", ...declared };
    }
    // UTF-8 bytes, as the broker carries them (F3-T6): string length counts UTF-16 code
    // units, which let a non-ASCII envelope reach nearly three times the limit.
    const bytes = Buffer.byteLength(serialized, "utf8");
    if (bytes > MAX_ENVELOPE_BYTES) {
      this.logger.warn({ ruleId, bytes }, "events.emit refused: envelope too large");
      return { published: false, reason: "too-large", error: "Automation event too large", ...declared };
    }

    // Aeolus owns the <sourceRuleId> topic segment; the caller supplies only the
    // event name (already validated). This cannot escape the reserved namespace.
    const topic = `${this.namespace}/${ruleId}/${eventName}`;

    try {
      this.mqttService.publish(topic, serialized);
      return { published: true, eventId: meta.eventId, topic, ...declared };
    } catch (err) {
      this.logger.error(
        { ruleId, topic, error: (err as Error).message },
        "events.emit failed to publish to the broker",
      );
      return { published: false, reason: "broker", eventId: meta.eventId, topic, error: (err as Error).message, ...declared };
    }
  }
}

/**
 * Parse and validate a raw message on the reserved namespace into an envelope,
 * or return undefined when it is not a well-formed automation event. Used by the
 * MQTT ingestion path; a malformed envelope is ignored (no device, no trigger).
 */
export function parseAutomationEventEnvelope(raw: string): AutomationEventEnvelopeV1 | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (typeof parsed !== "object" || parsed === null) return undefined;
  const obj = parsed as Record<string, unknown>;
  if (obj.schema !== AUTOMATION_EVENT_SCHEMA) return undefined;
  if (!isValidEventName(obj.name)) return undefined;
  const meta = obj.meta;
  if (typeof meta !== "object" || meta === null) return undefined;
  const m = meta as Record<string, unknown>;
  if (typeof m.eventId !== "string" || typeof m.timestamp !== "number") return undefined;
  return {
    schema: AUTOMATION_EVENT_SCHEMA,
    name: obj.name,
    payload: obj.payload,
    meta: meta as EventMetadata,
  };
}
