// src/__integration__/access-journal-crash.integration.test.ts — H3a: a revocation and
// an access recovery killed with SIGKILL at each step in a real child process, then
// started again by a fresh process against whatever is on disk; and the restore case
// across processes: revoke a working key, put the older database back, start again,
// and the key still does not work. Complements the injected-crash tests in
// access/service.test.ts: here nothing in the killed process gets to clean up.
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
import { createApiAccessStore } from "../project-api/access-store.js";
import { installMachineAccess, MachineAccessService, unjournaledMachineAccessForTests, type AccessStatus } from "../access/service.js";

const CHILD = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "__test-helpers__", "h3a-crash-child.ts");
const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..");
const TIMEOUT = 120_000;
const ACTOR = { actor: { userId: "u-admin", username: "admin" }, requestId: "parent" };

let root = "";
let dbPath = "";
let secretsDir = "";
let client = { clientId: "", credentialId: "", key: "" };

function open(): Database.Database {
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  return db;
}

/** Start machine access in this process, run `work`, close. A restart each time. */
function inProcess<T>(work: (service: MachineAccessService, db: Database.Database) => T): T {
  const db = open();
  try {
    const service = new MachineAccessService(db, { secretsDir, keyringFile: path.join(secretsDir, "keyring.json"), keyring: loadKeyring(path.join(secretsDir, "keyring.json")) }).start();
    installMachineAccess(service);
    return work(service, db);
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
const authenticates = () => inProcess((_service, db) => createApiAccessStore(db).authenticate(`Bearer ${client.key}`).ok);
const epoch = () => inProcess((_service, db) => db.prepare("SELECT epoch FROM machine_access_state").pluck().get() as number);
const target = () => `${client.clientId}:${client.credentialId}`;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "aeolus-h3a-crash-"));
  dbPath = path.join(root, "data", "aeolus.db");
  secretsDir = path.join(root, "secrets");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.mkdirSync(secretsDir);
  createKeyringExclusive(path.join(secretsDir, "keyring.json"), generateKeyring());
  const db = open();
  runMigrations(db, migrations, { skipCheckpoint: true });
  db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u-admin', 'admin', 'x', 'admin', 1)").run();
  db.close();
  client = inProcess((_service, connection) => {
    const access = createApiAccessStore(connection);
    const created = access.createClient("Farm", ACTOR);
    const issued = access.issueKey(created.id, null, ACTOR);
    return { clientId: created.id, credentialId: issued.credential.id, key: issued.key };
  });
  expect(authenticates()).toBe(true);
});
afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

describe("a revocation killed at each step", () => {
  it.each(["after-intent", "in-transaction", "after-db-commit", "after-mark"])("killed at %s: after a restart the key is revoked and access is not suspended", (point) => {
    killAt("revoke", target(), point);
    expect(status()).toMatchObject({ suspended: false, reason: null });
    expect(authenticates()).toBe(false);
    expect(epoch()).toBe(1);
    expect(status().suspended).toBe(false);
  }, TIMEOUT);
});

describe("a restored database", () => {
  it("cannot bring back a key revoked after the copy was made, across process restarts", () => {
    const backup = path.join(root, "before-revoke.db");
    inProcess((_service, db) => db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`));
    completes("revoke", target());
    expect(authenticates()).toBe(false);

    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(dbPath + suffix, { force: true });
    fs.copyFileSync(backup, dbPath);
    expect(status()).toMatchObject({ suspended: true, reason: "restore-detected", reapplied: 1 });
    expect(authenticates()).toBe(false);
    expect(status()).toMatchObject({ suspended: true, reason: "restore-detected" });
  }, TIMEOUT);
});

describe("access recovery killed at each step", () => {
  it.each(["recovery-revoked", "recovery-archived", "segment-temp-written", "segment-linked", "recovery-genesis", "recovery-marker"])("killed at %s: still suspended with the key revoked; recovery again finishes", (point) => {
    fs.appendFileSync(path.join(secretsDir, "access-journal", "segment-000001.jsonl"), "garbage\n");
    expect(status()).toMatchObject({ suspended: true, reason: "journal-untrusted" });
    killAt("recover", "-", point);
    expect(status().suspended).toBe(true);
    expect(authenticates()).toBe(false);
    completes("recover");
    expect(status()).toMatchObject({ suspended: false, reason: null });
    expect(authenticates()).toBe(false);
    const archives = fs.readdirSync(secretsDir).filter((name) => name.startsWith("access-journal.untrusted-"));
    expect(archives).toHaveLength(1);
  }, TIMEOUT);
});
