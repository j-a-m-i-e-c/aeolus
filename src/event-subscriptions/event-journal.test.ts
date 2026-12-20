// src/event-subscriptions/event-journal.test.ts — event approval reductions through the real
// H3a journal on disposable installations on disk (F3-E2-C1): what the journal records,
// restored databases, journal write failures, crash points, the composite api.delete,
// recovery in both modes, H2 key rotation, an old journal on the extended code, and that
// no start or recovery ever widens authority.
//
// A "restore" puts a consistent copy (VACUUM INTO) of an earlier database back while the
// journal and keyring stay as they are, which is what restoring a database backup does.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import { createKeyringExclusive, generateKeyring, keyById, loadKeyring, newKeyId, replaceKeyringAtomic, type Keyring } from "../secrets/keyring.js";
import { compileProjectApi } from "../project-api/api-compiler.js";
import { createProjectApiStore, type AuditContext } from "../project-api/publication-store.js";
import { createApiAccessStore } from "../project-api/access-store.js";
import { journalDir, readJournal, type VerifiedJournal } from "../access/journal.js";
import { installMachineAccess, MachineAccessError, MachineAccessService, SimulatedCrash, unjournaledMachineAccessForTests, type AccessPoint } from "../access/service.js";
import { createEventSubscriptionStore, type SubscriptionRow } from "./subscription-store.js";
import { deletionReductions, REPLAY_ACTOR } from "./event-authority.js";
import express from "express";
import { createAutomationRoutes } from "../api/routes/automation.routes.js";
import { errorHandler } from "../api/middleware/error-handler.js";

vi.mock("../logger.js", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const ADMIN: AuditContext = { actor: { userId: "u-admin", username: "admin" }, requestId: "req-admin" };
const D1 = "a".repeat(64);

interface Site { root: string; dbPath: string; secretsDir: string; keyringFile: string; db: DatabaseType; service: MachineAccessService | null }
let site: Site;

function openDb(file: string): DatabaseType {
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  return db;
}

function createSite(upTo = Infinity): Site {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aeolus-events-journal-"));
  const dbPath = path.join(root, "data", "aeolus.db");
  const secretsDir = path.join(root, "secrets");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.mkdirSync(secretsDir, { recursive: true });
  const keyringFile = path.join(secretsDir, "keyring.json");
  createKeyringExclusive(keyringFile, generateKeyring());
  const db = openDb(dbPath);
  runMigrations(db, migrations.filter((m) => m.id <= upTo), { skipCheckpoint: true });
  db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u-admin', 'admin', 'x', 'admin', 1)").run();
  for (const id of ["prod", "cons", "cons2", "other"]) {
    db.prepare(`INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, authored_unrestricted, revision, created_at)
      VALUES (?, ?, 't', 'script', 1, 1, 1, 1)`).run(id, id);
  }
  return { root, dbPath, secretsDir, keyringFile, db, service: null };
}

function start(options: { fault?: (point: AccessPoint) => void } = {}): MachineAccessService {
  site.service = new MachineAccessService(site.db, { secretsDir: site.secretsDir, keyringFile: site.keyringFile, keyring: loadKeyring(site.keyringFile), ...options }).start();
  installMachineAccess(site.service);
  return site.service;
}
function restart(options: { fault?: (point: AccessPoint) => void } = {}): MachineAccessService {
  site.db.close();
  site.db = openDb(site.dbPath);
  return start(options);
}
function copyDatabase(name: string): string {
  const file = path.join(site.root, `${name}.db`);
  site.db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  return file;
}
function restoreDatabase(copy: string, options: { migrateTo?: number } = {}): MachineAccessService {
  site.db.close();
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(site.dbPath + suffix, { force: true });
  fs.copyFileSync(copy, site.dbPath);
  site.db = openDb(site.dbPath);
  // The backend migrates before it starts machine access.
  if (options.migrateTo) runMigrations(site.db, migrations.filter((m) => m.id <= options.migrateTo!), { skipCheckpoint: true });
  return start();
}
const crashAt = (point: AccessPoint) => (reached: AccessPoint) => {
  if (reached === point) throw new SimulatedCrash(`simulated crash at ${point}`);
};
const failIntent = (reached: AccessPoint) => {
  if (reached === "segment-temp-written") throw new Error("ENOSPC: no space left on device");
};
/** Retire the active H2 key and activate a new one; the next append starts a new segment. */
function rotateRootKey(): void {
  const ring = loadKeyring(site.keyringFile);
  const now = Date.now();
  const next: Keyring = {
    ...ring,
    keys: [
      ...ring.keys.map((key) => (key.status === "active" ? { ...key, status: "retired" as const, retiredAt: now } : key)),
      { id: `${newKeyId(now)}${randomBytes(2).toString("hex")}`, key: randomBytes(32).toString("base64"), status: "active", createdAt: now, activatedAt: now, retiredAt: null },
    ],
  };
  replaceKeyringAtomic(site.keyringFile, next);
}
function journal(): VerifiedJournal {
  const ring = loadKeyring(site.keyringFile);
  const read = readJournal(journalDir(site.secretsDir), (id) => keyById(ring, id), ring.installationId);
  if (read.status !== "ok") throw new Error(`expected a trusted journal, got ${JSON.stringify(read)}`);
  return read.journal;
}
const segmentFiles = () => fs.readdirSync(journalDir(site.secretsDir)).filter((n) => n.endsWith(".jsonl")).sort();
const state = () => site.db.prepare("SELECT epoch, suspended, suspended_reason FROM machine_access_state").get() as { epoch: number; suspended: number; suspended_reason: string | null };

const subs = () => createEventSubscriptionStore(site.db);
let aliasCounter = 0;
function approve(subscriber = "cons", producer = "prod"): SubscriptionRow {
  const s = subs();
  const bound = s.bind({ subscriberAutomationId: subscriber, alias: `a${++aliasCounter}`, eventName: "tank.low", eventVersion: 1, producerAutomationId: producer }, "u-admin");
  return s.approve(bound.id, D1, "u-admin");
}
const rowOf = (id: string) => site.db.prepare("SELECT * FROM project_event_subscriptions WHERE id = ?").get(id) as SubscriptionRow | undefined;
const approvedIds = () => site.db.prepare("SELECT approval_id FROM project_event_subscriptions WHERE status = 'approved' ORDER BY approval_id").pluck().all() as string[];
const decisionsOf = (id: string) => site.db.prepare("SELECT kind, ended_approval_id, journal_seq, actor, reason FROM project_event_subscription_decisions WHERE subscription_id = ? ORDER BY seq")
  .all(id) as Array<{ kind: string; ended_approval_id: string | null; journal_seq: number | null; actor: string; reason: string | null }>;
/** Start, and check the start did not widen authority: everything approved after was approved before. */
function startNoWider(begin: () => MachineAccessService, before: string[]): MachineAccessService {
  const service = begin();
  for (const approval of approvedIds()) expect(before).toContain(approval);
  return service;
}

async function publishApi(automationId: string): Promise<{ apiId: string; grantIds: string[] }> {
  const store = createProjectApiStore(site.db);
  store.setSlug(automationId, `api-${automationId}`, ADMIN);
  const api = (await compileProjectApi([
    { path: "api/routes.json", content: JSON.stringify({ version: 1, routes: [{ id: "level", method: "GET", path: "/level", handler: "getLevel", response: { type: "object" } }] }) },
    { path: "api/handlers.ts", content: "export function getLevel() { return { level: 1 }; }" },
  ]))!;
  const revision = (site.db.prepare("SELECT revision FROM automation_rules WHERE id = ?").get(automationId) as { revision: number }).revision;
  store.publish(automationId, api, revision, api.contentHash, ADMIN);
  const access = createApiAccessStore(site.db);
  const client = access.createClient(`Client ${automationId}`, ADMIN);
  access.issueKey(client.id, null, ADMIN);
  const grant = access.grant(client.id, automationId, "level", ADMIN);
  return { apiId: grant.apiId, grantIds: [grant.id] };
}
const grantRevoked = (id: string) => site.db.prepare("SELECT revoke_reason FROM api_grants WHERE id = ?").pluck().get(id) as string | null;

/** Delete an automation as the DELETE route does: one plan for its API and its event approvals. */
function deleteAutomation(id: string): void {
  const events = deletionReductions(site.db, id, Date.now(), "u-admin");
  createProjectApiStore(site.db).deleteWithAutomation(id, ADMIN, () => {
    site.db.prepare("DELETE FROM automation_rules WHERE id = ?").run(id);
  }, events);
}

beforeEach(() => {
  site = createSite();
  aliasCounter = 0;
});
afterEach(() => {
  installMachineAccess(unjournaledMachineAccessForTests);
  try { site.db.close(); } catch { /* already closed */ }
  fs.rmSync(site.root, { recursive: true, force: true });
});

describe("a journaled withdrawal", () => {
  it("is one intent, and its decision names that intent's sequence", () => {
    start();
    const row = approve();
    subs().withdraw(row.id, "u-admin");
    const entry = journal().entries.at(-1)!;
    expect(entry).toMatchObject({ op: "event.subscriptions.reduce", status: "committed", targets: { cause: "admin", reductions: [{ subscriptionId: row.id, approvalId: row.approval_id, to: "withdrawn" }] } });
    expect(journal().entries).toHaveLength(1);
    expect(state().epoch).toBe(entry.seq);
    expect(decisionsOf(row.id).at(-1)).toMatchObject({ kind: "withdraw", ended_approval_id: row.approval_id, journal_seq: entry.seq, actor: "u-admin" });
    // Binding and approving are additions: never journaled.
    approve();
    expect(journal().entries).toHaveLength(1);
  });
});

describe("rebinding an approved subscription", () => {
  const rebind = (row: SubscriptionRow, producer: string) =>
    subs().bind({ subscriberAutomationId: row.subscriber_automation_id, alias: row.alias, eventName: "tank.high", eventVersion: 2, producerAutomationId: producer }, "u-admin");

  it("journals the end of the old approval and records the new binding, in one transaction", () => {
    start();
    const row = approve("cons", "prod");
    rebind(row, "other");
    const entry = journal().entries.at(-1)!;
    expect(journal().entries).toHaveLength(1);
    expect(entry).toMatchObject({ op: "event.subscriptions.reduce", status: "committed", targets: { reductions: [{ subscriptionId: row.id, approvalId: row.approval_id, to: "pending", reason: "rebound" }] } });
    const history = site.db.prepare(`SELECT kind, producer_ref, event_name, event_version, ended_approval_id, journal_seq
      FROM project_event_subscription_decisions WHERE subscription_id = ? ORDER BY seq`).all(row.id);
    expect(history.slice(2)).toEqual([
      { kind: "rebind", producer_ref: "prod", event_name: "tank.low", event_version: 1, ended_approval_id: row.approval_id, journal_seq: entry.seq },
      { kind: "rebind", producer_ref: "other", event_name: "tank.high", event_version: 2, ended_approval_id: null, journal_seq: null },
    ]);
    expect(rowOf(row.id)).toMatchObject({ status: "pending", producer_automation_id: "other", event_name: "tank.high", event_version: 2 });
  });

  it("a failure in the transaction rolls back both, and the aborted intent is never replayed", () => {
    start();
    const row = approve("cons", "prod");
    const before = decisionsOf(row.id).length;
    // A producer that does not exist: the binding update fails after the reduction applied.
    expect(() => rebind(row, "no-such-automation")).toThrow(/FOREIGN KEY/);
    expect(rowOf(row.id)).toMatchObject({ status: "approved", approval_id: row.approval_id, producer_automation_id: "prod", event_name: "tank.low" });
    expect(decisionsOf(row.id)).toHaveLength(before);
    expect(journal().entries).toMatchObject([{ status: "aborted" }]);
    expect(restart().suspended()).toBe(false);
    expect(rowOf(row.id)).toMatchObject({ status: "approved", approval_id: row.approval_id });
  });

  it("replay ends only the exact old approval and never recreates the new binding", () => {
    start();
    const row = approve("cons", "prod");
    const backup = copyDatabase("before-rebind");
    rebind(row, "other");
    // Live: approve the new binding, then restart: replaying onto it changes nothing.
    const renewed = subs().approve(row.id, D1, "u-admin");
    restart();
    expect(rowOf(row.id)).toMatchObject({ status: "approved", approval_id: renewed.approval_id, producer_automation_id: "other" });

    // Restore the copy from before the rebind: the old approval is ended again, on the old binding.
    startNoWider(() => restoreDatabase(backup), [row.approval_id!]);
    expect(rowOf(row.id)).toMatchObject({ status: "pending", status_reason: "rebound", approval_id: null, producer_automation_id: "prod", event_name: "tank.low", event_version: 1 });
    const replayed = decisionsOf(row.id).filter((d) => d.actor === REPLAY_ACTOR);
    expect(replayed).toEqual([{ kind: "rebind", ended_approval_id: row.approval_id, journal_seq: 1, actor: REPLAY_ACTOR, reason: "rebound" }]);
    // Nothing names the new producer in the restored database.
    expect(site.db.prepare("SELECT COUNT(*) FROM project_event_subscription_decisions WHERE producer_ref = 'other'").pluck().get()).toBe(0);
  });
});

describe("a restored database", () => {
  it("cannot bring a withdrawn approval back: replay ends it again, naming the intent, and access is suspended", () => {
    start();
    const row = approve();
    const kept = approve("cons2");
    const backup = copyDatabase("before");
    subs().withdraw(row.id, "u-admin");
    const seq = journal().entries.at(-1)!.seq;

    const service = startNoWider(() => restoreDatabase(backup), [row.approval_id!, kept.approval_id!]);
    expect(service.status()).toMatchObject({ suspended: true, reason: "restore-detected", invalidates: { eventApprovals: 1 } });
    expect(rowOf(row.id)).toMatchObject({ status: "withdrawn", status_reason: "admin", approval_id: null });
    expect(decisionsOf(row.id).at(-1)).toEqual({ kind: "withdraw", ended_approval_id: row.approval_id, journal_seq: seq, actor: REPLAY_ACTOR, reason: "admin" });
    // The approval nothing ended stays as the live system had it.
    expect(approvedIds()).toEqual([kept.approval_id]);
    // Starting again replays nothing more.
    restart();
    expect(decisionsOf(row.id).filter((d) => d.ended_approval_id === row.approval_id)).toHaveLength(1);
  });

  it("a copy taken with no later reduction starts normally, its approvals as they were", () => {
    start();
    const row = approve();
    const backup = copyDatabase("before");
    approve("cons2");
    const service = restoreDatabase(backup);
    expect(service.suspended()).toBe(false);
    expect(approvedIds()).toEqual([row.approval_id]);
  });
});

describe("a journal write failure", () => {
  it("during a withdrawal refuses it, changing nothing, and suspends trusted delivery", () => {
    start();
    const row = approve();
    rotateRootKey();
    const service = start({ fault: failIntent });
    expect(() => subs().withdraw(row.id, "u-admin")).toThrow(/could not record this change/);
    expect(rowOf(row.id)).toMatchObject({ status: "approved", approval_id: row.approval_id });
    expect(decisionsOf(row.id).map((d) => d.kind)).toEqual(["bind", "approve"]);
    expect(service.suspended()).toBe(true);
    expect(state()).toMatchObject({ suspended: 1, suspended_reason: "journal-unwritable" });
    // Further reductions are refused while it lasts; so are approvals (E2-4).
    expect(() => subs().withdraw(row.id, "u-admin")).toThrow(MachineAccessError);
    const other = subs().bind({ subscriberAutomationId: "cons2", alias: "z", eventName: "tank.low", eventVersion: 1, producerAutomationId: "prod" }, "u-admin");
    expect(() => subs().approve(other.id, D1, "u-admin")).toThrow(/suspended/);
  });

  it("during the delete of an automation with event approvals and an API refuses the whole delete", async () => {
    start();
    const api = await publishApi("prod");
    const row = approve();
    rotateRootKey();
    start({ fault: failIntent });
    expect(() => deleteAutomation("prod")).toThrow(MachineAccessError);
    expect(site.db.prepare("SELECT COUNT(*) FROM automation_rules WHERE id = 'prod'").pluck().get()).toBe(1);
    expect(grantRevoked(api.grantIds[0]!)).toBeNull();
    expect(rowOf(row.id)).toMatchObject({ status: "approved", approval_id: row.approval_id });
  });

  it("after a restart with a writable journal: the suspension lifts, nothing was reduced, and the withdrawal then journals", () => {
    start();
    const row = approve();
    rotateRootKey();
    start({ fault: failIntent });
    expect(() => subs().withdraw(row.id, "u-admin")).toThrow(MachineAccessError);
    const service = restart();
    expect(service.suspended()).toBe(false);
    expect(rowOf(row.id)).toMatchObject({ status: "approved", approval_id: row.approval_id });
    expect(journal().entries).toEqual([]);
    subs().withdraw(row.id, "u-admin");
    expect(decisionsOf(row.id).at(-1)).toMatchObject({ kind: "withdraw", journal_seq: journal().entries.at(-1)!.seq });
  });

  it("restoring an older database after that failure brings back no approval the live system ended", () => {
    start();
    const a = approve();
    const b = approve("cons2");
    const backup = copyDatabase("before-any");
    subs().withdraw(a.id, "u-admin");
    rotateRootKey();
    start({ fault: failIntent });
    expect(() => subs().withdraw(b.id, "u-admin")).toThrow(MachineAccessError);
    restart();
    // Live: a ended (journaled); b never ended. The copy has both approved.
    const service = startNoWider(() => restoreDatabase(backup), [a.approval_id!, b.approval_id!]);
    expect(service.status().reason).toBe("restore-detected");
    expect(rowOf(a.id)!.status).toBe("withdrawn");
    expect(approvedIds()).toEqual([b.approval_id]);
  });
});

describe("a crash during a withdrawal", () => {
  it.each(["after-intent", "in-transaction", "after-db-commit", "after-mark"] as const)("at %s: after a restart it is withdrawn once, not suspended", (point) => {
    start();
    const row = approve();
    start({ fault: crashAt(point) });
    expect(() => subs().withdraw(row.id, "u-admin")).toThrow(SimulatedCrash);
    const service = restart();
    expect(service.suspended()).toBe(false);
    expect(rowOf(row.id)).toMatchObject({ status: "withdrawn", approval_id: null });
    const ending = decisionsOf(row.id).filter((d) => d.ended_approval_id === row.approval_id);
    expect(ending).toHaveLength(1);
    expect(ending[0]!.journal_seq).toBe(1);
    expect(journal().entries).toMatchObject([{ seq: 1, op: "event.subscriptions.reduce", status: "committed" }]);
    expect(state().epoch).toBe(1);
  });
});

describe("deleting an automation with an API and event approvals", () => {
  it("is one api.delete intent carrying the event reductions; a restored copy has them all re-applied", async () => {
    start();
    const api = await publishApi("prod");
    const asProducer = approve("cons", "prod");
    const asSubscriber = approve("prod", "other");
    const backup = copyDatabase("before-delete");
    const before = journal().entries.length;
    deleteAutomation("prod");

    const entries = journal().entries;
    expect(entries).toHaveLength(before + 1);
    const entry = entries.at(-1)!;
    expect(entry).toMatchObject({ op: "api.delete", status: "committed", targets: { apiId: api.apiId, events: { cause: "delete" } } });
    expect((entry.targets.events as { reductions: unknown[] }).reductions).toHaveLength(2);
    expect(rowOf(asProducer.id)).toMatchObject({ status: "unavailable", status_reason: "producer-deleted", producer_automation_id: null, producer_ref: "prod" });
    expect(rowOf(asSubscriber.id)).toBeUndefined();
    for (const id of [asProducer.id, asSubscriber.id]) expect(decisionsOf(id).at(-1)).toMatchObject({ journal_seq: entry.seq });

    startNoWider(() => restoreDatabase(backup), [asProducer.approval_id!, asSubscriber.approval_id!]);
    expect(grantRevoked(api.grantIds[0]!)).toBe("api-deleted");
    expect(rowOf(asProducer.id)).toMatchObject({ status: "unavailable", status_reason: "producer-deleted" });
    expect(rowOf(asSubscriber.id)).toMatchObject({ status: "withdrawn", status_reason: "subscriber-deleted" });
    expect(decisionsOf(asSubscriber.id).at(-1)).toMatchObject({ actor: REPLAY_ACTOR, journal_seq: entry.seq });
    expect(approvedIds()).toEqual([]);
  });

  it("through the real DELETE route, with Project APIs wired as in src/index.ts, is that one composite intent", async () => {
    start();
    const api = await publishApi("prod");
    const row = approve("cons", "prod");
    const app = express();
    app.use((req, _res, next) => { (req as unknown as { user: unknown }).user = { userId: "u-admin", username: "admin", role: "admin", groupId: null }; next(); });
    const engine = { register: vi.fn(), unregister: vi.fn(), getRule: () => undefined, hasCronTimer: () => true };
    app.use("/api/automations", createAutomationRoutes(
      engine as never, site.db, {} as never, {} as never, {} as never, "", () => (_req, _res, next) => next(), {} as never,
      undefined, undefined, undefined, undefined, createProjectApiStore(site.db),
    ));
    app.use(errorHandler);
    const server = app.listen(0);
    try {
      const revision = site.db.prepare("SELECT revision FROM automation_rules WHERE id = 'prod'").pluck().get() as number;
      const res = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/automations/prod`, { method: "DELETE", headers: { "If-Match": `"${revision}"` } });
      expect(res.status).toBe(200);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
    const entry = journal().entries.at(-1)!;
    expect(journal().entries.map((e) => e.op)).toEqual(["api.delete"]);
    expect(entry.targets).toMatchObject({ apiId: api.apiId, events: { cause: "delete", reductions: [{ subscriptionId: row.id, approvalId: row.approval_id, to: "unavailable" }] } });
    expect(rowOf(row.id)).toMatchObject({ status: "unavailable", producer_automation_id: null });
  });

  it("without an API is one event.subscriptions.reduce intent", () => {
    start();
    const row = approve("cons", "prod");
    deleteAutomation("prod");
    expect(journal().entries.map((e) => e.op)).toEqual(["event.subscriptions.reduce"]);
    expect(rowOf(row.id)).toMatchObject({ status: "unavailable", status_reason: "producer-deleted" });
  });

  it("with an API but no event approvals writes the api.delete record exactly as before E2", async () => {
    start();
    await publishApi("prod");
    deleteAutomation("prod");
    const entry = journal().entries.at(-1)!;
    expect(entry.op).toBe("api.delete");
    expect(entry.targets).not.toHaveProperty("events");
  });

  it.each(["after-intent", "in-transaction", "after-db-commit"] as const)("a crash at %s still ends every approval at the next start", async (point) => {
    start();
    const api = await publishApi("prod");
    const row = approve("cons", "prod");
    start({ fault: crashAt(point) });
    expect(() => deleteAutomation("prod")).toThrow(SimulatedCrash);
    restart();
    // Replayed before the delete committed (revoked), or deleted with its API after it.
    const grant = site.db.prepare("SELECT revoke_reason FROM api_grants WHERE id = ?").get(api.grantIds[0]!) as { revoke_reason: string | null } | undefined;
    if (grant) expect(grant.revoke_reason).toBe("api-deleted");
    expect(rowOf(row.id)!.status).toBe("unavailable");
    expect(approvedIds()).toEqual([]);
  });
});

describe("access recovery", () => {
  it("journaled: withdraws every approval; a database copied before it cannot bring one back", () => {
    start();
    const a = approve();
    const b = approve("cons2");
    const prior = copyDatabase("before-withdrawal");
    subs().withdraw(a.id, "u-admin");
    const service = restoreDatabase(prior);
    expect(service.status()).toMatchObject({ reason: "restore-detected", recovery: "journaled", invalidates: { eventApprovals: 1 } });
    const beforeRecovery = copyDatabase("before-recovery");
    const report = service.recover({ actor: ADMIN });
    expect(report).toMatchObject({ mode: "journaled", revokedEventApprovals: 1 });
    expect(approvedIds()).toEqual([]);
    const recovery = journal().entries.at(-1)!;
    expect(recovery.op).toBe("access.recovery");
    expect(decisionsOf(b.id).at(-1)).toMatchObject({ kind: "recovery", journal_seq: recovery.seq });

    startNoWider(() => restoreDatabase(beforeRecovery), [b.approval_id!]);
    expect(approvedIds()).toEqual([]);
    expect(rowOf(b.id)).toMatchObject({ status: "withdrawn", status_reason: "access-recovery" });
  });

  it("discarding an untrusted journal: withdraws every approval; a database copied before it cannot bring one back", () => {
    start();
    // An earlier journaled change, so the new journal starts past epoch 1.
    subs().withdraw(approve("cons2").id, "u-admin");
    const row = approve();
    const beforeRecovery = copyDatabase("before-recovery");
    fs.appendFileSync(path.join(journalDir(site.secretsDir), segmentFiles()[0]!), "garbage\n");
    const service = restart();
    expect(service.status()).toMatchObject({ reason: "journal-untrusted", recovery: "discard-untrusted-journal", invalidates: { eventApprovals: 1 } });
    // While the journal cannot be trusted, nothing can end an approval or give one.
    expect(() => subs().withdraw(row.id, "u-admin")).toThrow(MachineAccessError);
    const report = service.recover({ discardUntrustedJournal: true, actor: ADMIN });
    expect(report).toMatchObject({ mode: "discard-untrusted-journal", revokedEventApprovals: 1 });
    // The decision names the new journal's start epoch, which its genesis records.
    expect(journal().startEpoch).toBe(2);
    expect(decisionsOf(row.id).at(-1)).toMatchObject({ kind: "recovery", journal_seq: 2 });
    expect(service.suspended()).toBe(false);

    const restored = startNoWider(() => restoreDatabase(beforeRecovery), [row.approval_id!]);
    expect(restored.status().reason).toBe("restore-detected");
    expect(approvedIds()).toEqual([]);
    expect(decisionsOf(row.id).at(-1)).toMatchObject({ kind: "recovery", actor: REPLAY_ACTOR, journal_seq: journal().startEpoch });
  });

  it("an installation without a journal that already holds approvals needs initialisation; recovery withdraws them", () => {
    // Approved before machine access ever started (the test stub stands in for the journal).
    approve();
    const service = start();
    expect(service.status()).toMatchObject({ suspended: true, reason: "initialisation-required", invalidates: { eventApprovals: 1 } });
    service.recover({ discardUntrustedJournal: true, actor: ADMIN });
    expect(approvedIds()).toEqual([]);
    expect(restart().suspended()).toBe(false);
  });
});

describe("H2 key rotation", () => {
  it("event reductions under two keys replay across segments onto a restored copy", () => {
    start();
    const a = approve();
    const b = approve("cons2");
    const backup = copyDatabase("before");
    subs().withdraw(a.id, "u-admin");
    rotateRootKey();
    restart();
    subs().withdraw(b.id, "u-admin");
    expect(segmentFiles()).toHaveLength(2);
    const [first, second] = journal().entries;
    restoreDatabase(backup);
    expect(approvedIds()).toEqual([]);
    expect(decisionsOf(a.id).at(-1)).toMatchObject({ journal_seq: first!.seq, actor: REPLAY_ACTOR });
    expect(decisionsOf(b.id).at(-1)).toMatchObject({ journal_seq: second!.seq, actor: REPLAY_ACTOR });
  });
});

describe("an old journal on the extended code", () => {
  it("records written before migration 029 replay onto a restored pre-029 database after the upgrade", async () => {
    site.db.close();
    fs.rmSync(site.root, { recursive: true, force: true });
    site = createSite(28);
    start();
    const api = await publishApi("prod");
    const access = createApiAccessStore(site.db);
    const client = access.createClient("Old", ADMIN);
    const key = access.issueKey(client.id, null, ADMIN);
    const backup = copyDatabase("pre-029");
    access.revokeKey(client.id, key.credential.id, ADMIN);
    createProjectApiStore(site.db).deleteWithAutomation("prod", ADMIN, () => site.db.prepare("DELETE FROM automation_rules WHERE id = 'prod'").run());
    const old = journal().entries;
    expect(old.map((e) => e.op)).toEqual(["key.revoke", "api.delete"]);
    expect(old[1]!.targets).not.toHaveProperty("events");

    // Upgrade in place: migrate, start; the journal is consistent.
    site.db.close();
    site.db = openDb(site.dbPath);
    runMigrations(site.db, migrations, { skipCheckpoint: true });
    expect(start().suspended()).toBe(false);

    // Restore the pre-029 copy; the backend migrates it, then replays the old records.
    const service = restoreDatabase(backup, { migrateTo: Infinity });
    expect(service.status()).toMatchObject({ suspended: true, reason: "restore-detected", reapplied: 2 });
    expect(grantRevoked(api.grantIds[0]!)).toBe("api-deleted");
    expect(site.db.prepare("SELECT revoked_at FROM api_credentials WHERE id = ?").pluck().get(key.credential.id)).not.toBeNull();
  });
});
