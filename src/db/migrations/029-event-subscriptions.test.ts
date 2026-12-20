// src/db/migrations/029-event-subscriptions.test.ts — migration 029 (F3-E2-C1): the schema,
// and every authority rule it enforces against direct SQL, without the stores.
import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { runMigrations } from "../migration-runner.js";
import { migrations } from "./index.js";
import { eventSubscriptions, MAX_APPROVED_PER_PRODUCER_EVENT } from "./029-event-subscriptions.js";

const upTo = (id: number) => migrations.filter((m) => m.id <= id);
const D1 = "a".repeat(64);
const D2 = "b".repeat(64);

function migrated(upToId = 29): DatabaseType {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db, upTo(upToId), { skipCheckpoint: true });
  for (const id of ["prod", "prod2", "cons", "cons2"]) {
    db.prepare("INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, created_at) VALUES (?, ?, '', 'script', 1, 1)").run(id, id);
  }
  return db;
}

let counter = 0;
/** A pending row for `subscriber`/`alias` bound to `producer`. */
function pending(db: DatabaseType, opts: { id?: string; subscriber?: string; alias?: string; producer?: string; event?: string; version?: number } = {}): string {
  const id = opts.id ?? `s${++counter}`;
  const producer = opts.producer ?? "prod";
  db.prepare(`INSERT INTO project_event_subscriptions
      (id, subscriber_automation_id, alias, event_name, event_version, producer_automation_id, producer_ref, status, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, 'pending', 1, 1)`)
    .run(id, opts.subscriber ?? "cons", opts.alias ?? `alias${counter}`, opts.event ?? "tank.low", opts.version ?? 1, producer, producer);
  return id;
}

const row = (db: DatabaseType, id: string) => db.prepare("SELECT * FROM project_event_subscriptions WHERE id = ?").get(id) as Record<string, unknown>;

function decision(db: DatabaseType, subscriptionId: string, fields: { id?: string; kind: string; digest?: string | null; ended?: string | null; reason?: string | null; journalSeq?: number | null; at?: number; actor?: string }): string {
  const r = row(db, subscriptionId);
  const id = fields.id ?? `d${++counter}`;
  db.prepare(`INSERT INTO project_event_subscription_decisions
      (id, subscription_id, subscriber_automation_id, alias, producer_ref, event_name, event_version, kind, digest, ended_approval_id, reason, actor, journal_seq, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
    .run(id, subscriptionId, r.subscriber_automation_id, r.alias, r.producer_ref, r.event_name, r.event_version, fields.kind,
      fields.digest ?? null, fields.ended ?? null, fields.reason ?? null, fields.actor ?? "u-admin", fields.journalSeq ?? null, fields.at ?? 10);
  return id;
}

/** Approve the way the store does: decision first, then the row. */
function approve(db: DatabaseType, id: string, digest = D1, approvalId?: string): string {
  const approval = decision(db, id, { id: approvalId, kind: "approve", digest, at: 10 });
  db.prepare(`UPDATE project_event_subscriptions SET status = 'approved', status_reason = NULL, approval_id = ?, approved_digest = ?, approved_at = 10, approved_by = 'u-admin'
    WHERE id = ?`).run(approval, digest, id);
  return approval;
}

/** End an approval the way a journaled reduction does: decision naming it and the intent, then the row. */
function end(db: DatabaseType, id: string, to = "withdrawn", reason = "admin", journalSeq: number | null = 1): void {
  const r = row(db, id);
  const kind = to === "withdrawn" ? "withdraw" : to === "pending" ? "rebind" : to;
  decision(db, id, { kind, digest: r.approved_digest as string, ended: r.approval_id as string, reason, journalSeq });
  db.prepare(`UPDATE project_event_subscriptions SET status = ?, status_reason = ?, approval_id = NULL, approved_digest = NULL, approved_at = NULL, approved_by = NULL
    WHERE id = ?`).run(to, reason, id);
}

describe("migration 029 (event subscriptions)", () => {
  it("is registered once, after 028", () => {
    expect(migrations.filter((m) => m.id === 29).map((m) => m.name)).toEqual(["event-subscriptions"]);
    expect(migrations.findIndex((m) => m.id === 29)).toBeGreaterThan(migrations.findIndex((m) => m.id === 28));
  });

  it("upgrades from 028 to the same schema as a fresh install, changes no existing row, and is idempotent", () => {
    const old = migrated(28);
    old.prepare(`INSERT INTO command_records (command_id, correlation_id, source_kind, target_device_id, action_type, effective_tier, lifecycle_state, success, requested_at)
      VALUES ('c1', 'k1', 'automation', 'd', 'on', 'DISPATCHED', 'DISPATCHED', 1, 1)`).run();
    const before = old.prepare("SELECT * FROM command_records").get() as Record<string, unknown>;
    runMigrations(old, upTo(29), { skipCheckpoint: true });
    eventSubscriptions.up(old);
    const fresh = migrated(29);
    const schema = (db: DatabaseType) => db.prepare("SELECT type, name, sql FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' ORDER BY type, name").all();
    expect(schema(old)).toEqual(schema(fresh));
    expect(old.prepare("SELECT * FROM command_records").get()).toEqual({
      ...before, trigger_provenance: null, trigger_deployment_generation: null, trigger_cause_provenance: null, trigger_subscription_id: null,
    });
  });

  it("bounds the evidence columns", () => {
    const db = migrated();
    const insert = (provenance: string | null, cause: string | null, generation: number | null) => db.prepare(`INSERT INTO command_records
      (command_id, correlation_id, source_kind, target_device_id, action_type, effective_tier, lifecycle_state, success, requested_at, trigger_provenance, trigger_cause_provenance, trigger_deployment_generation)
      VALUES (?, ?, 'automation', 'd', 'on', 'DISPATCHED', 'DISPATCHED', 1, 1, ?, ?, ?)`).run(`c${++counter}`, `k${counter}`, provenance, cause, generation);
    insert("host", "mqtt", 3);
    insert(null, null, null);
    expect(() => insert("broker", null, null)).toThrow(/CHECK/);
    expect(() => insert(null, "claimed", null)).toThrow(/CHECK/);
    expect(() => insert(null, null, 0)).toThrow(/CHECK/);
  });

  describe("subscriptions", () => {
    it("checks status, reasons, sizes, the slot and self-subscription", () => {
      const db = migrated();
      const id = pending(db, { alias: "tank" });
      expect(() => pending(db, { alias: "tank" })).toThrow(/UNIQUE/);
      expect(() => pending(db, { subscriber: "prod", producer: "prod" })).toThrow(/CHECK/);
      expect(() => pending(db, { alias: "x".repeat(33) })).toThrow(/CHECK/);
      expect(() => pending(db, { event: "e".repeat(65) })).toThrow(/CHECK/);
      expect(() => pending(db, { version: 0 })).toThrow(/CHECK/);
      for (const [status, reason] of [["pending", "admin"], ["stale", null], ["unavailable", "rebound"], ["withdrawn", "producer-deleted"], ["approved", "admin"], ["gone", null]]) {
        expect(() => db.prepare("UPDATE project_event_subscriptions SET status = ?, status_reason = ? WHERE id = ?").run(status, reason, id), `${status}/${reason}`).toThrow(/CHECK|approval/);
      }
      db.prepare("UPDATE project_event_subscriptions SET status = 'stale', status_reason = 'producer-contract-changed' WHERE id = ?").run(id);
    });

    it("holds an approval exactly while approved, and never without a producer", () => {
      const db = migrated();
      const id = pending(db);
      expect(() => db.prepare("UPDATE project_event_subscriptions SET approval_id = 'x', approved_digest = ? WHERE id = ?").run(D1, id)).toThrow(/CHECK/);
      approve(db, id);
      expect(() => db.prepare("UPDATE project_event_subscriptions SET approved_digest = NULL WHERE id = ?").run(id)).toThrow(/CHECK|in place/);
      expect(() => db.prepare("UPDATE project_event_subscriptions SET approved_digest = 'nothex' WHERE id = ?").run(id)).toThrow(/CHECK|in place/);
    });
  });

  describe("entering approved", () => {
    it("needs an approve decision for exactly this row, producer, event, version and digest", () => {
      const db = migrated();
      const id = pending(db);
      const set = (approvalId: string, digest = D1, at = 10, by = "u-admin") => db.prepare(`UPDATE project_event_subscriptions
        SET status = 'approved', approval_id = ?, approved_digest = ?, approved_at = ?, approved_by = ? WHERE id = ?`).run(approvalId, digest, at, by, id);
      expect(() => set("no-decision")).toThrow(/new approval decision/);
      const other = pending(db, { alias: "other" });
      const elsewhere = decision(db, other, { kind: "approve", digest: D1 });
      expect(() => set(elsewhere)).toThrow(/new approval decision/);
      const ok = decision(db, id, { kind: "approve", digest: D1 });
      expect(() => set(ok, D2)).toThrow(/new approval decision/);
      expect(() => set(ok, D1, 11)).toThrow(/new approval decision/);
      expect(() => set(ok, D1, 10, "u-other")).toThrow(/new approval decision/);
      const withdrawDecision = decision(db, id, { kind: "withdraw", reason: "admin" });
      expect(() => set(withdrawDecision)).toThrow(/new approval decision/);
      set(ok);
      expect(row(db, id)).toMatchObject({ status: "approved", approval_id: ok });
    });

    it("never reuses an ended approval, nor one in force on another row", () => {
      const db = migrated();
      const id = pending(db);
      const first = approve(db, id);
      end(db, id);
      db.prepare("UPDATE project_event_subscriptions SET status = 'pending', status_reason = 'rebound' WHERE id = ?").run(id);
      expect(() => db.prepare(`UPDATE project_event_subscriptions SET status = 'approved', status_reason = NULL, approval_id = ?, approved_digest = ?, approved_at = 10, approved_by = 'u-admin' WHERE id = ?`)
        .run(first, D1, id)).toThrow(/new approval decision/);
      approve(db, id);
      expect(row(db, id).status).toBe("approved");
    });

    it("is refused for a row whose producer has gone, even with a matching decision", () => {
      const db = migrated();
      const id = pending(db);
      db.prepare("UPDATE project_event_subscriptions SET status = 'unavailable', status_reason = 'producer-deleted' WHERE id = ?").run(id);
      db.prepare("DELETE FROM automation_rules WHERE id = 'prod'").run();
      expect(row(db, id)).toMatchObject({ producer_automation_id: null, producer_ref: "prod" });
      expect(() => approve(db, id)).toThrow(/CHECK|new approval decision/);
    });

    it("is refused for a row whose producer column no longer names the producer it was bound to", () => {
      const db = migrated();
      const id = pending(db);
      // Only direct SQL can do this; the approval decision names the bound producer.
      db.prepare("UPDATE project_event_subscriptions SET producer_automation_id = 'prod2' WHERE id = ?").run(id);
      expect(() => approve(db, id)).toThrow(/new approval decision/);
    });

    it("an INSERT straight into approved follows the same rule", () => {
      const db = migrated();
      const insert = (approvalId: string | null) => db.prepare(`INSERT INTO project_event_subscriptions
          (id, subscriber_automation_id, alias, event_name, event_version, producer_automation_id, producer_ref, status, approval_id, approved_digest, approved_at, approved_by, created_at, updated_at)
          VALUES ('direct', 'cons', 'tank', 'tank.low', 1, 'prod', 'prod', 'approved', ?, ?, 10, 'u-admin', 1, 1)`).run(approvalId, D1);
      expect(() => insert("forged")).toThrow(/new approval decision/);
    });
  });

  describe("an approved row", () => {
    it.each([
      ["rebinding the producer", "producer_automation_id = 'prod2', producer_ref = 'prod2'"],
      ["changing the event", "event_name = 'tank.high'"],
      ["changing the version", "event_version = 2"],
      ["changing the alias", "alias = 'renamed'"],
      ["moving the subscriber", "subscriber_automation_id = 'cons2'"],
      ["replacing the digest", `approved_digest = '${D2}'`],
      ["replacing the approval id", "approval_id = 'replacement'"],
      ["rewriting who approved", "approved_by = 'u-other'"],
      ["rewriting when", "approved_at = 99"],
    ])("cannot be changed in place: %s", (_what, set) => {
      const db = migrated();
      const id = pending(db);
      approve(db, id);
      const before = row(db, id);
      expect(() => db.exec(`UPDATE project_event_subscriptions SET ${set} WHERE id = '${id}'`)).toThrow(/in place|new approval decision|UNIQUE/);
      expect(row(db, id)).toEqual(before);
    });

    it("may change only its revision and time", () => {
      const db = migrated();
      const id = pending(db);
      approve(db, id);
      db.prepare("UPDATE project_event_subscriptions SET revision = revision + 1, updated_at = 5 WHERE id = ?").run(id);
      expect(row(db, id)).toMatchObject({ status: "approved", revision: 2, updated_at: 5 });
    });

    it("ends only with a journaled reduction decision naming its approval, and without changing its binding", () => {
      const db = migrated();
      const id = pending(db);
      const approval = approve(db, id);
      const plainEnd = () => db.prepare(`UPDATE project_event_subscriptions SET status = 'withdrawn', status_reason = 'admin',
        approval_id = NULL, approved_digest = NULL, approved_at = NULL, approved_by = NULL WHERE id = ?`).run(id);
      expect(plainEnd).toThrow(/journaled reduction/);
      // A decision without the journal intent is refused by the decisions table itself.
      expect(() => decision(db, id, { kind: "withdraw", digest: D1, ended: approval, reason: "admin", journalSeq: null })).toThrow(/CHECK/);
      // Nor can an addition kind end an approval.
      expect(() => decision(db, id, { kind: "bind", ended: approval, journalSeq: 3 })).toThrow(/CHECK/);
      // A decision for another approval does not count.
      decision(db, id, { kind: "withdraw", digest: D1, ended: "some-other-approval", reason: "admin", journalSeq: 3 });
      expect(plainEnd).toThrow(/journaled reduction/);
      // Ending and rebinding in one statement is refused.
      decision(db, id, { kind: "rebind", digest: D1, ended: approval, reason: "rebound", journalSeq: 4 });
      expect(() => db.prepare(`UPDATE project_event_subscriptions SET status = 'pending', status_reason = 'rebound', producer_automation_id = 'prod2', producer_ref = 'prod2',
        approval_id = NULL, approved_digest = NULL, approved_at = NULL, approved_by = NULL WHERE id = ?`).run(id)).toThrow(/without changing its binding/);
      plainEnd();
      expect(row(db, id)).toMatchObject({ status: "withdrawn", approval_id: null });
    });

    it("cannot be deleted, so neither automation can be deleted while it is in force", () => {
      const db = migrated();
      const id = pending(db);
      approve(db, id);
      expect(() => db.prepare("DELETE FROM project_event_subscriptions WHERE id = ?").run(id)).toThrow(/cannot be deleted/);
      expect(() => db.prepare("DELETE FROM automation_rules WHERE id = 'cons'").run()).toThrow(/cannot be deleted/);
      expect(() => db.prepare("DELETE FROM automation_rules WHERE id = 'prod'").run()).toThrow(/in place/);
      expect(row(db, id).status).toBe("approved");
      end(db, id, "unavailable", "producer-deleted");
      db.prepare("DELETE FROM automation_rules WHERE id = 'prod'").run();
      expect(row(db, id)).toMatchObject({ status: "unavailable", producer_automation_id: null, producer_ref: "prod" });
      db.prepare("DELETE FROM automation_rules WHERE id = 'cons'").run();
      expect(db.prepare("SELECT COUNT(*) FROM project_event_subscriptions").pluck().get()).toBe(0);
      // The decisions outlive both.
      expect(db.prepare("SELECT COUNT(*) FROM project_event_subscription_decisions WHERE subscription_id = ?").pluck().get(id)).toBe(2);
    });
  });

  describe("fan-out", () => {
    function full(db: DatabaseType): void {
      for (let i = 0; i < MAX_APPROVED_PER_PRODUCER_EVENT; i++) {
        const subscriber = `c${i}`;
        db.prepare("INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, created_at) VALUES (?, ?, '', 'script', 1, 1)").run(subscriber, subscriber);
        approve(db, pending(db, { subscriber, alias: "tank" }));
      }
    }

    it(`refuses a ${MAX_APPROVED_PER_PRODUCER_EVENT + 1}th approval of one producer event, and only of that event`, () => {
      const db = migrated();
      full(db);
      const extra = pending(db, { alias: "tank" });
      expect(() => approve(db, extra)).toThrow(/at most 32/);
      // Another version, event or producer is a different fan-out.
      approve(db, pending(db, { alias: "v2", version: 2 }));
      approve(db, pending(db, { alias: "high", event: "tank.high" }));
      approve(db, pending(db, { alias: "p2", producer: "prod2" }));
      // Once one approval ends, there is room again.
      const first = db.prepare("SELECT id FROM project_event_subscriptions WHERE producer_automation_id = 'prod' AND event_name = 'tank.low' AND event_version = 1 AND status = 'approved' LIMIT 1").pluck().get() as string;
      end(db, first);
      approve(db, extra);
    });

    it("covers an INSERT straight into approved", () => {
      const db = migrated();
      full(db);
      // The decision is valid, so only the fan-out guard stands in the way.
      db.prepare("INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, created_at) VALUES ('late', 'late', '', 'script', 1, 1)").run();
      const id = pending(db, { subscriber: "late", alias: "tank" });
      const approval = decision(db, id, { kind: "approve", digest: D1 });
      db.prepare("DELETE FROM project_event_subscriptions WHERE id = ?").run(id);
      expect(() => db.prepare(`INSERT INTO project_event_subscriptions
          (id, subscriber_automation_id, alias, event_name, event_version, producer_automation_id, producer_ref, status, approval_id, approved_digest, approved_at, approved_by, created_at, updated_at)
          VALUES (?, 'late', 'tank', 'tank.low', 1, 'prod', 'prod', 'approved', ?, ?, 10, 'u-admin', 1, 1)`).run(id, approval, D1)).toThrow(/at most 32/);
    });

    it.each([
      ["the producer", "prod2", "producer_automation_id = 'prod', producer_ref = 'prod'"],
      ["the event", "prod", "event_name = 'tank.low'"],
      ["the version", "prod", "event_version = 1"],
    ])("covers an update of %s into a full producer event, even without the identity guard", (_what, producer, set) => {
      const db = migrated();
      full(db);
      // Remove the other guard, so this proves the fan-out triggers on their own.
      db.exec("DROP TRIGGER project_event_subscriptions_approval_identity");
      const id = pending(db, { alias: "elsewhere", producer, event: producer === "prod" && set.includes("event_name") ? "tank.high" : "tank.low", version: set.includes("event_version") ? 2 : 1 });
      // Approved elsewhere first: the identity guard also forbids moving it in place.
      approve(db, id);
      expect(() => db.exec(`UPDATE project_event_subscriptions SET ${set} WHERE id = '${id}'`)).toThrow(/at most 32/);
    });
  });

  describe("decisions", () => {
    it("are append-only", () => {
      const db = migrated();
      const id = pending(db);
      decision(db, id, { kind: "bind" });
      expect(() => db.prepare("UPDATE project_event_subscription_decisions SET actor = 'someone-else'").run()).toThrow(/append-only/);
      expect(() => db.prepare("DELETE FROM project_event_subscription_decisions").run()).toThrow(/append-only/);
    });

    it("check kinds, digests, approval decisions and the journal sequence", () => {
      const db = migrated();
      const id = pending(db);
      expect(() => decision(db, id, { kind: "grant" })).toThrow(/CHECK/);
      expect(() => decision(db, id, { kind: "approve" })).toThrow(/CHECK/);
      expect(() => decision(db, id, { kind: "approve", digest: D1, ended: "x", journalSeq: 1 })).toThrow(/CHECK/);
      expect(() => decision(db, id, { kind: "withdraw", digest: "short" })).toThrow(/CHECK/);
      expect(() => decision(db, id, { kind: "withdraw", journalSeq: 0 })).toThrow(/CHECK/);
      expect(() => decision(db, id, { kind: "withdraw", at: 0 })).toThrow(/CHECK/);
    });
  });
});
