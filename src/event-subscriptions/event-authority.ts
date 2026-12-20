// src/event-subscriptions/event-authority.ts — reductions of event authority (F3-E2-C1,
// application-events §6a).
//
// An approval of an event subscription is authority. Every change that ends one is a
// journaled H3a reduction: the operation `event.subscriptions.reduce`, or the `events`
// part of a composite `api.delete`. This module is the one implementation of what such a
// reduction does to the database, used both by the live path, inside the transaction the
// journal intent covers, and by startup replay onto a database that missed it.
//
// A reduction names each approval it ends by id. Applying it is idempotent and exact: a
// row is changed only while that same approval is in force, so replay never touches a
// newer approval, never moves a row back to `approved`, and never re-adds anything. Each
// approval it ends gets one decision row carrying the journal sequence of the record that
// made it durable.
import { randomUUID } from "node:crypto";
import type { Database as DatabaseType } from "better-sqlite3";
import { STATUS_REASONS, type DecisionKind } from "../db/migrations/029-event-subscriptions.js";

/** A reduction ends at most this many approvals (32 per event for 32 events, plus 32 as subscriber). */
export const MAX_EVENT_REDUCTIONS = 2048;

export type ReducedStatus = "pending" | "stale" | "unavailable" | "withdrawn";
export type ReductionCause = "admin" | "save" | "restore" | "delete" | "startup";

export interface EventReduction {
  subscriptionId: string;
  /** The approval this reduction ends. A row holding any other approval is left alone. */
  approvalId: string;
  to: ReducedStatus;
  reason: string;
}

export interface EventReductionTargets {
  reductions: EventReduction[];
  at: number;
  /** Who made the change: an admin's user id, or `system:<component>`. */
  by: string;
  cause: ReductionCause;
}

const CAUSES: ReductionCause[] = ["admin", "save", "restore", "delete", "startup"];
const REASONS: Record<ReducedStatus, readonly string[]> = {
  pending: STATUS_REASONS.pending,
  stale: STATUS_REASONS.stale,
  unavailable: STATUS_REASONS.unavailable,
  withdrawn: STATUS_REASONS.withdrawn,
};

/** The actor recorded on decisions made by startup replay. */
export const REPLAY_ACTOR = "system:access-journal";

const str = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 200;
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** Whether journaled event targets are well formed. Every field is checked; nothing is half applied. */
export function validEventTargets(t: unknown): t is EventReductionTargets {
  if (!isRecord(t)) return false;
  if (!(typeof t.at === "number" && Number.isSafeInteger(t.at) && t.at > 0) || !str(t.by) || !CAUSES.includes(t.cause as ReductionCause)) return false;
  if (!Array.isArray(t.reductions) || t.reductions.length > MAX_EVENT_REDUCTIONS) return false;
  return t.reductions.every((r: unknown) => isRecord(r) && str(r.subscriptionId) && str(r.approvalId)
    && typeof r.to === "string" && r.to in REASONS && REASONS[r.to as ReducedStatus].includes(r.reason as string));
}

function decisionKind(to: ReducedStatus, reason: string): DecisionKind {
  if (to === "pending") return "rebind";
  if (to === "withdrawn") return reason === "subscriber-deleted" ? "subscriber-deleted" : reason === "access-recovery" ? "recovery" : "withdraw";
  return to;
}

/** Whether migration 029 has been applied to this database. */
export function hasEventSubscriptions(db: DatabaseType): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_event_subscriptions'").get() !== undefined;
}

interface ApprovedRow {
  id: string;
  subscriber_automation_id: string;
  alias: string;
  producer_ref: string;
  event_name: string;
  event_version: number;
  approval_id: string;
  approved_digest: string;
}

/** End one approval that the caller has just read as in force on `row`. */
function endApproval(db: DatabaseType, row: ApprovedRow, to: ReducedStatus, reason: string, at: number, actor: string, journalSeq: number): void {
  db.prepare(`INSERT INTO project_event_subscription_decisions
      (id, subscription_id, subscriber_automation_id, alias, producer_ref, event_name, event_version, kind, digest, ended_approval_id, reason, actor, journal_seq, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(randomUUID(), row.id, row.subscriber_automation_id, row.alias, row.producer_ref, row.event_name, row.event_version,
      decisionKind(to, reason), row.approved_digest, row.approval_id, reason, actor, journalSeq, at);
  // Synchronously after the read keyed by approval id, in one transaction: nothing changes the row in between.
  db.prepare(`UPDATE project_event_subscriptions
      SET status = ?, status_reason = ?, approval_id = NULL, approved_digest = NULL, approved_at = NULL, approved_by = NULL,
          revision = revision + 1, updated_at = ?
      WHERE id = ?`).run(to, reason, at, row.id);
}

const APPROVED_BY_APPROVAL = `SELECT id, subscriber_automation_id, alias, producer_ref, event_name, event_version, approval_id, approved_digest
  FROM project_event_subscriptions WHERE id = ? AND approval_id = ? AND status = 'approved'`;

export interface ApplyEventOptions {
  /** The journal sequence of the durable record this reduction belongs to. Required. */
  journalSeq: number;
  /** Replay onto a database that missed it: decisions are recorded as the journal's. */
  replay?: boolean;
}

/**
 * Apply event reductions. Call inside the transaction the journal intent covers, or the
 * replay transaction. Idempotent: an approval already ended, or replaced, is left alone.
 * Returns how many approvals were ended. A no-op before migration 029.
 */
export function applyEventReductions(db: DatabaseType, targets: EventReductionTargets, options: ApplyEventOptions): number {
  if (!Number.isSafeInteger(options.journalSeq) || options.journalSeq < 1) throw new Error("An event reduction needs the journal sequence that recorded it");
  if (!hasEventSubscriptions(db)) return 0;
  const select = db.prepare(APPROVED_BY_APPROVAL);
  const actor = options.replay ? REPLAY_ACTOR : targets.by;
  let ended = 0;
  for (const r of targets.reductions) {
    const row = select.get(r.subscriptionId, r.approvalId) as ApprovedRow | undefined;
    if (!row) continue;
    endApproval(db, row, r.to, r.reason, targets.at, actor, options.journalSeq);
    ended += 1;
  }
  return ended;
}

/**
 * Access recovery: withdraw every approval given at or before `at`. Replaying an older
 * recovery record can only withdraw more. A no-op before migration 029.
 */
export function withdrawAllApprovals(db: DatabaseType, at: number, options: ApplyEventOptions): number {
  if (!hasEventSubscriptions(db)) return 0;
  const rows = db.prepare(`SELECT id, subscriber_automation_id, alias, producer_ref, event_name, event_version, approval_id, approved_digest
    FROM project_event_subscriptions WHERE status = 'approved' AND approved_at <= ?`).all(at) as ApprovedRow[];
  if (rows.length > 0 && (!Number.isSafeInteger(options.journalSeq) || options.journalSeq < 1)) {
    throw new Error("Withdrawing event approvals needs the journal sequence that recorded it");
  }
  const actor = options.replay ? REPLAY_ACTOR : "system:access-recovery";
  let ended = 0;
  for (const row of rows) {
    endApproval(db, row, "withdrawn", "access-recovery", at, actor, options.journalSeq);
    ended += 1;
  }
  return ended;
}

/** Approvals in force: authority that recovery would end. 0 before migration 029. */
export function liveEventApprovals(db: DatabaseType): number {
  if (!hasEventSubscriptions(db)) return 0;
  return db.prepare("SELECT COUNT(*) FROM project_event_subscriptions WHERE status = 'approved'").pluck().get() as number;
}

/**
 * What deleting `automationId` ends: approvals where it is the producer (`unavailable`,
 * `producer-deleted`) and where it is the subscriber (`withdrawn`, `subscriber-deleted`).
 * Null when it ends none. Computed before the delete's transaction and journaled with it.
 */
export function deletionReductions(db: DatabaseType, automationId: string, at: number, by: string): EventReductionTargets | null {
  if (!hasEventSubscriptions(db)) return null;
  const rows = db.prepare(`SELECT id, approval_id, subscriber_automation_id FROM project_event_subscriptions
    WHERE status = 'approved' AND (producer_automation_id = ? OR subscriber_automation_id = ?) ORDER BY id`)
    .all(automationId, automationId) as Array<{ id: string; approval_id: string; subscriber_automation_id: string }>;
  if (rows.length === 0) return null;
  return {
    reductions: rows.map((row) => row.subscriber_automation_id === automationId
      ? { subscriptionId: row.id, approvalId: row.approval_id, to: "withdrawn" as const, reason: "subscriber-deleted" }
      : { subscriptionId: row.id, approvalId: row.approval_id, to: "unavailable" as const, reason: "producer-deleted" }),
    at, by, cause: "delete",
  };
}
