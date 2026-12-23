// src/automations/trusted-event-dispatcher.ts — host dispatch of declared events to approved
// subscriptions (F3-E2-C3, application-events §1, §8).
//
// The trusted path. It is called only by AutomationEventService.emit, for a declared event
// that already passed every emit check (eligibility of the producer's generation and
// activation, the payload against its contract, the trusted depth and the rate limits).
// Nothing subscribes it to the event bus or MQTT: no broker message, REST publish or
// sandbox `mqtt.publish` can reach it.
//
// For each approved subscription to (producer, event, version) it checks, in order:
//
//   1. machine access is not suspended and startup has enabled dispatch;
//   2. the approval's digest is the contract the producer emitted under;
//   3. the consumer is running, its registered rule uses the `events` trigger, and that
//      rule's contracts declare the alias for this event and version;
//   4. the consumer's gate queue accepts the delivery.
//
// A failed check is a counted drop with its reason, never an error to the producer. A
// delivery is checked again when it leaves the queue: the same rule object, the same
// approval id, and still no suspension. One that starts runs to the end.
import type { Database as DatabaseType } from "better-sqlite3";
import type { Rule, TrustedEventDelivery, TriggerProvenance } from "../core/types.js";
import type { AdmitResult } from "./execution-gate.js";
import type { DeclaredEvent } from "./event-contracts.js";
import type { TrustedEventContext } from "./execution-context.js";
import logger from "../logger.js";

export const DISPATCH_OUTCOMES = [
  "enqueued", "delivered", "suspended", "not_ready", "stale", "not_running", "not_events_trigger", "not_declared", "queue_full", "superseded",
] as const;
export type DispatchOutcome = (typeof DISPATCH_OUTCOMES)[number];
export type DropReason = Exclude<DispatchOutcome, "enqueued" | "delivered">;

export interface DispatchInput {
  producerAutomationId: string;
  producerGeneration?: number;
  event: DeclaredEvent;
  /** The validated JSON value: what every subscriber receives. */
  payload: unknown;
  eventId: string;
  emittedAt: number;
  traceId: string;
  depth: number;
  causationId?: string;
  cause: { provenance: TriggerProvenance; path: string };
}

export interface DispatchResult {
  /** Subscriptions whose delivery was scheduled (admitted or queued), not processed. */
  dispatched: number;
  /** Approved subscriptions refused at dispatch, each counted with its reason. */
  dropped: number;
}

export interface SubscriptionDiagnostics {
  delivered: number;
  dropped: Partial<Record<DropReason, number>>;
  lastDeliveryAt: number | null;
  lastDrop: { reason: DropReason; at: number } | null;
}

interface ApprovedRow {
  id: string;
  subscriber_automation_id: string;
  alias: string;
  event_name: string;
  event_version: number;
  approval_id: string;
  approved_digest: string;
}

export interface TrustedEventDispatcherDeps {
  db: DatabaseType;
  engine: {
    getRule(id: string): Rule | undefined;
    submitTrustedDelivery: (rule: Rule, delivery: Omit<TrustedEventDelivery, "receivedAt">, trusted: TrustedEventContext,
      hooks: { isCurrent: () => boolean; onStart: () => void; onSuperseded: () => void }) => AdmitResult;
  };
  /** The consumer's runtime state (the activation service). */
  consumerState: (automationId: string) => string | null;
  /** Machine access is suspended: trusted delivery is too (E2-1). Fail closed on error. */
  suspended: () => boolean;
  /** A journaled re-evaluation, scheduled after a digest mismatch (a backstop). */
  reevaluate?: () => void;
  /** Counters (Prometheus): one call per outcome. */
  count?: (outcome: DispatchOutcome) => void;
  now?: () => number;
}

export class TrustedEventDispatcher {
  private enabled = false;
  private reevaluationScheduled = false;
  private readonly stats = new Map<string, SubscriptionDiagnostics>();
  private readonly totals = new Map<DispatchOutcome, number>();
  private readonly now: () => number;
  private lastWarning = 0;

  constructor(private readonly deps: TrustedEventDispatcherDeps) {
    this.now = deps.now ?? Date.now;
  }

  /** Startup (§6a step 5): after the journal, reconciliation and registration. */
  enable(): void {
    this.enabled = true;
  }

  /** Counts per outcome since the process started. */
  outcomes(): Record<DispatchOutcome, number> {
    return Object.fromEntries(DISPATCH_OUTCOMES.map((o) => [o, this.totals.get(o) ?? 0])) as Record<DispatchOutcome, number>;
  }

  /** A subscription's delivery and drop counts since the process started. */
  diagnostics(subscriptionId: string): SubscriptionDiagnostics | null {
    return this.stats.get(subscriptionId) ?? null;
  }

  dispatch(input: DispatchInput): DispatchResult {
    const rows = this.deps.db.prepare(`SELECT id, subscriber_automation_id, alias, event_name, event_version, approval_id, approved_digest
      FROM project_event_subscriptions
      WHERE producer_automation_id = ? AND event_name = ? AND event_version = ? AND status = 'approved' ORDER BY id`)
      .all(input.producerAutomationId, input.event.name, input.event.version) as ApprovedRow[];
    const result: DispatchResult = { dispatched: 0, dropped: 0 };
    if (rows.length === 0) return result;
    const blocked: DropReason | null = !this.enabled ? "not_ready" : this.isSuspended() ? "suspended" : null;
    for (const row of rows) {
      const reason = blocked ?? this.admit(row, input);
      if (reason) {
        this.drop(row.id, reason);
        result.dropped += 1;
      } else {
        result.dispatched += 1;
      }
    }
    return result;
  }

  /** Admit and enqueue one delivery; the drop reason when refused. */
  private admit(row: ApprovedRow, input: DispatchInput): DropReason | null {
    if (row.approved_digest !== input.event.digest) {
      this.scheduleReevaluation();
      return "stale";
    }
    if (this.deps.consumerState(row.subscriber_automation_id) !== "running") return "not_running";
    const rule = this.deps.engine.getRule(row.subscriber_automation_id);
    if (!rule) return "not_running";
    if (rule.triggerType !== "events") return "not_events_trigger";
    const declared = rule.eventContracts?.subscribes.some((s) => s.alias === row.alias && s.event === row.event_name && s.version === row.event_version);
    if (!declared) return "not_declared";

    const delivery: Omit<TrustedEventDelivery, "receivedAt"> = {
      alias: row.alias, name: input.event.name, version: input.event.version, payload: input.payload,
      eventId: input.eventId, emittedAt: input.emittedAt,
      producer: { automationId: input.producerAutomationId, ...(input.producerGeneration !== undefined ? { deploymentGeneration: input.producerGeneration } : {}) },
      ...(input.causationId ? { causationId: input.causationId } : {}),
      traceId: input.traceId, depth: input.depth, cause: input.cause, trusted: true,
    };
    const trusted: TrustedEventContext = {
      subscriptionId: row.id, eventId: input.eventId, traceId: input.traceId, depth: input.depth,
      producer: delivery.producer, causeProvenance: input.cause.provenance,
    };
    const approvalStillInForce = this.deps.db.prepare("SELECT 1 FROM project_event_subscriptions WHERE id = ? AND approval_id = ? AND status = 'approved'");
    const admitted = this.deps.engine.submitTrustedDelivery(rule, delivery, trusted, {
      // At dequeue: the same approval (a withdrawal, rebind or re-approval since dispatch drops
      // it), and no suspension. The engine also requires the same registered rule object.
      isCurrent: () => !this.isSuspended() && approvalStillInForce.get(row.id, row.approval_id) !== undefined,
      onStart: () => this.delivered(row.id),
      onSuperseded: () => this.drop(row.id, "superseded"),
    });
    if (admitted.status === "dropped" && admitted.reason === "stopped") return "not_running";
    if (admitted.status === "dropped" || admitted.status === "suppressed") return "queue_full";
    this.bump("enqueued");
    return null;
  }

  private isSuspended(): boolean {
    try {
      return this.deps.suspended();
    } catch {
      return true;
    }
  }

  private scheduleReevaluation(): void {
    if (!this.deps.reevaluate || this.reevaluationScheduled) return;
    this.reevaluationScheduled = true;
    setImmediate(() => {
      this.reevaluationScheduled = false;
      try {
        this.deps.reevaluate!();
      } catch (error) {
        logger.error({ error: (error as Error).message }, "Event subscription re-evaluation after a stale approval failed");
      }
    });
  }

  private entry(subscriptionId: string): SubscriptionDiagnostics {
    let entry = this.stats.get(subscriptionId);
    if (!entry) this.stats.set(subscriptionId, (entry = { delivered: 0, dropped: {}, lastDeliveryAt: null, lastDrop: null }));
    return entry;
  }

  private delivered(subscriptionId: string): void {
    const entry = this.entry(subscriptionId);
    entry.delivered += 1;
    entry.lastDeliveryAt = this.now();
    this.bump("delivered");
  }

  private drop(subscriptionId: string, reason: DropReason): void {
    const entry = this.entry(subscriptionId);
    entry.dropped[reason] = (entry.dropped[reason] ?? 0) + 1;
    entry.lastDrop = { reason, at: this.now() };
    this.bump(reason);
    const now = this.now();
    if (now - this.lastWarning >= 60_000) {
      this.lastWarning = now;
      logger.warn({ subscriptionId, reason, dropped: this.totals.get(reason) }, "Trusted event delivery dropped");
    }
  }

  private bump(outcome: DispatchOutcome): void {
    this.totals.set(outcome, (this.totals.get(outcome) ?? 0) + 1);
    this.deps.count?.(outcome);
  }
}
