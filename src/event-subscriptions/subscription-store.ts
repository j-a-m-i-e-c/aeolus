// src/event-subscriptions/subscription-store.ts — event subscriptions and their append-only
// decisions (F3-E2-C1, application-events §6.1, §6.2).
//
// The storage layer only. It keeps the authority rules the database also enforces:
//
//   - only `approve` enters `approved`, with a new approval id recorded first as a decision;
//   - every change that ends an approval goes through the H3a journal (`withReduction`),
//     one intent for the whole change, and its decision names the intent's sequence;
//   - an approved row is never rebound in place: a rebind ends the approval through the
//     journal, then changes the producer, inside the same transaction;
//   - approvals are refused while machine access is suspended (E2-4).
//
// What an approval requires of the two automations' active deployments (the producer
// publishes the event at this version, the consumer declares the alias, the digest is the
// one the admin reviewed) is checked by the approval API in E2-C2, not here.
import { randomUUID } from "node:crypto";
import type { Database as DatabaseType } from "better-sqlite3";
import { machineAccess, withReduction } from "../access/service.js";
import { applyReduction, type ReductionPlan } from "../access/reductions.js";
import type { DecisionKind, SubscriptionStatus } from "../db/migrations/029-event-subscriptions.js";
import type { EventReduction, EventReductionTargets, ReducedStatus } from "./event-authority.js";

export interface SubscriptionRow {
  id: string;
  subscriber_automation_id: string;
  alias: string;
  event_name: string;
  event_version: number;
  producer_automation_id: string | null;
  producer_ref: string;
  status: SubscriptionStatus;
  status_reason: string | null;
  approval_id: string | null;
  approved_digest: string | null;
  approved_at: number | null;
  approved_by: string | null;
  revision: number;
  created_at: number;
  updated_at: number;
}

export interface DecisionRow {
  seq: number;
  id: string;
  subscription_id: string;
  subscriber_automation_id: string;
  alias: string;
  producer_ref: string | null;
  event_name: string;
  event_version: number;
  kind: DecisionKind;
  digest: string | null;
  ended_approval_id: string | null;
  reason: string | null;
  actor: string;
  journal_seq: number | null;
  at: number;
}

export class EventSubscriptionError extends Error {
  constructor(
    readonly code: "not-found" | "conflict" | "suspended",
    message: string,
    /** A stable reason for a conflict, for the API (`revision-changed`, `needs-rebind`, …). */
    readonly reason?: string,
  ) {
    super(message);
    this.name = "EventSubscriptionError";
  }
}

/**
 * The revision a mutation expects: the row's current revision, or `null` when the slot must
 * not be bound yet. Checked synchronously before anything is written; nothing can interleave
 * between the check and the commit in the one backend process.
 */
export type ExpectedRevision = number | null | undefined;

export interface BindInput {
  subscriberAutomationId: string;
  alias: string;
  eventName: string;
  eventVersion: number;
  producerAutomationId: string;
}

export interface EventSubscriptionStoreOptions {
  now?: () => number;
}

/**
 * Run `body` in one transaction, through the journal when `targets` ends an approval.
 * One intent covers the whole change; `body` applies the reduction with that intent's
 * sequence. When the journal cannot record it, the whole change is refused (E2-3).
 */
export function withEventReduction<T>(db: DatabaseType, targets: EventReductionTargets | null, body: (journalSeq: number | null) => T): T {
  const plan: ReductionPlan | null = targets && targets.reductions.length > 0 ? { op: "event.subscriptions.reduce", targets } : null;
  return withReduction(db, plan, (journalSeq) => {
    if (plan) applyReduction(db, plan, { journalSeq: journalSeq! });
    return body(journalSeq);
  });
}

export function createEventSubscriptionStore(db: DatabaseType, options: EventSubscriptionStoreOptions = {}) {
  const now = options.now ?? Date.now;

  const byId = (id: string) => db.prepare("SELECT * FROM project_event_subscriptions WHERE id = ?").get(id) as SubscriptionRow | undefined;
  const bySlot = (subscriberId: string, alias: string) =>
    db.prepare("SELECT * FROM project_event_subscriptions WHERE subscriber_automation_id = ? AND alias = ?").get(subscriberId, alias) as SubscriptionRow | undefined;
  function required(id: string): SubscriptionRow {
    const row = byId(id);
    if (!row) throw new EventSubscriptionError("not-found", "Event subscription not found");
    return row;
  }

  /** `undefined` skips the check (storage tests); the API always passes one. */
  function checkRevision(row: SubscriptionRow | undefined, expected: ExpectedRevision): void {
    if (expected === undefined) return;
    if (expected === null && row) throw new EventSubscriptionError("conflict", "This alias is already bound; send If-Match with its revision", "revision-changed");
    if (expected !== null && (!row || row.revision !== expected)) {
      throw new EventSubscriptionError("conflict", "This subscription changed on the server", "revision-changed");
    }
  }

  function decide(row: SubscriptionRow, kind: DecisionKind, fields: { digest?: string | null; endedApprovalId?: string | null; reason?: string | null; actor: string; journalSeq?: number | null; at: number; id?: string; producerRef?: string }): string {
    const id = fields.id ?? randomUUID();
    db.prepare(`INSERT INTO project_event_subscription_decisions
        (id, subscription_id, subscriber_automation_id, alias, producer_ref, event_name, event_version, kind, digest, ended_approval_id, reason, actor, journal_seq, at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
      .run(id, row.id, row.subscriber_automation_id, row.alias, fields.producerRef ?? row.producer_ref, row.event_name, row.event_version, kind,
        fields.digest ?? null, fields.endedApprovalId ?? null, fields.reason ?? null, fields.actor, fields.journalSeq ?? null, fields.at);
    return id;
  }

  /** The reduction that ends `row`'s approval, or null when none is in force. */
  function ending(row: SubscriptionRow, to: ReducedStatus, reason: string, actor: string, at: number): EventReductionTargets | null {
    if (row.status !== "approved" || !row.approval_id) return null;
    const reduction: EventReduction = { subscriptionId: row.id, approvalId: row.approval_id, to, reason };
    return { reductions: [reduction], at, by: actor, cause: "admin" };
  }

  return {
    get: (id: string): SubscriptionRow | null => byId(id) ?? null,

    forSubscriber: (subscriberId: string): SubscriptionRow[] =>
      db.prepare("SELECT * FROM project_event_subscriptions WHERE subscriber_automation_id = ? ORDER BY alias").all(subscriberId) as SubscriptionRow[],

    /** Approved rows for one producer event: what dispatch reads (E2-C3). */
    approvedFor: (producerId: string, eventName: string, eventVersion: number): SubscriptionRow[] =>
      db.prepare(`SELECT * FROM project_event_subscriptions
        WHERE producer_automation_id = ? AND event_name = ? AND event_version = ? AND status = 'approved' ORDER BY id`)
        .all(producerId, eventName, eventVersion) as SubscriptionRow[],

    decisions: (subscriptionId: string): DecisionRow[] =>
      db.prepare("SELECT * FROM project_event_subscription_decisions WHERE subscription_id = ? ORDER BY seq").all(subscriptionId) as DecisionRow[],

    /**
     * Bind a consumer slot to a producer (→ `pending`), or rebind it. Rebinding an approved
     * slot ends its approval through the journal first, in the same transaction.
     */
    bind(input: BindInput, actor: string, expectedRevision?: ExpectedRevision): SubscriptionRow {
      const at = now();
      const existing = bySlot(input.subscriberAutomationId, input.alias);
      checkRevision(existing, expectedRevision);
      if (!existing) {
        const id = randomUUID();
        db.transaction(() => {
          db.prepare(`INSERT INTO project_event_subscriptions
              (id, subscriber_automation_id, alias, event_name, event_version, producer_automation_id, producer_ref, status, status_reason, created_at, updated_at)
              VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', NULL, ?, ?)`)
            .run(id, input.subscriberAutomationId, input.alias, input.eventName, input.eventVersion, input.producerAutomationId, input.producerAutomationId, at, at);
          decide(byId(id)!, "bind", { actor, at });
        })();
        return byId(id)!;
      }
      const targets = ending(existing, "pending", "rebound", actor, at);
      withEventReduction(db, targets, () => {
        db.prepare(`UPDATE project_event_subscriptions
            SET event_name = ?, event_version = ?, producer_automation_id = ?, producer_ref = ?, status = 'pending', status_reason = 'rebound',
                revision = revision + 1, updated_at = ?
            WHERE id = ?`)
          .run(input.eventName, input.eventVersion, input.producerAutomationId, input.producerAutomationId, at, existing.id);
        // The new binding is always recorded, after the journaled decision that ended any
        // approval (which names the old producer): both sides are in the history, in this
        // one transaction. This one ends nothing, so it names no approval or intent.
        decide(byId(existing.id)!, "rebind", { actor, at, reason: "rebound" });
      });
      return byId(existing.id)!;
    },

    /**
     * Approve the bound producer's contract `digest` (→ `approved`), with a new approval id.
     * Refused while machine access is suspended (E2-4), for a row already approved, and
     * for one whose producer no longer exists.
     */
    approve(subscriptionId: string, digest: string, actor: string, expectedRevision?: ExpectedRevision): SubscriptionRow {
      if (machineAccess().suspended()) {
        throw new EventSubscriptionError("suspended", "Event subscriptions cannot be approved while machine access is suspended; recover machine access first");
      }
      const row = required(subscriptionId);
      checkRevision(row, expectedRevision);
      if (row.status === "approved") throw new EventSubscriptionError("conflict", "This subscription is already approved", "already-approved");
      // Only a rebind leaves `withdrawn` (§6.2); migration 030 refuses it to direct SQL too.
      if (row.status === "withdrawn") throw new EventSubscriptionError("conflict", "A withdrawn subscription must be bound again before it can be approved", "needs-rebind");
      if (!row.producer_automation_id) throw new EventSubscriptionError("conflict", "The bound producer no longer exists; bind the subscription to a producer again", "producer-missing");
      const at = now();
      db.transaction(() => {
        const approvalId = decide(row, "approve", { digest, actor, at });
        db.prepare(`UPDATE project_event_subscriptions
            SET status = 'approved', status_reason = NULL, approval_id = ?, approved_digest = ?, approved_at = ?, approved_by = ?,
                revision = revision + 1, updated_at = ?
            WHERE id = ? AND status <> 'approved'`).run(approvalId, digest, at, actor, at, row.id);
      })();
      return byId(row.id)!;
    },

    /** Withdraw (→ `withdrawn`). Ending an approval is journaled; refused when the journal cannot record it. */
    withdraw(subscriptionId: string, actor: string, expectedRevision?: ExpectedRevision): SubscriptionRow {
      const row = required(subscriptionId);
      checkRevision(row, expectedRevision);
      if (row.status === "withdrawn") return row;
      const at = now();
      const targets = ending(row, "withdrawn", "admin", actor, at);
      withEventReduction(db, targets, () => {
        if (targets) return;
        db.prepare(`UPDATE project_event_subscriptions SET status = 'withdrawn', status_reason = 'admin', revision = revision + 1, updated_at = ?
          WHERE id = ? AND status <> 'approved'`).run(at, row.id);
        decide(byId(row.id)!, "withdraw", { actor, at, reason: "admin" });
      });
      return byId(row.id)!;
    },
  };
}

export type EventSubscriptionStore = ReturnType<typeof createEventSubscriptionStore>;

