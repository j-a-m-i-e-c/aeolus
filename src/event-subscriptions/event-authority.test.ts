// src/event-subscriptions/event-authority.test.ts — event approval reductions and the
// subscription store on a migrated database (F3-E2-C1), with the test journal stub: target
// checks, replay keyed by approval id, composite api.delete, recovery, the store's rules,
// and a property test that replaying a history onto any earlier copy never leaves an
// ended approval in force.
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import fc from "fast-check";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import { applyReduction, checkTargets, liveMachineAuthority, ReductionTargetError } from "../access/reductions.js";
import {
  installMachineAccess, MachineAccessError, unjournaledMachineAccessForTests, withAuthorityReduction,
} from "../access/service.js";
import {
  applyEventReductions, deletionReductions, liveEventApprovals, MAX_EVENT_REDUCTIONS, REPLAY_ACTOR, validEventTargets, withdrawAllApprovals,
  type EventReductionTargets,
} from "./event-authority.js";
import { createEventSubscriptionStore, EventSubscriptionError } from "./subscription-store.js";

const D1 = "a".repeat(64);
const D2 = "b".repeat(64);
let db: DatabaseType;
let clock = 1_000;
const store = () => createEventSubscriptionStore(db, { now: () => ++clock });

function migrated(): DatabaseType {
  const database = new Database(":memory:");
  database.pragma("foreign_keys = ON");
  runMigrations(database, migrations, { skipCheckpoint: true });
  for (const id of ["prod", "prod2", "cons", "cons2"]) {
    database.prepare("INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, created_at) VALUES (?, ?, '', 'script', 1, 1)").run(id, id);
  }
  return database;
}

function approved(subscriber = "cons", alias = "tank", producer = "prod", digest = D1) {
  const s = store();
  const bound = s.bind({ subscriberAutomationId: subscriber, alias, eventName: "tank.low", eventVersion: 1, producerAutomationId: producer }, "u-admin");
  return s.approve(bound.id, digest, "u-admin");
}
const rowOf = (id: string) => db.prepare("SELECT * FROM project_event_subscriptions WHERE id = ?").get(id) as Record<string, unknown>;
const decisions = (id: string) => db.prepare("SELECT kind, ended_approval_id, journal_seq, actor, reason FROM project_event_subscription_decisions WHERE subscription_id = ? ORDER BY seq").all(id);
const reduce = (targets: EventReductionTargets, journalSeq: number, replay = false) => db.transaction(() => applyEventReductions(db, targets, { journalSeq, replay }))();
const targetsFor = (id: string, approvalId: string, to: "withdrawn" | "stale" | "unavailable" | "pending" = "withdrawn", reason = "admin"): EventReductionTargets =>
  ({ reductions: [{ subscriptionId: id, approvalId, to, reason }], at: clock + 1, by: "u-admin", cause: "admin" });

beforeEach(() => { db = migrated(); });
afterEach(() => {
  installMachineAccess(unjournaledMachineAccessForTests);
  db.close();
});

describe("journaled event targets", () => {
  const valid = targetsFor("s1", "ap1");

  it("accepts well-formed targets and refuses every malformed field", () => {
    expect(validEventTargets(valid)).toBe(true);
    expect(checkTargets("event.subscriptions.reduce", valid as never).op).toBe("event.subscriptions.reduce");
    const bad: unknown[] = [
      null, [], { ...valid, at: 0 }, { ...valid, at: 1.5 }, { ...valid, by: "" }, { ...valid, cause: "whim" }, { ...valid, reductions: "s1" },
      { ...valid, reductions: [{ ...valid.reductions[0], subscriptionId: "" }] },
      { ...valid, reductions: [{ ...valid.reductions[0], approvalId: "x".repeat(201) }] },
      { ...valid, reductions: [{ ...valid.reductions[0], to: "approved", reason: "admin" }] },
      { ...valid, reductions: [{ ...valid.reductions[0], to: "withdrawn", reason: "producer-deleted" }] },
      { ...valid, reductions: [{ ...valid.reductions[0], to: "stale", reason: "admin" }] },
      { ...valid, reductions: Array.from({ length: MAX_EVENT_REDUCTIONS + 1 }, () => valid.reductions[0]) },
    ];
    for (const t of bad) {
      expect(validEventTargets(t), JSON.stringify(t)?.slice(0, 80)).toBe(false);
      expect(() => checkTargets("event.subscriptions.reduce", t as never)).toThrow(ReductionTargetError);
    }
    expect(validEventTargets({ ...valid, reductions: Array.from({ length: MAX_EVENT_REDUCTIONS }, () => valid.reductions[0]) })).toBe(true);
  });

  it("api.delete accepts records without events (written before E2), with null, or with valid events, and refuses bad events", () => {
    const base = { apiId: "api", automationId: "a", grantIds: [], at: 5, revokedBy: "u" };
    expect(checkTargets("api.delete", base).op).toBe("api.delete");
    expect(checkTargets("api.delete", { ...base, events: null }).op).toBe("api.delete");
    expect(checkTargets("api.delete", { ...base, events: valid }).op).toBe("api.delete");
    expect(() => checkTargets("api.delete", { ...base, events: { ...valid, cause: "whim" } })).toThrow(ReductionTargetError);
    expect(() => checkTargets("api.delete", { ...base, events: [] })).toThrow(ReductionTargetError);
  });
});

describe("applying an event reduction", () => {
  it("ends exactly the named approval, once, recording the journal sequence", () => {
    const row = approved();
    const approval = row.approval_id!;
    expect(reduce(targetsFor(row.id, approval), 7)).toBe(1);
    expect(rowOf(row.id)).toMatchObject({ status: "withdrawn", status_reason: "admin", approval_id: null, approved_digest: null });
    expect(decisions(row.id).at(-1)).toEqual({ kind: "withdraw", ended_approval_id: approval, journal_seq: 7, actor: "u-admin", reason: "admin" });
    // Idempotent: the same record again changes nothing and records nothing.
    expect(reduce(targetsFor(row.id, approval), 7, true)).toBe(0);
    expect(decisions(row.id)).toHaveLength(3);
  });

  it("never touches a newer approval of the same row", () => {
    const s = store();
    const first = approved();
    const firstApproval = first.approval_id!;
    reduce(targetsFor(first.id, firstApproval, "pending", "rebound"), 1);
    const again = s.approve(first.id, D2, "u-admin");
    expect(again.approval_id).not.toBe(firstApproval);
    // Replaying the old reduction cannot end the new approval.
    expect(reduce(targetsFor(first.id, firstApproval), 1, true)).toBe(0);
    expect(rowOf(first.id)).toMatchObject({ status: "approved", approval_id: again.approval_id, approved_digest: D2 });
  });

  it("records replayed decisions as the journal's, and a missing row or approval is a no-op", () => {
    const row = approved();
    expect(reduce(targetsFor("no-such-row", "x"), 2, true)).toBe(0);
    expect(reduce(targetsFor(row.id, "not-its-approval"), 2, true)).toBe(0);
    expect(reduce(targetsFor(row.id, row.approval_id!, "stale", "producer-contract-changed"), 2, true)).toBe(1);
    expect(decisions(row.id).at(-1)).toMatchObject({ kind: "stale", actor: REPLAY_ACTOR, journal_seq: 2 });
  });

  it("refuses to run without the sequence of the record that made it durable", () => {
    const row = approved();
    expect(() => applyEventReductions(db, targetsFor(row.id, row.approval_id!), { journalSeq: 0 })).toThrow(/journal sequence/);
    expect(() => applyReduction(db, { op: "event.subscriptions.reduce", targets: targetsFor(row.id, row.approval_id!) })).toThrow(ReductionTargetError);
    expect(rowOf(row.id).status).toBe("approved");
  });

  it("is a no-op on a database from before migration 029", () => {
    const old = new Database(":memory:");
    runMigrations(old, migrations.filter((m) => m.id <= 28), { skipCheckpoint: true });
    expect(applyEventReductions(old, targetsFor("s", "a"), { journalSeq: 1 })).toBe(0);
    expect(withdrawAllApprovals(old, 10, { journalSeq: 1 })).toBe(0);
    expect(liveEventApprovals(old)).toBe(0);
    expect(deletionReductions(old, "a", 1, "u")).toBeNull();
    old.close();
  });
});

describe("recovery and accounting", () => {
  it("access.recovery withdraws every approval given by then, and counts them as live authority", () => {
    const early = approved("cons", "early");
    const late = approved("cons2", "late");
    expect(liveMachineAuthority(db, clock)).toMatchObject({ eventApprovals: 2 });
    const effect = db.transaction(() => applyReduction(db, { op: "access.recovery", targets: { recoveryId: "r1", at: early.approved_at! } }, { journalSeq: 9 }))();
    expect(effect.eventApprovals).toBe(1);
    expect(rowOf(early.id)).toMatchObject({ status: "withdrawn", status_reason: "access-recovery" });
    expect(rowOf(late.id).status).toBe("approved");
    expect(decisions(early.id).at(-1)).toMatchObject({ kind: "recovery", journal_seq: 9 });
    expect(liveEventApprovals(db)).toBe(1);
  });

  it("access.recovery refuses to end an approval without a journal sequence", () => {
    approved();
    expect(() => db.transaction(() => applyReduction(db, { op: "access.recovery", targets: { recoveryId: "r", at: clock + 10 } }))()).toThrow(/journal sequence/);
    expect(liveEventApprovals(db)).toBe(1);
  });
});

describe("deleting an automation", () => {
  it("plans every approval it ends, as producer and as subscriber", () => {
    const asProducer = approved("cons", "tank", "prod");
    const asSubscriber = approved("prod", "back", "prod2");
    const pendingOnly = store().bind({ subscriberAutomationId: "cons2", alias: "x", eventName: "tank.low", eventVersion: 1, producerAutomationId: "prod" }, "u");
    const plan = deletionReductions(db, "prod", 50, "u-admin")!;
    expect(plan).toMatchObject({ at: 50, by: "u-admin", cause: "delete" });
    expect(plan.reductions).toEqual(expect.arrayContaining([
      { subscriptionId: asProducer.id, approvalId: asProducer.approval_id, to: "unavailable", reason: "producer-deleted" },
      { subscriptionId: asSubscriber.id, approvalId: asSubscriber.approval_id, to: "withdrawn", reason: "subscriber-deleted" },
    ]));
    expect(plan.reductions).toHaveLength(2);
    expect(validEventTargets(plan)).toBe(true);
    expect(deletionReductions(db, "cons2", 50, "u")).toBeNull();
    void pendingOnly;
  });

  it("a composite api.delete ends the event approvals with the API, and replays idempotently", () => {
    const row = approved();
    const events = deletionReductions(db, "prod", 60, "u-admin")!;
    const plan = { op: "api.delete" as const, targets: { apiId: "none", automationId: "prod", grantIds: [], at: 60, revokedBy: "u-admin", events } };
    expect(() => applyReduction(db, plan)).toThrow(ReductionTargetError);
    expect(db.transaction(() => applyReduction(db, plan, { journalSeq: 4 }))().eventApprovals).toBe(1);
    expect(rowOf(row.id)).toMatchObject({ status: "unavailable", status_reason: "producer-deleted" });
    expect(db.transaction(() => applyReduction(db, plan, { journalSeq: 4, replay: true }))().eventApprovals).toBe(0);
    // A record from before E2, without `events`, still applies exactly as before.
    const historical = { op: "api.delete" as const, targets: { apiId: "none", automationId: "prod", grantIds: [], at: 60, revokedBy: "u-admin" } };
    expect(db.transaction(() => applyReduction(db, historical))().eventApprovals).toBe(0);
  });
});

describe("the subscription store", () => {
  it("binds, approves and withdraws, one decision for each, the withdrawal through the journal", () => {
    const s = store();
    const bound = s.bind({ subscriberAutomationId: "cons", alias: "tank", eventName: "tank.low", eventVersion: 1, producerAutomationId: "prod" }, "u-admin");
    expect(bound).toMatchObject({ status: "pending", producer_ref: "prod" });
    const ok = s.approve(bound.id, D1, "u-admin");
    expect(ok).toMatchObject({ status: "approved", approved_digest: D1, approved_by: "u-admin" });
    expect(() => s.approve(bound.id, D1, "u-admin")).toThrow(EventSubscriptionError);
    expect(s.approvedFor("prod", "tank.low", 1).map((r) => r.id)).toEqual([bound.id]);
    const withdrawn = s.withdraw(bound.id, "u-admin");
    expect(withdrawn).toMatchObject({ status: "withdrawn", status_reason: "admin", approval_id: null });
    expect(s.decisions(bound.id).map((d) => [d.kind, d.journal_seq !== null])).toEqual([["bind", false], ["approve", false], ["withdraw", true]]);
    expect(s.withdraw(bound.id, "u-admin")).toMatchObject({ status: "withdrawn" });
    expect(s.decisions(bound.id)).toHaveLength(3);
  });

  it("rebinding an approved slot ends its approval through the journal, then records the new binding", () => {
    const s = store();
    const row = approved();
    const rebound = s.bind({ subscriberAutomationId: "cons", alias: "tank", eventName: "tank.high", eventVersion: 2, producerAutomationId: "prod2" }, "u-admin");
    expect(rebound).toMatchObject({ status: "pending", status_reason: "rebound", producer_automation_id: "prod2", event_name: "tank.high", event_version: 2, approval_id: null });
    expect(s.decisions(row.id).map((d) => ({ kind: d.kind, ended: d.ended_approval_id, journaled: d.journal_seq !== null, producer: d.producer_ref, event: `${d.event_name}@${d.event_version}` }))).toEqual([
      { kind: "bind", ended: null, journaled: false, producer: "prod", event: "tank.low@1" },
      { kind: "approve", ended: null, journaled: false, producer: "prod", event: "tank.low@1" },
      // The old side: the journaled end of the old approval, naming the old producer and event.
      { kind: "rebind", ended: row.approval_id, journaled: true, producer: "prod", event: "tank.low@1" },
      // The new side: the binding it now has. Not a reduction.
      { kind: "rebind", ended: null, journaled: false, producer: "prod2", event: "tank.high@2" },
    ]);
  });

  it("rebinding an unapproved slot is one non-reduction decision for the new binding", () => {
    const s = store();
    const bound = s.bind({ subscriberAutomationId: "cons", alias: "tank", eventName: "tank.low", eventVersion: 1, producerAutomationId: "prod" }, "u-admin");
    s.bind({ subscriberAutomationId: "cons", alias: "tank", eventName: "tank.low", eventVersion: 1, producerAutomationId: "prod2" }, "u-admin");
    expect(s.decisions(bound.id).map((d) => [d.kind, d.producer_ref, d.ended_approval_id])).toEqual([["bind", "prod", null], ["rebind", "prod2", null]]);
  });

  it("withdrawing an unapproved row is not a reduction: no journal, still one decision", () => {
    const s = store();
    const bound = s.bind({ subscriberAutomationId: "cons", alias: "tank", eventName: "tank.low", eventVersion: 1, producerAutomationId: "prod" }, "u-admin");
    let reduced = 0;
    installMachineAccess({ reduce: (_plan, apply) => { reduced += 1; return apply(1); }, suspended: () => false });
    expect(s.withdraw(bound.id, "u-admin")).toMatchObject({ status: "withdrawn" });
    expect(reduced).toBe(0);
  });

  it("refuses approval while machine access is suspended (E2-4)", () => {
    const s = store();
    const bound = s.bind({ subscriberAutomationId: "cons", alias: "tank", eventName: "tank.low", eventVersion: 1, producerAutomationId: "prod" }, "u-admin");
    installMachineAccess({ reduce: (_plan, apply) => apply(1), suspended: () => true });
    expect(() => s.approve(bound.id, D1, "u-admin")).toThrow(expect.objectContaining({ code: "suspended" }));
    expect(rowOf(bound.id).status).toBe("pending");
  });

  it("refuses to approve a row whose producer was deleted; it must be bound again", () => {
    const s = store();
    const bound = s.bind({ subscriberAutomationId: "cons", alias: "tank", eventName: "tank.low", eventVersion: 1, producerAutomationId: "prod" }, "u-admin");
    db.prepare("DELETE FROM automation_rules WHERE id = 'prod'").run();
    expect(() => s.approve(bound.id, D1, "u-admin")).toThrow(/no longer exists/);
  });

  it("a withdrawal the journal cannot record is refused, changing nothing (E2-3)", () => {
    const row = approved();
    installMachineAccess({
      reduce: () => { throw new MachineAccessError("unavailable", "the journal could not record this change"); },
      suspended: () => true,
    });
    expect(() => store().withdraw(row.id, "u-admin")).toThrow(MachineAccessError);
    expect(rowOf(row.id)).toMatchObject({ status: "approved", approval_id: row.approval_id });
    expect(decisions(row.id)).toHaveLength(2);
  });

  it("withAuthorityReduction never falls back to an unjournaled change for an event plan", () => {
    const row = approved();
    installMachineAccess({ reduce: () => { throw new MachineAccessError("unavailable", "journal unavailable"); }, suspended: () => true });
    const targets = targetsFor(row.id, row.approval_id!);
    expect(() => withAuthorityReduction(db, { op: "event.subscriptions.reduce", targets }, () => applyEventReductions(db, targets, { journalSeq: 1 }))).toThrow(MachineAccessError);
    const composite = { op: "api.delete" as const, targets: { apiId: "x", automationId: "prod", grantIds: [], at: 5, revokedBy: "u", events: targets } };
    expect(() => withAuthorityReduction(db, composite, () => 1)).toThrow(MachineAccessError);
    expect(rowOf(row.id).status).toBe("approved");
    // Recovery withdraws event approvals too: it never falls back either, and its body never runs.
    let ran = false;
    expect(() => withAuthorityReduction(db, { op: "access.recovery", targets: { recoveryId: "r", at: clock + 10 } }, () => {
      ran = true;
      return applyReduction(db, { op: "access.recovery", targets: { recoveryId: "r", at: clock + 10 } }, { journalSeq: 1 });
    })).toThrow(MachineAccessError);
    expect(ran).toBe(false);
    expect(rowOf(row.id)).toMatchObject({ status: "approved", approval_id: row.approval_id });
    // A session revocation still falls back, as H3b decided.
    expect(withAuthorityReduction(db, { op: "sessions.revoke", targets: { sessionIds: [], userId: null, at: 5 } }, () => "made")).toBe("made");
  });
});

describe("replay onto an earlier copy (property)", () => {
  type Step = { kind: "approve"; slot: number } | { kind: "end"; slot: number; to: "withdrawn" | "stale" | "unavailable" | "pending" } | { kind: "snapshot" };
  const step: fc.Arbitrary<Step> = fc.oneof(
    fc.record({ kind: fc.constant("approve" as const), slot: fc.integer({ min: 0, max: 3 }) }),
    fc.record({ kind: fc.constant("end" as const), slot: fc.integer({ min: 0, max: 3 }), to: fc.constantFrom("withdrawn" as const, "stale" as const, "unavailable" as const, "pending" as const) }),
    fc.record({ kind: fc.constant("snapshot" as const) }),
  );
  const REASON = { withdrawn: "admin", stale: "producer-contract-changed", unavailable: "producer-not-declaring", pending: "rebound" } as const;

  it("never leaves an approval in force that the live history ended", () => {
    // Migrated once; each run starts from a copy of that image.
    const template = migrated().serialize();
    fc.assert(fc.property(fc.array(step, { minLength: 1, maxLength: 30 }), (steps) => {
      db.close();
      db = new Database(template);
      db.pragma("foreign_keys = ON");
      const s = store();
      const slots = [0, 1, 2, 3].map((i) => s.bind({ subscriberAutomationId: i % 2 ? "cons" : "cons2", alias: `a${i}`, eventName: "tank.low", eventVersion: 1, producerAutomationId: i < 2 ? "prod" : "prod2" }, "u").id);
      const journal: Array<{ seq: number; targets: EventReductionTargets }> = [];
      const ended = new Set<string>();
      const snapshots: Array<{ image: Buffer; epoch: number }> = [{ image: db.serialize(), epoch: 0 }];
      for (const st of steps) {
        if (st.kind === "snapshot") { snapshots.push({ image: db.serialize(), epoch: journal.length }); continue; }
        const row = s.get(slots[st.slot]!)!;
        if (st.kind === "approve") {
          // A withdrawn row is bound again first (§6.2).
          if (row.status === "withdrawn") s.bind({ subscriberAutomationId: row.subscriber_automation_id, alias: row.alias, eventName: "tank.low", eventVersion: 1, producerAutomationId: row.producer_automation_id! }, "u");
          if (row.status !== "approved") s.approve(row.id, D1, "u");
          continue;
        }
        if (row.status !== "approved") continue;
        const targets = targetsFor(row.id, row.approval_id!, st.to, REASON[st.to]);
        const seq = journal.length + 1;
        journal.push({ seq, targets });
        reduce(targets, seq);
        ended.add(row.approval_id!);
      }
      // Restore each copy and replay what it missed, as startup does.
      for (const snapshot of snapshots) {
        const copy = new Database(snapshot.image);
        copy.pragma("foreign_keys = ON");
        copy.transaction(() => {
          for (const entry of journal.filter((e) => e.seq > snapshot.epoch)) applyEventReductions(copy, entry.targets, { journalSeq: entry.seq, replay: true });
        })();
        const inForce = copy.prepare("SELECT approval_id FROM project_event_subscriptions WHERE status = 'approved'").pluck().all() as string[];
        for (const approval of inForce) expect(ended.has(approval)).toBe(false);
        // Nothing replay did can widen: what is approved after replay was approved in the copy.
        const copyApproved = new Database(snapshot.image).prepare("SELECT approval_id FROM project_event_subscriptions WHERE status = 'approved'").pluck().all() as string[];
        for (const approval of inForce) expect(copyApproved).toContain(approval);
        copy.close();
      }
    }), { numRuns: 150 });
  }, 60_000);
});
