// src/db/migrations/030-event-subscriptions-rebind-after-withdrawal.test.ts — migration 030
// (F3-E2-C2): a withdrawn subscription cannot be approved by direct SQL, even with an
// approval decision that migration 029 would otherwise accept; after a rebind it can.
import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { runMigrations } from "../migration-runner.js";
import { migrations } from "./index.js";

const D1 = "a".repeat(64);

describe("migration 030 (rebind after withdrawal)", () => {
  it("is registered once, after 029", () => {
    expect(migrations.filter((m) => m.id === 30).map((m) => m.name)).toEqual(["event-subscriptions-rebind-after-withdrawal"]);
  });

  it("refuses withdrawn → approved even with a valid approval decision; a rebind first allows it", () => {
    const db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    runMigrations(db, migrations, { skipCheckpoint: true });
    for (const id of ["prod", "cons"]) db.prepare("INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, created_at) VALUES (?, ?, '', 'script', 1, 1)").run(id, id);
    db.prepare(`INSERT INTO project_event_subscriptions (id, subscriber_automation_id, alias, event_name, event_version, producer_automation_id, producer_ref, status, status_reason, created_at, updated_at)
      VALUES ('s1', 'cons', 'tank', 'tank.low', 1, 'prod', 'prod', 'withdrawn', 'admin', 1, 1)`).run();
    const approve = (approvalId: string) => {
      db.prepare(`INSERT INTO project_event_subscription_decisions (id, subscription_id, subscriber_automation_id, alias, producer_ref, event_name, event_version, kind, digest, actor, at)
        VALUES (?, 's1', 'cons', 'tank', 'prod', 'tank.low', 1, 'approve', ?, 'u-admin', 10)`).run(approvalId, D1);
      db.prepare(`UPDATE project_event_subscriptions SET status = 'approved', status_reason = NULL, approval_id = ?, approved_digest = ?, approved_at = 10, approved_by = 'u-admin' WHERE id = 's1'`).run(approvalId, D1);
    };
    expect(() => approve("ap1")).toThrow(/bound again/);
    db.prepare("UPDATE project_event_subscriptions SET status = 'pending', status_reason = 'rebound' WHERE id = 's1'").run();
    approve("ap2");
    expect(db.prepare("SELECT status FROM project_event_subscriptions WHERE id = 's1'").pluck().get()).toBe("approved");
  });
});
