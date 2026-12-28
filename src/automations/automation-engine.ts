// src/automations/automation-engine.ts — Rule evaluation engine

import type { EventEmitter } from "node:events";
import { randomUUID } from "node:crypto";
import {
  DEVICE_STATE_CHANGE,
  AUTOMATION_FIRED,
  AUTOMATION_RULE_REGISTERED,
  AUTOMATION_RULE_UNREGISTERED,
  AUTOMATION_EVENT,
  SHARED_STATE_CHANGE,
} from "../core/event-bus.js";
import { isServiceTrigger } from "../core/event-metadata.js";
import type { NormalizedEvent, EventContext, EventSourceKind, Rule, TrustedEventDelivery } from "../core/types.js";
import type { SharedStateChange, SharedStateSource } from "../shared-state/shared-state-types.js";
import { sharedStatePath } from "../shared-state/shared-state-store.js";
import { MAX_EVENT_DEPTH, type AutomationEventEnvelopeV1 } from "./automation-event-service.js";
import type { Sandbox, SandboxContext, SandboxExecutionResult } from "./sandbox.js";
import type { CommandService } from "./command-service.js";
import type { AutomationScopeResolver } from "./automation-scope-resolver.js";
import type { ExecutionLog } from "./execution-log.js";
import { ExecutionRecorder, type ExecutionRecordRule } from "./execution-recorder.js";
import { CommandResultCollector } from "./command-result-collector.js";
import { runInExecutionContext, type TriggerOrigin, type TrustedEventContext } from "./execution-context.js";
import { assembleExecutionResult, type LogicOutcome } from "./execution-result.js";
import type { AutomationExecutionResult, CommandResult } from "./execution-types.js";
import { RuleRegistry } from "./rule-registry.js";
import { CronTimerManager } from "./cron-timer-manager.js";
import { ExecutionGate, type AdmitResult, type GateConfig, type IdleResult } from "./execution-gate.js";
import logger from "../logger.js";

// Connector predicates can throw any JavaScript value. Even a failed error
// description must not interrupt dispatch to later rules or bus listeners.
function conditionMatches(
  rule: Rule, context: EventContext, source: "device" | "automation event" | "Shared State change",
): boolean {
  const topic = context.topic;
  try {
    return !rule.condition || rule.condition(context);
  } catch (err) {
    let error = "Condition failed";
    try {
      const message = err instanceof Error ? err.message : undefined;
      if (typeof message === "string") error = message;
    } catch {
      // A connector-supplied error can have a throwing message getter.
    }
    const origin = source === "Shared State change" ? { path: topic } : { topic };
    const message = source === "device" ? "Rule condition threw error" : `Rule condition threw error on ${source}`;
    logger.error({ ruleId: rule.id, ...origin, error }, message);
    return false;
  }
}

/** Optional dependencies for script/form rule execution (unified-command-boundary Req 4–8). */
export interface AutomationEngineDeps {
  sandbox?: Sandbox;
  /** The single physical-command boundary (Req 1.6). */
  commandService?: CommandService;
  /**
   * Resolves an automation's authoring scope so device-event triggers can be
   * admitted scope-aware. When present, a scoped automation is only triggered by
   * (and only receives the state of) device events for devices its owning tab
   * exposes; an unrestricted automation is triggered by any matching event. When
   * absent, no admission filtering is applied (legacy/test wiring).
   */
  scopeResolver?: AutomationScopeResolver;
  /** The single Execution_Owner that records history/metrics/completion/audit (Req 8). */
  executionRecorder?: ExecutionRecorder;
  /** Per-execution Command_Result sink, keyed by executionId (Req 4.3, 5.1, 5.3). */
  collector?: CommandResultCollector;
  /**
   * @deprecated Legacy convenience. When `executionRecorder` is not supplied but
   * `executionLog` is, the engine builds a default {@link ExecutionRecorder}
   * around it so existing wiring keeps working. Composition (task 6.7) passes an
   * explicit `executionRecorder` instead.
   */
  executionLog?: ExecutionLog;
  /** Concurrency gate configuration. Partial — omitted fields use defaults. */
  gateConfig?: Partial<GateConfig>;
}

/**
 * Map a Shared State write's source onto the provenance envelope every
 * EventContext carries.
 *
 * The two vocabularies overlap but are not identical: Shared State says `api`
 * where event provenance says `rest`. Translating rather than widening
 * `EventSourceKind` keeps one meaning per value, and the untranslated
 * `SharedStateSource` stays available verbatim on `meta.sharedState.source`.
 */
function sharedStateEventSource(source: SharedStateSource): {
  kind: EventSourceKind;
  id?: string;
} {
  switch (source.kind) {
    case "automation":
      return { kind: "automation", id: source.id };
    case "api":
      return { kind: "rest", ...(source.userId ? { id: source.userId } : {}) };
    case "system":
      return { kind: "system", id: source.id };
    default: {
      // Unreachable: the switch covers every `SharedStateSource` kind. Assigning to
      // `never` makes adding a kind without a translation a compile error rather
      // than a silently untranslated provenance envelope.
      const unhandled: never = source;
      throw new Error(`Unhandled Shared State source: ${JSON.stringify(unhandled)}`);
    }
  }
}

/** Runtime guard: is the value a Command_Result (has a boolean `success`)? */
function isCommandResult(value: unknown): value is CommandResult {
  return (
    typeof value === "object" &&
    value !== null &&
    typeof (value as { success?: unknown }).success === "boolean"
  );
}

export class AutomationEngine {
  private registry: RuleRegistry;
  private eventBus: EventEmitter;
  private sandbox?: Sandbox;
  private commandService?: CommandService;
  private scopeResolver?: AutomationScopeResolver;
  private executionRecorder?: ExecutionRecorder;
  private collector: CommandResultCollector;
  private cronTimerManager: CronTimerManager;
  private gate: ExecutionGate;

  // EventEmitter can still invoke a detached listener from an emission already in progress.
  private readonly onDeviceState = (event: NormalizedEvent) => {
    if (!this.gate.stopped) this.evaluate(event);
  };
  private readonly onAutomationEvent = (event: { topic: string; envelope: AutomationEventEnvelopeV1 }) => {
    if (!this.gate.stopped) this.evaluateAutomationEvent(event.topic, event.envelope);
  };
  private readonly onSharedState = (change: SharedStateChange) => {
    if (!this.gate.stopped) this.evaluateSharedStateChange(change);
  };

  constructor(eventBus: EventEmitter, deps?: AutomationEngineDeps) {
    this.registry = new RuleRegistry();
    this.eventBus = eventBus;
    this.sandbox = deps?.sandbox;
    this.commandService = deps?.commandService;
    this.scopeResolver = deps?.scopeResolver;
    this.collector = deps?.collector ?? new CommandResultCollector();

    if (deps?.executionRecorder) {
      this.executionRecorder = deps.executionRecorder;
    } else if (deps?.executionLog) {
      // Legacy path — build a default Execution_Owner around the provided log.
      this.executionRecorder = new ExecutionRecorder({
        eventBus,
        executionLog: deps.executionLog,
        logger,
      });
    }

    this.gate = new ExecutionGate(deps?.gateConfig, {
      onError: (ruleId) => {
        logger.error({ ruleId }, "Unexpected error checking or executing an automation request");
      },
      onDrop: (ruleId, deviceId, topic) => {
        logger.warn({ ruleId, deviceId, topic }, "Execution gate: request dropped (queue full)");
      },
      onSuppress: (ruleId, deviceId, topic) => {
        logger.debug({ ruleId, deviceId, topic }, "Execution gate: request suppressed (duplicate)");
      },
      onSupersede: (ruleId, deviceId, topic) => {
        logger.info({ ruleId, deviceId, topic }, this.gate.stopped
          ? "Execution gate: queued request cancelled during shutdown"
          : "Execution gate: queued request dropped; the automation's source was replaced, disabled or deleted");
      },
    });

    this.cronTimerManager = new CronTimerManager();
    this.eventBus.on(DEVICE_STATE_CHANGE, this.onDeviceState);
    // Automation Events are domain messages, not device state — they trigger
    // topic-matching rules WITHOUT the device-scope admission gate (Req 6.10,
    // 6.11), and never carry a hidden device id.
    this.eventBus.on(AUTOMATION_EVENT, this.onAutomationEvent);
    // A durable Shared State value changed (ADR-0016). Internal, latest-value
    // semantics: only `shared-state` rules see it, and pending work per
    // bucket/key is coalesced keep-latest.
    this.eventBus.on(SHARED_STATE_CHANGE, this.onSharedState);
  }

  /** Register a rule */
  register(rule: Rule): void {
    if (this.gate.stopped) return;
    this.cronTimerManager.stop(rule.id);
    this.registry.register(rule);

    // Emit rule registered event for MetricsService
    this.eventBus.emit(AUTOMATION_RULE_REGISTERED, { ruleId: rule.id, ruleName: rule.name || "Unnamed Rule" });

    // Registration listeners can synchronously dispose the engine or replace the rule.
    if (!this.gate.stopped && this.isCurrent(rule) && rule.triggerType === "cron" && rule.cronExpression) {
      const started = this.cronTimerManager.start(rule.id, rule.cronExpression, () => {
        const context: EventContext = {
          topic: `cron/${rule.name || rule.id}`,
          deviceId: rule.id,
          state: { ruleId: rule.id, cronExpression: rule.cronExpression, firedAt: Date.now() },
          timestamp: Date.now(),
        };
        const result = this.gate.submit({
          ruleId: rule.id,
          deviceId: context.deviceId,
          topic: context.topic,
          execute: () => this.executeRule(rule, context, { provenance: "host", path: "cron" }),
          isCurrent: () => this.isCurrent(rule),
        });
        if (result.status === "dropped" || result.status === "suppressed") {
          logger.debug({ ruleId: rule.id, status: result.status }, "Execution gate: rule not admitted");
        }
      });
      if (started) {
        logger.debug({ ruleId: rule.id, cronExpression: rule.cronExpression }, "Cron timer started for rule");
      }
    }

    logger.debug({ ruleId: rule.id, topic: rule.topic, name: rule.name }, "Rule registered");
  }

  /**
   * Remove a rule: stop its timer, and drop its queued requests (F2-D2), which were
   * submitted for the source being removed. Running executions finish on their own
   * source; nothing is cancelled and nothing is replayed.
   */
  unregister(ruleId: string): void {
    const registered = this.registry.getRule(ruleId) !== undefined;
    this.cronTimerManager.stop(ruleId);
    this.registry.unregister(ruleId);
    this.gate.purge(ruleId);
    // Announced only for a rule that was registered: reconciliation unregisters before
    // every registration, and listeners such as metrics count these events.
    if (registered) this.eventBus.emit(AUTOMATION_RULE_UNREGISTERED, { ruleId });
  }

  /** Whether this exact rule object is the one registered now. */
  private isCurrent(rule: Rule): boolean {
    return this.registry.getRule(rule.id) === rule;
  }

  /** Whether the rule has a running cron timer. */
  hasCronTimer(ruleId: string): boolean {
    return this.cronTimerManager.has(ruleId);
  }

  /** Executions of the rule running now. */
  runningCount(ruleId: string): number {
    return this.gate.activeCount(ruleId);
  }

  /** Resolve when the rule has no running execution, or after `timeoutMs`. Never rejects. */
  waitForIdle(ruleId: string, timeoutMs: number): Promise<IdleResult> {
    return this.gate.waitForIdle(ruleId, timeoutMs);
  }

  /** List all rules */
  listRules(): Rule[] {
    return this.registry.listRules();
  }

  /** Get a rule by ID */
  getRule(id: string): Rule | undefined {
    return this.registry.getRule(id);
  }

  /**
   * Manually fire a rule by ID, resolving with the eventual
   * {@link AutomationExecutionResult} once the execution reaches an outcome
   * (Req 7.1). Routes script rules through the sandbox.
   *
   * The request still goes through the execution gate for resource protection.
   * If the gate drops or suppresses the request, a failure result is returned
   * immediately rather than throwing.
   */
  async fire(ruleId: string, given: EventContext): Promise<AutomationExecutionResult> {
    const rule = this.registry.getRule(ruleId);
    if (!rule) throw new Error(`Rule ${ruleId} not found`);
    // Only the trusted dispatcher sets `context.event` (F3-E2-C3): a fire never carries one.
    const { event: _notTrusted, ...context } = given;

    // Use a deferred so we can await the thunk's result regardless of whether
    // the gate admits immediately or promotes from queue later.
    let resolve!: (result: AutomationExecutionResult) => void;
    const resultPromise = new Promise<AutomationExecutionResult>((r) => { resolve = r; });

    const executionId = randomUUID();
    const gateResult = this.gate.submit({
      ruleId: rule.id,
      deviceId: context.deviceId,
      topic: context.topic,
      onError: () => resolve({
        executionId,
        success: false,
        commandResults: [],
        failureReason: "Automation outcome unavailable. Check device state before retrying.",
      }),
      execute: async () => {
        const result = await this.executeRule(rule, context, { provenance: "host", path: "fire" }, undefined, executionId);
        resolve(result);
      },
      isCurrent: () => this.isCurrent(rule),
      onSuperseded: () => resolve({
        executionId: "",
        success: false,
        commandResults: [],
        failureReason: this.gate.stopped
          ? "Automation engine stopped before this run started"
          : "Superseded: the automation's source was replaced, disabled or deleted before this run started",
      }),
    });

    if (gateResult.status === "admitted" || gateResult.status === "queued") {
      return resultPromise;
    }

    // Dropped or suppressed — return a failure result immediately.
    return {
      executionId: "",
      success: false,
      commandResults: [],
      failureReason: gateResult.status !== "dropped"
        ? "Execution gate: suppressed (duplicate)"
        : gateResult.reason === "stopped"
          ? "Automation engine stopped before this run started"
          : "Execution gate: dropped (queue full)",
    };
  }

  /** Get rule count */
  get ruleCount(): number {
    return this.registry.size;
  }

  /** Current execution gate utilization for health/metrics (Req 4.1). */
  get gateStats() {
    return this.gate.stats();
  }

  /** Permanently stop new and queued work. In-flight actions keep their execution context. */
  dispose(): void {
    this.gate.stop();
    this.eventBus.off(DEVICE_STATE_CHANGE, this.onDeviceState);
    this.eventBus.off(AUTOMATION_EVENT, this.onAutomationEvent);
    this.eventBus.off(SHARED_STATE_CHANGE, this.onSharedState);
    this.cronTimerManager.stopAll();
  }

  /** Evaluate all matching rules for an event */
  private evaluate(event: NormalizedEvent): void {
    const origin = deviceEventOrigin(event);
    const context: EventContext = {
      topic: event.topic,
      deviceId: event.deviceId,
      state: event.state,
      timestamp: event.timestamp,
      ...(event.meta ? { meta: event.meta } : {}),
    };

    const rules = this.registry.listRules();

    for (const rule of rules) {
      // A `shared-state` rule watches an internal `<bucket>/<key>` path, not a
      // broker topic. Without this, an MQTT publish on `bunker-summary/power`
      // would impersonate a Shared State write and drive the overview from
      // whatever a device chose to send.
      if (!this.wakesOnTopics(rule)) continue;
      if (!this.topicMatches(rule.topic, event.topic)) continue;

      // Scope-aware event admission (audit Critical 2): a scoped automation is
      // only triggered by device events for devices its owning tab exposes, so
      // out-of-scope device state never reaches its condition or Logic. This runs
      // BEFORE the condition so the condition never observes a hidden device.
      if (!this.admitDeviceEvent(rule.id, event)) continue;

      if (!conditionMatches(rule, context, "device")) continue;

      // Each matching rule runs as its own Automation_Execution. Executions are
      // not awaited here so concurrent rules interleave; each is correlated by
      // its own executionId (Req 6.7).
      const result = this.gate.submit({
        ruleId: rule.id,
        deviceId: context.deviceId,
        topic: context.topic,
        // Device state is a level, not a discrete occurrence. While one
        // execution is active keep only the newest pending state for this
        // rule/source pair. Automation Events intentionally omit this key.
        coalesceKey: `${rule.id}:${context.deviceId}:${context.topic}`,
        execute: () => this.executeRule(rule, context, origin),
        isCurrent: () => this.isCurrent(rule),
      });
      if (result.status === "dropped" || result.status === "suppressed") {
        logger.debug({ ruleId: rule.id, status: result.status }, "Execution gate: rule not admitted");
      }
    }
  }

  /**
   * Evaluate rules against an Automation Event (Req 6.10-6.12). Unlike device
   * state, this bypasses the device-scope admission gate (an automation event is
   * not a hidden device-state event, Req 6.11) and carries no device id. The
   * receiving rule gets the user payload as `state` plus the event metadata.
   */
  private evaluateAutomationEvent(topic: string, envelope: AutomationEventEnvelopeV1): void {
    // Normalize a primitive payload so EventContext.state stays a record.
    const payload = envelope.payload;
    const state: Record<string, unknown> =
      typeof payload === "object" && payload !== null && !Array.isArray(payload)
        ? (payload as Record<string, unknown>)
        : { value: payload };

    const context: EventContext = {
      topic,
      deviceId: "", // non-device event; never claim the source rule is a device
      state,
      timestamp: envelope.meta.timestamp,
      meta: envelope.meta,
    };

    for (const rule of this.registry.listRules()) {
      // Same partitioning as the device-state path: an Automation Event must not
      // be able to masquerade as a Shared State change.
      if (!this.wakesOnTopics(rule)) continue;
      if (!this.topicMatches(rule.topic, topic)) continue;
      // NOTE: no admitDeviceEvent() here — automation events are not gated by the
      // device-scope admission check (Req 6.11).
      if (!conditionMatches(rule, context, "automation event")) continue;
      const result = this.gate.submit({
        ruleId: rule.id,
        // Each Automation Event is a discrete occurrence. Use its event id only
        // for gate identity so two events on the same topic are never mistaken
        // for duplicate state. The EventContext itself remains non-device data.
        deviceId: envelope.meta.eventId,
        topic: context.topic,
        // A broker message: whatever it claims, the host cannot verify it (F3-E2-C3).
        execute: () => this.executeRule(rule, context, { provenance: "mqtt", path: "broker-event" }),
        isCurrent: () => this.isCurrent(rule),
      });
      if (result.status === "dropped" || result.status === "suppressed") {
        logger.debug({ ruleId: rule.id, status: result.status }, "Execution gate: rule not admitted");
      }
    }
  }

  /**
   * Evaluate `shared-state` rules against a durable Shared State change
   * (ADR-0016).
   *
   * Three things distinguish this from the device-state and Automation Event
   * paths:
   *
   * 1. **Only `shared-state` rules are eligible.** Shared State is internal, and
   *    its `<bucket>/<key>` path is not a broker topic. An `mqtt` rule whose
   *    pattern happens to match must not fire, or the two namespaces would be
   *    interchangeable.
   * 2. **The context does not impersonate a device.** `deviceId` is empty and the
   *    bucket/key are named in `meta.sharedState`, rather than inventing a device
   *    id that no registry would recognise.
   * 3. **Keep-latest coalescing per bucket/key.** A Shared State change is a
   *    level, not an occurrence: while a consumer is busy, intermediate values for
   *    the SAME key may be replaced, because the durable store already holds the
   *    newest one. Different keys stay independent.
   */
  private evaluateSharedStateChange(change: SharedStateChange): void {
    const path = sharedStatePath(change.bucket, change.key);

    // Causal-depth protection. A `shared-state` rule that writes Shared State can
    // wake itself or a peer, so an unbounded chain would run forever. The ceiling
    // is shared with Automation Events so one causal budget covers a mixed chain.
    const depth = change.depth ?? 0;
    if (depth > MAX_EVENT_DEPTH) {
      logger.warn(
        { bucket: change.bucket, key: change.key, depth, maxDepth: MAX_EVENT_DEPTH },
        "Shared State change not dispatched: maximum causal depth reached",
      );
      return;
    }

    // A primitive is wrapped so `context.state` stays a record, matching the
    // convention the Automation Event path already uses. A deletion carries no
    // value at all — `meta.sharedState.deleted` is how an author learns that,
    // because `null` is a legitimate stored value.
    const value = change.value;
    const state: Record<string, unknown> =
      typeof value === "object" && value !== null && !Array.isArray(value)
        ? (value as Record<string, unknown>)
        : { value };

    const context: EventContext = {
      topic: path,
      // Not a device. Fabricating an id here would make a Shared State trigger
      // indistinguishable from device state inside authored Logic.
      deviceId: "",
      state,
      timestamp: change.timestamp,
      meta: {
        eventId: randomUUID(),
        timestamp: change.timestamp,
        source: sharedStateEventSource(change.source),
        ...(change.traceId ? { traceId: change.traceId } : {}),
        ...(change.causationId ? { causationId: change.causationId } : {}),
        depth,
        sharedState: {
          bucket: change.bucket,
          key: change.key,
          deleted: change.deleted,
          source: change.source,
        },
      },
    };

    for (const rule of this.registry.listRules()) {
      if (rule.triggerType !== "shared-state") continue;
      if (!this.topicMatches(rule.topic, path)) continue;

      // The existing trust boundary: global Shared State is unrestricted /
      // admin-authored territory until there is an explicit bucket ownership
      // model. A scoped automation cannot READ Shared State through the sandbox,
      // so waking it with a Shared State value in its context would hand it the
      // very data that boundary withholds.
      if (!this.admitSharedStateChange(rule.id)) continue;

      if (!conditionMatches(rule, context, "Shared State change")) continue;

      const result = this.gate.submit({
        ruleId: rule.id,
        // The gate's own dedup key is built from ruleId:deviceId:topic. Passing the
        // path as `deviceId` keeps two different keys of the same bucket from
        // sharing a dedup identity and suppressing one another as "duplicates".
        deviceId: path,
        topic: context.topic,
        // Stable per consumer and per key, and deliberately NOT derived from the
        // change's event id: a unique id per change would make every change its
        // own coalescing group, which is the same as no coalescing at all.
        coalesceKey: `shared-state:${rule.id}:${change.bucket}:${change.key}`,
        execute: () => this.executeRule(rule, context, { provenance: "host", path: "shared-state" }),
        isCurrent: () => this.isCurrent(rule),
      });
      if (result.status === "dropped" || result.status === "suppressed") {
        logger.debug({ ruleId: rule.id, path, status: result.status }, "Execution gate: rule not admitted");
      }
    }
  }

  /**
   * Whether a rule is woken by topic-matched transport (device state, Automation
   * Events) as opposed to an internal Shared State path.
   *
   * `cron` and `none` rules carry no usable pattern and never matched anyway;
   * `shared-state` rules carry one that must not be matched against a topic.
   */
  private wakesOnTopics(rule: Rule): boolean {
    // An `events` rule is woken only by a trusted dispatch (F3-E2-C3), never by a topic.
    return rule.triggerType !== "shared-state" && rule.triggerType !== "events";
  }

  /**
   * Admit a Shared State change to a rule, respecting the Shared State trust
   * boundary. Mirrors {@link admitDeviceEvent}: with no resolver wired (legacy /
   * test composition) nothing is filtered.
   */
  private admitSharedStateChange(ruleId: string): boolean {
    if (!this.scopeResolver) return true;
    return this.scopeResolver.resolve(ruleId).kind === "unrestricted";
  }

  /** Route a rule to the script or form execution path under one execution ID. */
  private executeRule(
    rule: Rule, context: EventContext, origin: TriggerOrigin, trusted?: TrustedEventContext, executionId = randomUUID(),
  ): Promise<AutomationExecutionResult> {
    const compiledJs = rule.compiled_js;
    if (compiledJs && this.sandbox) {
      return this.executeScriptRule(rule, compiledJs, context, origin, executionId, trusted);
    }
    return this.executeDirectRule(rule, context, origin, executionId, trusted);
  }

  /**
   * The trusted dispatcher's one entry point (F3-E2-C3, application-events §8). Submits a
   * declared event to an approved subscriber's own gate queue as a discrete occurrence.
   * `isCurrent` is checked again when it leaves the queue, beside this rule object still
   * being the registered one. Nothing on a broker or REST path calls this.
   */
  submitTrustedDelivery(
    rule: Rule,
    delivery: Omit<TrustedEventDelivery, "receivedAt">,
    trusted: TrustedEventContext,
    hooks: { isCurrent: () => boolean; onStart: () => void; onSuperseded: () => void },
  ): AdmitResult {
    const payload = delivery.payload;
    const state: Record<string, unknown> =
      typeof payload === "object" && payload !== null && !Array.isArray(payload) ? (payload as Record<string, unknown>) : { value: payload };
    const topic = `events/${delivery.alias}`;
    return this.gate.submit({
      ruleId: rule.id,
      // An occurrence: unique per subscription and event, never coalesced.
      deviceId: `events:${trusted.subscriptionId}:${delivery.eventId}`,
      topic,
      execute: () => {
        hooks.onStart();
        const context: EventContext = {
          topic,
          deviceId: "",
          state,
          timestamp: delivery.emittedAt,
          meta: {
            eventId: delivery.eventId,
            timestamp: delivery.emittedAt,
            source: { kind: "automation", id: delivery.producer.automationId },
            ...(delivery.causationId ? { causationId: delivery.causationId } : {}),
            traceId: delivery.traceId,
            depth: delivery.depth,
          },
          event: { ...delivery, receivedAt: Date.now() },
        };
        return this.executeRule(rule, context, { provenance: "host", path: "trusted-event" }, trusted);
      },
      isCurrent: () => this.isCurrent(rule) && hooks.isCurrent(),
      onSuperseded: hooks.onSuperseded,
      // The dispatcher counts a full queue as `queue_full` and warns once a minute; a line
      // per dropped delivery would be up to 32 per emit (F3-E2-C4).
      reportsOwnDrops: true,
    });
  }

  /**
   * Execute a script rule through the Sandbox. Establishes the executionId on
   * the collector's AsyncLocalStorage so sandbox-issued Command_Results are
   * attributed to this execution, then combines the sandbox outcome with the
   * collected Command_Results into a single {@link AutomationExecutionResult}
   * (Req 5.3, 5.4).
   *
   * Callbacks reserve receipt positions at issue time. Closing the collector
   * snapshots the settled receipts and seals outstanding positions, even if a
   * device finishes after the sandbox's completion budget expires.
   */
  private async executeScriptRule(
    rule: Rule,
    compiledJs: string,
    context: EventContext,
    origin: TriggerOrigin,
    executionId: string,
    trusted?: TrustedEventContext,
  ): Promise<AutomationExecutionResult> {
    const start = Date.now();

    // Exactly one "started" signal, emitted synchronously before any await so it
    // always precedes AUTOMATION_COMPLETED for this execution (Req 6.1, 6.6).
    this.emitFired(rule, context, executionId);
    this.collector.open(executionId);

    const sandboxContext: SandboxContext = {
      topic: context.topic,
      deviceId: context.deviceId,
      state: context.state,
      timestamp: context.timestamp,
      ...(context.meta ? { meta: context.meta } : {}),
      ...(context.event ? { event: context.event } : {}),
    };

    // Sandbox.execute() resolves for every outcome and never rejects. Run inside
    // both the collector ALS (for pushCurrent) and the narrow execution context
    // (so commands/events issued during this execution carry executionId and the
    // triggering causation, phase-1 Req 5.6, 5.7).
    const sandboxResult: SandboxExecutionResult = await runInExecutionContext(
      {
        executionId,
        ...(context.meta?.eventId ? { causationId: context.meta.eventId } : {}),
        automationId: rule.id,
        ...(context.meta ? { triggerMeta: context.meta } : {}),
        ...(context.topic ? { triggerTopic: context.topic } : {}),
        ...(rule.deploymentGeneration !== undefined ? { deploymentGeneration: rule.deploymentGeneration } : {}),
        ...(rule.eventContracts ? { eventContracts: rule.eventContracts } : {}),
        ...(rule.activationId !== undefined ? { activationId: rule.activationId } : {}),
        triggerOrigin: origin,
        ...(trusted ? { trustedEvent: trusted } : {}),
      },
      async () => {
        try {
          return await this.collector.context.run(executionId, () =>
            this.sandbox!.execute(compiledJs, sandboxContext, rule.id),
          );
        } catch {
          // Even if a host implementation breaks the sandbox contract, close
          // the collector and retain receipts from commands already issued.
          return { success: false, error: "Sandbox outcome unavailable", reason: "unavailable" } as const;
        }
      },
    );

    const logic: LogicOutcome =
      sandboxResult?.success
        ? { ok: true }
        : {
            ok: false,
            completionTimedOut: sandboxResult?.completionTimedOut,
            error: sandboxResult ? sandboxResult.error : "Sandbox execution failed",
          };

    if (!logic.ok) {
      const reason = sandboxResult && !sandboxResult.success ? sandboxResult.reason : undefined;
      logger.error({ ruleId: rule.id, reason, error: logic.error }, "Script rule execution failed");
    }

    const commandResults = this.collector.close(executionId);
    const result = assembleExecutionResult(executionId, logic, commandResults);
    if (sandboxResult?.dataWriteFailed) result.dataWriteFailed = true;
    return this.record(rule, context, result, Date.now() - start);
  }

  /**
   * Execute a non-script rule (e.g. a form rule) directly, without the sandbox.
   * Awaits the action's returned Command_Result (form rules return one once
   * migrated), incorporates it into the {@link AutomationExecutionResult}, and
   * records the execution (Req 5.1, 5.2).
   */
  private async executeDirectRule(
    rule: Rule, context: EventContext, origin: TriggerOrigin, executionId: string, trusted?: TrustedEventContext,
  ): Promise<AutomationExecutionResult> {
    const start = Date.now();

    // Exactly one "started" signal, before any await (Req 6.1, 6.6). The
    // previous premature emission on the async path is removed.
    this.emitFired(rule, context, executionId);
    this.collector.open(executionId);

    let logic: LogicOutcome = { ok: true };
    try {
      // Run under the ALS context so any collector.pushCurrent() during the
      // action attributes to this execution. The action's return value is a
      // Command_Result for migrated form rules (task 6.3) and void otherwise.
      const returned = await runInExecutionContext(
        {
          executionId,
          ...(context.meta?.eventId ? { causationId: context.meta.eventId } : {}),
          automationId: rule.id,
          ...(context.meta ? { triggerMeta: context.meta } : {}),
          ...(context.topic ? { triggerTopic: context.topic } : {}),
          ...(rule.deploymentGeneration !== undefined ? { deploymentGeneration: rule.deploymentGeneration } : {}),
          ...(rule.eventContracts ? { eventContracts: rule.eventContracts } : {}),
          triggerOrigin: origin,
          ...(trusted ? { trustedEvent: trusted } : {}),
        },
        () =>
          this.collector.context.run(
            executionId,
            () => Promise.resolve(rule.action(context)) as Promise<unknown>,
          ),
      );
      if (isCommandResult(returned)) {
        this.collector.push(executionId, returned);
      }
    } catch (err) {
      logic = { ok: false, error: err instanceof Error ? err.message : "Rule action failed" };
      logger.error({ ruleId: rule.id, error: logic.error }, "Rule action failed");
    }

    const commandResults = this.collector.close(executionId);
    const result = assembleExecutionResult(executionId, logic, commandResults);
    return this.record(rule, context, result, Date.now() - start);
  }

  /** Emit exactly one AUTOMATION_FIRED ("started") for an execution (Req 6.1). */
  private emitFired(rule: Rule, context: EventContext, executionId: string): void {
    this.eventBus.emit(AUTOMATION_FIRED, {
      executionId,
      ruleId: rule.id,
      ruleName: rule.name || "Unnamed Rule",
      topic: context.topic,
      deviceId: context.deviceId,
      timestamp: Date.now(),
    });
  }

  /** Hand the assembled result to the single Execution_Owner (Req 8). */
  private record(
    rule: Rule,
    ctx: EventContext,
    result: AutomationExecutionResult,
    durationMs: number,
  ): AutomationExecutionResult {
    if (!this.executionRecorder) return result;
    const ruleType: ExecutionRecordRule["ruleType"] = rule.compiled_js ? "script" : "form";
    const recordRule: ExecutionRecordRule = {
      id: rule.id,
      ...(rule.name ? { name: rule.name } : {}),
      ruleType,
      triggerTopic: ctx.topic,
      ...(rule.deploymentGeneration !== undefined ? { deploymentGeneration: rule.deploymentGeneration } : {}),
    };
    return this.executionRecorder.record({ rule: recordRule, result, durationMs }) ?? result;
  }

  /**
   * Decide whether a device event may trigger a rule, honouring the rule's
   * authoring scope. Unrestricted rules (and all rules when no scope resolver is
   * wired) admit every matching event. A scoped rule admits a device event only
   * when the event's device is in its owning tab's exposed device set — so an
   * out-of-scope device event (including a `#`/broad subscription, a service
   * trigger with a synthetic device id, or a deleted-owner-tab empty scope)
   * never reaches the rule's condition or Logic (audit Critical 2).
   *
   * Non-device internal events (cron, manual fire) do not flow through
   * `evaluate()`, so this admission applies only to device state changes.
   */
  private admitDeviceEvent(ruleId: string, event: NormalizedEvent): boolean {
    if (!this.scopeResolver) return true;
    const scope = this.scopeResolver.resolve(ruleId);
    if (scope.kind === "unrestricted") return true;
    // A previously registered device may share the synthetic trigger's ID.
    return !isServiceTrigger(event) && scope.deviceIds.has(event.deviceId);
  }

  /** Check if a rule topic pattern matches an event topic */
  private topicMatches(pattern: string, topic: string): boolean {
    // Empty pattern means manual-only rule — never matches any event
    if (!pattern) return false;

    // Exact match
    if (pattern === topic) return true;

    // MQTT wildcard matching
    const patternParts = pattern.split("/");
    const topicParts = topic.split("/");

    for (let i = 0; i < patternParts.length; i++) {
      if (patternParts[i] === "#") return true; // Multi-level wildcard
      if (patternParts[i] === "+") continue; // Single-level wildcard
      if (i >= topicParts.length || patternParts[i] !== topicParts[i]) return false;
    }

    return patternParts.length === topicParts.length;
  }
}

/**
 * How a device state change arrived (F3-E2-C3, application-events §7.3). MQTT device state is a
 * broker claim (`mqtt`). A connector instance's own poll and the admin service-trigger route
 * are host paths (`host`): the host attests where the state came from, though not that the
 * outside world is as reported. Anything not positively a host path is treated as `mqtt`.
 */
function deviceEventOrigin(event: NormalizedEvent): TriggerOrigin {
  if (event.meta?.source?.kind === "mqtt-device" || event.integration === "mqtt") return { provenance: "mqtt", path: "device-state" };
  if (isServiceTrigger(event)) return { provenance: "host", path: "service-trigger" };
  if (event.connectorInstanceId) return { provenance: "host", path: "connector" };
  return { provenance: "mqtt", path: "device-state" };
}
