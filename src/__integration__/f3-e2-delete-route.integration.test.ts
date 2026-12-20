// src/__integration__/f3-e2-delete-route.integration.test.ts — F3-E2-C1: DELETE
// /api/automations/:id through the real routes ends the event approvals of the automation
// it deletes, as producer and as subscriber, in the delete's own transaction. Without that
// the database refuses the delete (an approved subscription cannot be deleted, nor its
// producer nulled). Runs on the test journal stub; the real journal is covered by
// event-subscriptions/event-journal.test.ts.
import { describe, it, expect, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { EventEmitter } from "node:events";
import request from "supertest";
import type { Express } from "express";
import { createTestApp, createAuthToken, cleanup } from "../__test-helpers__/index.js";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import type { AutomationEngine } from "../automations/automation-engine.js";
import { createEventSubscriptionStore } from "../event-subscriptions/subscription-store.js";

vi.mock("../db/database.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../db/database.js")>();
  return { ...original, getDatabase: () => testDb };
});
let testDb: DatabaseType;
vi.mock("../logger.js", () => ({
  default: {
    info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn(),
    child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn() }),
  },
}));

const admin = () => `Bearer ${createAuthToken({ userId: "u-admin", username: "admin", role: "admin" })}`;
const D1 = "a".repeat(64);

describe("F3-E2-C1: deleting an automation ends its event approvals", () => {
  let db: DatabaseType;
  let app: Express;
  afterEach(() => cleanup({ engines: [app.locals.engine as AutomationEngine], databases: [db] }));

  function boot(): void {
    db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    runMigrations(db, migrations, { skipCheckpoint: true });
    db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u-admin', 'admin', 'x', 'admin', 1)").run();
    testDb = db;
    app = createTestApp(db, new EventEmitter());
  }
  async function create(name: string): Promise<string> {
    const res = await request(app).post("/api/automations").set("Authorization", admin())
      .send({ name, ruleType: "script", triggerType: "none", project: { files: [{ path: "logic/index.ts", content: "export default async function run() {}\n" }] } });
    expect(res.status, JSON.stringify(res.body)).toBe(200);
    return res.body.id as string;
  }
  const revisionOf = (id: string) => (db.prepare("SELECT revision FROM automation_rules WHERE id = ?").get(id) as { revision: number }).revision;
  const remove = (id: string) => request(app).delete(`/api/automations/${id}`).set("Authorization", admin()).set("If-Match", `"${revisionOf(id)}"`);
  const rowOf = (id: string) => db.prepare("SELECT status, status_reason, producer_automation_id, producer_ref FROM project_event_subscriptions WHERE id = ?").get(id);
  function approve(subscriber: string, producer: string, alias: string) {
    const store = createEventSubscriptionStore(db);
    const bound = store.bind({ subscriberAutomationId: subscriber, alias, eventName: "tank.low", eventVersion: 1, producerAutomationId: producer }, "u-admin");
    return store.approve(bound.id, D1, "u-admin");
  }

  it("deleting the producer makes its subscriptions unavailable and keeps them, with the producer recorded", async () => {
    boot();
    const producer = await create("Producer");
    const consumer = await create("Consumer");
    const row = approve(consumer, producer, "tank");
    expect((await remove(producer)).status).toBe(200);
    expect(rowOf(row.id)).toEqual({ status: "unavailable", status_reason: "producer-deleted", producer_automation_id: null, producer_ref: producer });
    expect(db.prepare("SELECT kind, journal_seq FROM project_event_subscription_decisions WHERE subscription_id = ? ORDER BY seq").all(row.id))
      .toEqual([{ kind: "bind", journal_seq: null }, { kind: "approve", journal_seq: null }, { kind: "unavailable", journal_seq: expect.any(Number) }]);
  });

  it("deleting the subscriber ends its approvals, then removes its rows; the decisions remain", async () => {
    boot();
    const producer = await create("Producer");
    const consumer = await create("Consumer");
    const row = approve(consumer, producer, "tank");
    expect((await remove(consumer)).status).toBe(200);
    expect(rowOf(row.id)).toBeUndefined();
    expect(db.prepare("SELECT kind, reason FROM project_event_subscription_decisions WHERE subscription_id = ? ORDER BY seq").all(row.id).at(-1))
      .toEqual({ kind: "subscriber-deleted", reason: "subscriber-deleted" });
    // The producer is unaffected.
    expect(db.prepare("SELECT COUNT(*) FROM automation_rules WHERE id = ?").pluck().get(producer)).toBe(1);
  });

  it("a stale revision refuses the delete and ends nothing", async () => {
    boot();
    const producer = await create("Producer");
    const consumer = await create("Consumer");
    const row = approve(consumer, producer, "tank");
    const res = await request(app).delete(`/api/automations/${producer}`).set("Authorization", admin()).set("If-Match", `"${revisionOf(producer) + 5}"`);
    expect(res.status).toBe(409);
    expect(rowOf(row.id)).toMatchObject({ status: "approved", producer_automation_id: producer });
  });
});
