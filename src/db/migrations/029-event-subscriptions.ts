// src/db/migrations/029-event-subscriptions.ts — F3-E2-C1 (ADR-0029, application-events §6.1).
//
//   project_event_subscriptions           one row per declared consumer slot an admin has
//                                          bound to a producer, and the approval in force
//   project_event_subscription_decisions  append-only: every bind, approval and reduction
//   command_records.trigger_*              how each command's trigger arrived (§7.3)
//
// The authority rules are enforced here as well as in the stores, so a direct SQL change
// cannot widen authority:
//
//   - an approval exists exactly while a row is `approved` (CHECK);
//   - a row enters `approved` only with a new approval: an `approve` decision for exactly
//     this row, producer, event, version and digest, whose id was never ended (trigger);
//   - an approved row's identity (subscriber, alias, event, version, producer, approval,
//     digest) cannot change in place: rebinding or re-approving needs the approval ended
//     first (trigger). A producer delete therefore cannot null an approved row's producer;
//   - an approval ends only with a reduction decision naming it and the journal intent
//     that recorded it (trigger + CHECK), so no reduction commits without one;
//   - an approved row cannot be deleted, so deleting its subscriber fails until the
//     approval is ended through the journal (trigger);
//   - at most 32 approved rows per producer event, whichever column an INSERT or UPDATE
//     changes (triggers);
//   - decisions are never updated or deleted (triggers).
//
// Nothing existing changes. Running it again changes nothing.
import type { Database as DatabaseType } from "better-sqlite3";
import type { Migration } from "./index.js";

/** The most approved subscriptions to one producer event (decision 8). */
export const MAX_APPROVED_PER_PRODUCER_EVENT = 32;

export const SUBSCRIPTION_STATUSES = ["pending", "approved", "stale", "unavailable", "withdrawn"] as const;
export type SubscriptionStatus = (typeof SUBSCRIPTION_STATUSES)[number];

/** The reasons each status may carry; `approved` carries none. */
export const STATUS_REASONS = {
  pending: ["rebound"],
  stale: ["producer-contract-changed", "consumer-declaration-changed"],
  unavailable: ["producer-deleted", "producer-not-declaring", "alias-removed"],
  withdrawn: ["admin", "access-recovery", "subscriber-deleted"],
} as const;

export const DECISION_KINDS = ["bind", "rebind", "approve", "withdraw", "stale", "unavailable", "subscriber-deleted", "recovery"] as const;
export type DecisionKind = (typeof DECISION_KINDS)[number];
/** Decision kinds that may end an approval. */
export const REDUCTION_KINDS = ["rebind", "withdraw", "stale", "unavailable", "subscriber-deleted", "recovery"] as const;

const list = (values: readonly string[]) => values.map((v) => `'${v}'`).join(", ");
const hex64 = (column: string) => `(${column} IS NULL OR (length(${column}) = 64 AND ${column} NOT GLOB '*[^0-9a-f]*'))`;
const columns = (db: DatabaseType, table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);

/** The approval columns that may not change while a row stays approved. */
const IDENTITY = ["subscriber_automation_id", "alias", "event_name", "event_version", "producer_automation_id", "producer_ref", "approval_id", "approved_digest", "approved_at", "approved_by"];
/** The columns that may not change while an approval is being ended. */
const BINDING = ["subscriber_automation_id", "alias", "event_name", "event_version", "producer_automation_id", "producer_ref"];

const reasonCheck = `CASE status
    WHEN 'approved' THEN status_reason IS NULL
    WHEN 'pending' THEN status_reason IS NULL OR status_reason IN (${list(STATUS_REASONS.pending)})
    WHEN 'stale' THEN status_reason IS NOT NULL AND status_reason IN (${list(STATUS_REASONS.stale)})
    WHEN 'unavailable' THEN status_reason IS NOT NULL AND status_reason IN (${list(STATUS_REASONS.unavailable)})
    WHEN 'withdrawn' THEN status_reason IS NOT NULL AND status_reason IN (${list(STATUS_REASONS.withdrawn)})
  END`;

/** A new approval for NEW: its `approve` decision exists, matches the row, and was never ended or used elsewhere. */
const newApprovalProblem = `NOT EXISTS (SELECT 1 FROM project_event_subscription_decisions d
      WHERE d.id = NEW.approval_id AND d.kind = 'approve' AND d.subscription_id = NEW.id
        AND d.subscriber_automation_id = NEW.subscriber_automation_id AND d.alias = NEW.alias
        AND d.producer_ref = NEW.producer_ref AND d.event_name = NEW.event_name AND d.event_version = NEW.event_version
        AND d.digest = NEW.approved_digest AND d.at = NEW.approved_at AND d.actor = NEW.approved_by)
    OR EXISTS (SELECT 1 FROM project_event_subscription_decisions d WHERE d.ended_approval_id = NEW.approval_id)
    OR EXISTS (SELECT 1 FROM project_event_subscriptions s WHERE s.approval_id = NEW.approval_id AND s.id <> NEW.id)
    OR NEW.producer_ref IS NOT NEW.producer_automation_id`;

const fanOut = (excludeSelf: boolean) => `(SELECT COUNT(*) FROM project_event_subscriptions s
      WHERE s.status = 'approved' AND s.producer_automation_id = NEW.producer_automation_id
        AND s.event_name = NEW.event_name AND s.event_version = NEW.event_version${excludeSelf ? " AND s.id <> NEW.id" : ""}) >= ${MAX_APPROVED_PER_PRODUCER_EVENT}`;

export const eventSubscriptions: Migration = {
  id: 29,
  name: "event-subscriptions",
  up(db: DatabaseType): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS project_event_subscription_decisions (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        id TEXT NOT NULL UNIQUE CHECK (length(id) BETWEEN 1 AND 64),
        subscription_id TEXT NOT NULL,
        subscriber_automation_id TEXT NOT NULL,
        alias TEXT NOT NULL,
        producer_ref TEXT,
        event_name TEXT NOT NULL,
        event_version INTEGER NOT NULL,
        kind TEXT NOT NULL CHECK (kind IN (${list(DECISION_KINDS)})),
        digest TEXT CHECK ${hex64("digest")},
        ended_approval_id TEXT,
        reason TEXT,
        actor TEXT NOT NULL CHECK (length(actor) BETWEEN 1 AND 200),
        journal_seq INTEGER CHECK (journal_seq IS NULL OR journal_seq >= 1),
        at INTEGER NOT NULL CHECK (at > 0),
        CHECK (kind <> 'approve' OR (digest IS NOT NULL AND ended_approval_id IS NULL AND producer_ref IS NOT NULL)),
        CHECK (ended_approval_id IS NULL OR kind IN (${list(REDUCTION_KINDS)})),
        -- No approval ends without the journal intent that recorded it (E2-3).
        CHECK (ended_approval_id IS NULL OR journal_seq IS NOT NULL)
      );
      CREATE INDEX IF NOT EXISTS idx_event_decisions_subscription ON project_event_subscription_decisions(subscription_id, seq);
      CREATE INDEX IF NOT EXISTS idx_event_decisions_ended ON project_event_subscription_decisions(ended_approval_id) WHERE ended_approval_id IS NOT NULL;
      CREATE TRIGGER IF NOT EXISTS project_event_decisions_no_update
        BEFORE UPDATE ON project_event_subscription_decisions
        BEGIN SELECT RAISE(ABORT, 'event subscription decisions are append-only'); END;
      CREATE TRIGGER IF NOT EXISTS project_event_decisions_no_delete
        BEFORE DELETE ON project_event_subscription_decisions
        BEGIN SELECT RAISE(ABORT, 'event subscription decisions are append-only'); END;

      CREATE TABLE IF NOT EXISTS project_event_subscriptions (
        id TEXT PRIMARY KEY CHECK (length(id) BETWEEN 1 AND 64),
        subscriber_automation_id TEXT NOT NULL REFERENCES automation_rules(id) ON DELETE CASCADE,
        alias TEXT NOT NULL CHECK (length(alias) BETWEEN 1 AND 32),
        event_name TEXT NOT NULL CHECK (length(event_name) BETWEEN 1 AND 64),
        event_version INTEGER NOT NULL CHECK (event_version BETWEEN 1 AND 1000000),
        producer_automation_id TEXT REFERENCES automation_rules(id) ON DELETE SET NULL,
        producer_ref TEXT NOT NULL CHECK (length(producer_ref) BETWEEN 1 AND 64),
        status TEXT NOT NULL CHECK (status IN (${list(SUBSCRIPTION_STATUSES)})),
        status_reason TEXT,
        approval_id TEXT,
        approved_digest TEXT CHECK ${hex64("approved_digest")},
        approved_at INTEGER,
        approved_by TEXT,
        revision INTEGER NOT NULL DEFAULT 1 CHECK (revision >= 1),
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL,
        UNIQUE (subscriber_automation_id, alias),
        CHECK (${reasonCheck}),
        CHECK ((status = 'approved') = (approval_id IS NOT NULL AND approved_digest IS NOT NULL AND approved_at IS NOT NULL
          AND approved_by IS NOT NULL AND producer_automation_id IS NOT NULL)),
        CHECK (status = 'approved' OR (approval_id IS NULL AND approved_digest IS NULL AND approved_at IS NULL AND approved_by IS NULL)),
        -- No self-subscription (E2-5).
        CHECK (producer_ref <> subscriber_automation_id)
      );
      CREATE INDEX IF NOT EXISTS idx_event_subscriptions_dispatch
        ON project_event_subscriptions(producer_automation_id, event_name, event_version) WHERE status = 'approved';
      CREATE INDEX IF NOT EXISTS idx_event_subscriptions_subscriber ON project_event_subscriptions(subscriber_automation_id);
      CREATE INDEX IF NOT EXISTS idx_event_subscriptions_producer ON project_event_subscriptions(producer_automation_id);

      CREATE TRIGGER IF NOT EXISTS project_event_subscriptions_insert_approval
        BEFORE INSERT ON project_event_subscriptions
        WHEN NEW.status = 'approved' AND (${newApprovalProblem})
        BEGIN SELECT RAISE(ABORT, 'an event subscription is approved only by a new approval decision for it'); END;
      CREATE TRIGGER IF NOT EXISTS project_event_subscriptions_insert_fanout
        BEFORE INSERT ON project_event_subscriptions
        WHEN NEW.status = 'approved' AND ${fanOut(false)}
        BEGIN SELECT RAISE(ABORT, 'a producer event may have at most ${MAX_APPROVED_PER_PRODUCER_EVENT} approved subscriptions'); END;

      CREATE TRIGGER IF NOT EXISTS project_event_subscriptions_approval_identity
        BEFORE UPDATE ON project_event_subscriptions
        WHEN OLD.status = 'approved' AND NEW.status = 'approved' AND (${IDENTITY.map((c) => `NEW.${c} IS NOT OLD.${c}`).join(" OR ")})
        BEGIN SELECT RAISE(ABORT, 'an approved event subscription cannot be rebound or re-approved in place; end its approval first'); END;
      CREATE TRIGGER IF NOT EXISTS project_event_subscriptions_enter_approved
        BEFORE UPDATE ON project_event_subscriptions
        WHEN OLD.status <> 'approved' AND NEW.status = 'approved' AND (${newApprovalProblem})
        BEGIN SELECT RAISE(ABORT, 'an event subscription is approved only by a new approval decision for it'); END;
      CREATE TRIGGER IF NOT EXISTS project_event_subscriptions_end_approval
        BEFORE UPDATE ON project_event_subscriptions
        WHEN OLD.status = 'approved' AND NEW.status <> 'approved' AND (
          (${BINDING.map((c) => `NEW.${c} IS NOT OLD.${c}`).join(" OR ")})
          OR NOT EXISTS (SELECT 1 FROM project_event_subscription_decisions d
            WHERE d.ended_approval_id = OLD.approval_id AND d.subscription_id = OLD.id AND d.journal_seq IS NOT NULL))
        BEGIN SELECT RAISE(ABORT, 'an event approval ends only with a journaled reduction decision, and without changing its binding'); END;
      CREATE TRIGGER IF NOT EXISTS project_event_subscriptions_update_fanout
        BEFORE UPDATE OF status, producer_automation_id, event_name, event_version ON project_event_subscriptions
        WHEN NEW.status = 'approved' AND ${fanOut(true)}
        BEGIN SELECT RAISE(ABORT, 'a producer event may have at most ${MAX_APPROVED_PER_PRODUCER_EVENT} approved subscriptions'); END;
      CREATE TRIGGER IF NOT EXISTS project_event_subscriptions_keep_approved
        BEFORE DELETE ON project_event_subscriptions
        WHEN OLD.status = 'approved'
        BEGIN SELECT RAISE(ABORT, 'an approved event subscription cannot be deleted; end its approval first'); END;
    `);

    const existing = columns(db, "command_records");
    const add: Array<[string, string]> = [
      ["trigger_provenance", "TEXT CHECK (trigger_provenance IS NULL OR trigger_provenance IN ('host', 'mqtt'))"],
      ["trigger_deployment_generation", "INTEGER CHECK (trigger_deployment_generation IS NULL OR trigger_deployment_generation >= 1)"],
      ["trigger_cause_provenance", "TEXT CHECK (trigger_cause_provenance IS NULL OR trigger_cause_provenance IN ('host', 'mqtt'))"],
      ["trigger_subscription_id", "TEXT"],
    ];
    for (const [column, ddl] of add) {
      if (!existing.includes(column)) db.exec(`ALTER TABLE command_records ADD COLUMN ${column} ${ddl}`);
    }
  },
};
