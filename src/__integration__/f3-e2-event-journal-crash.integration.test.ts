// src/__integration__/f3-e2-event-journal-crash.integration.test.ts — F3-E2-C1: an event
// approval withdrawn, and one ended by deleting its automation, killed with SIGKILL at each
// step of the H3a protocol in a real child process, then started again by a fresh process;
// and a restored database across processes. Nothing in the killed process gets to clean up.
//
// Disposable installations in temporary directories only.
import Database from "better-sqlite3";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import { createKeyringExclusive, generateKeyring, loadKeyring } from "../secrets/keyring.js";
import { installMachineAccess, MachineAccessService, unjournaledMachineAccessForTests, type AccessStatus } from "../access/service.js";
import { createEventSubscriptionStore } from "../event-subscriptions/subscription-store.js";

const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "__test-helpers__", "h3a-crash-child.ts");
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const TIMEOUT = 120_000;
const D1 = "a".repeat(64);
let root = "";
let dbPath = "";
let secretsDir = "";
let subscription = { id: "", approvalId: "" };

function open(): Database.Database {
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  return db;
}
function inProcess<T>(work: (db: Database.Database, service: MachineAccessService) => T): T {
  const db = open();
  try {
    const keyringFile = path.join(secretsDir, "keyring.json");
    const service = new MachineAccessService(db, { secretsDir, keyringFile, keyring: loadKeyring(keyringFile) }).start();
    installMachineAccess(service);
    return work(db, service);
  } finally {
    installMachineAccess(unjournaledMachineAccessForTests);
    db.close();
  }
}
function child(operation: string, target = "-", point?: string) {
  const result = spawnSync(process.execPath, ["--no-node-snapshot", "--import", "tsx", CHILD, operation, dbPath, secretsDir, target, ...(point ? [point] : [])], {
    cwd: REPO, encoding: "utf8", timeout: 60_000, env: { ...process.env, LOG_LEVEL: "silent" },
  });
  return { killed: result.signal === "SIGKILL" || (process.platform === "win32" && result.stderr.includes("killed at")), stdout: result.stdout, stderr: result.stderr };
}
function killAt(operation: string, target: string, point: string): void {
  const result = child(operation, target, point);
  expect(result.stderr).toContain(`killed at ${point}`);
  expect(result.killed).toBe(true);
  expect(result.stdout).not.toContain("completed");
}
function completes(operation: string, target = "-"): string {
  const result = child(operation, target);
  expect(result.stderr).toBe("");
  expect(result.stdout).toContain("completed");
  return result.stdout;
}
const status = (): AccessStatus => JSON.parse(completes("status").split("\n")[0]!) as AccessStatus;
const row = () => inProcess((db) => db.prepare("SELECT status, status_reason, approval_id FROM project_event_subscriptions WHERE id = ?").get(subscription.id) as
  { status: string; status_reason: string | null; approval_id: string | null } | undefined);
const endings = () => inProcess((db) => db.prepare("SELECT journal_seq FROM project_event_subscription_decisions WHERE ended_approval_id = ?").pluck().all(subscription.approvalId) as number[]);

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "aeolus-f3e2-crash-"));
  dbPath = path.join(root, "data", "aeolus.db");
  secretsDir = path.join(root, "secrets");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.mkdirSync(secretsDir);
  createKeyringExclusive(path.join(secretsDir, "keyring.json"), generateKeyring());
  const db = open();
  runMigrations(db, migrations, { skipCheckpoint: true });
  db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u-admin', 'admin', 'x', 'admin', 1)").run();
  for (const id of ["prod", "cons"]) db.prepare("INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, created_at) VALUES (?, ?, '', 'script', 1, 1)").run(id, id);
  db.close();
  subscription = inProcess((connection) => {
    const store = createEventSubscriptionStore(connection);
    const bound = store.bind({ subscriberAutomationId: "cons", alias: "tank", eventName: "tank.low", eventVersion: 1, producerAutomationId: "prod" }, "u-admin");
    const approved = store.approve(bound.id, D1, "u-admin");
    return { id: approved.id, approvalId: approved.approval_id! };
  });
  expect(row()).toMatchObject({ status: "approved" });
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("an event withdrawal killed at each step", () => {
  it.each(["after-intent", "in-transaction", "after-db-commit", "after-mark"])("killed at %s: after a restart it is withdrawn once, by intent 1, not suspended", (point) => {
    killAt("event-withdraw", subscription.id, point);
    expect(status()).toMatchObject({ suspended: false, reason: null, invalidates: { eventApprovals: 0 } });
    expect(row()).toMatchObject({ status: "withdrawn", approval_id: null });
    expect(endings()).toEqual([1]);
  }, TIMEOUT);
});

describe("deleting a producer with an approval, killed at each step", () => {
  it.each(["after-intent", "in-transaction", "after-db-commit", "after-mark"])("killed at %s: after a restart the approval is ended and the producer may be deleted", (point) => {
    killAt("event-delete", "prod", point);
    expect(status()).toMatchObject({ suspended: false, invalidates: { eventApprovals: 0 } });
    expect(row()).toMatchObject({ status: "unavailable", status_reason: "producer-deleted" });
    expect(endings()).toEqual([1]);
  }, TIMEOUT);
});

describe("a restored database", () => {
  it("cannot bring back an approval withdrawn after the copy was made, across process restarts", () => {
    const backup = path.join(root, "before.db");
    inProcess((db) => db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`));
    completes("event-withdraw", subscription.id);
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(dbPath + suffix, { force: true });
    fs.copyFileSync(backup, dbPath);
    expect(status()).toMatchObject({ suspended: true, reason: "restore-detected", reapplied: 1, invalidates: { eventApprovals: 0 } });
    expect(row()).toMatchObject({ status: "withdrawn" });
    expect(endings()).toEqual([1]);
  }, TIMEOUT);
});
