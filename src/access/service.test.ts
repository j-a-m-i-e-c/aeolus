// src/access/service.test.ts — the machine-access journal protocol on real installations
// on disk (H3a): the startup table, the crash matrix, restored databases, key rotation,
// recovery in both modes and every application path that reduces machine access.
//
// Each test builds a disposable installation in a temporary directory. A "restore" puts
// a consistent copy (VACUUM INTO) of an earlier database back while the journal and
// keyring stay as they are, which is what restoring a database backup does.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import { activeKey, createKeyringExclusive, generateKeyring, keyById, loadKeyring, newKeyId, replaceKeyringAtomic, type Keyring } from "../secrets/keyring.js";
import { compileProjectApi, type CompiledProjectApi } from "../project-api/api-compiler.js";
import { createProjectApiStore, withdrawApprovalsBy, type AuditContext } from "../project-api/publication-store.js";
import { createApiAccessStore } from "../project-api/access-store.js";
import { createJournal, journalDir, journalKeyIds, readJournal, type VerifiedJournal } from "./journal.js";
import { BUNDLED_CONNECTOR_MODULES, secretFieldLookup } from "../connectors/bundled.js";
import { startSecrets } from "../secrets/startup.js";
import { recoverLostKeyring } from "../secrets/recovery.js";
import { openDatabaseExclusive } from "../secrets/offline.js";
import { dashboardLock } from "../auth/dashboard-lock.js";
import express from "express";
import { createExposedApiRouter } from "../project-api/exposed-router.js";
import { createRequestLimiter } from "../project-api/request-limits.js";
import { createAutomationRoutes } from "../api/routes/automation.routes.js";
import { errorHandler } from "../api/middleware/error-handler.js";
import { applyReduction, checkTargets, emptyEffect, LOCKED_PASSWORD_HASH, passwordJournalContext, ReductionTargetError } from "./reductions.js";
import { sealSecret } from "../secrets/envelope.js";
import {
  ensureDurableConnection, installMachineAccess, MachineAccessError, MachineAccessService, SimulatedCrash,
  unjournaledMachineAccessForTests, withAuthorityReduction, withReduction, type AccessPoint,
} from "./service.js";

let testDb: DatabaseType;
vi.mock("../db/database.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/database.js")>()),
  getDatabase: () => testDb,
}));
vi.mock("../logger.js", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));
const { updateUser, deleteUser } = await import("../auth/user-service.js");

const secretLookup = secretFieldLookup(BUNDLED_CONNECTOR_MODULES);
const ADMIN: AuditContext = { actor: { userId: "u-admin", username: "admin" }, requestId: "req-admin" };
const PUBLISHER: AuditContext = { actor: { userId: "u-pub", username: "pub" }, requestId: "req-pub" };

interface Site {
  root: string;
  dbPath: string;
  secretsDir: string;
  keyringFile: string;
  db: DatabaseType;
  service: MachineAccessService | null;
}
let site: Site;

// Only the empty schema is shared. Each test opens its own file in WAL mode
// before inserting any site data or starting the access journal.
let migratedSchema: Buffer;
beforeAll(() => {
  const db = new Database(":memory:");
  try {
    runMigrations(db, migrations, { skipCheckpoint: true });
    migratedSchema = db.serialize();
  } finally {
    db.close();
  }
});

function openDb(file: string): DatabaseType {
  const db = new Database(file);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  return db;
}

function createSite(): Site {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aeolus-access-"));
  const dbPath = path.join(root, "data", "aeolus.db");
  const secretsDir = path.join(root, "secrets");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  fs.mkdirSync(secretsDir, { recursive: true });
  const keyringFile = path.join(secretsDir, "keyring.json");
  createKeyringExclusive(keyringFile, generateKeyring());
  fs.writeFileSync(dbPath, migratedSchema, { flag: "wx" });
  const db = openDb(dbPath);
  for (const [id, role] of [["u-admin", "admin"], ["u-pub", "admin"]]) {
    db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, 'x', ?, 1)").run(id, id, role);
  }
  for (const id of ["a1", "a2"]) {
    db.prepare(`INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, authored_unrestricted, revision, created_at)
      VALUES (?, ?, 't', 'script', 1, 1, 1, 1)`).run(id, id);
  }
  return { root, dbPath, secretsDir, keyringFile, db, service: null };
}

interface StartOptions { fault?: (point: AccessPoint) => void; now?: () => number }

function start(options: StartOptions = {}): MachineAccessService {
  testDb = site.db;
  site.service = new MachineAccessService(site.db, {
    secretsDir: site.secretsDir, keyringFile: site.keyringFile, keyring: loadKeyring(site.keyringFile), ...options,
  }).start();
  installMachineAccess(site.service);
  return site.service;
}

function reopen(): void {
  site.db.close();
  site.db = openDb(site.dbPath);
  testDb = site.db;
}

/** Stop and start again: a process restart, perhaps after a crash. */
function restart(options: StartOptions = {}): MachineAccessService {
  reopen();
  return start(options);
}

/** A consistent copy of the database as it is now. */
function copyDatabase(name: string): string {
  const file = path.join(site.root, `${name}.db`);
  site.db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  return file;
}

/** Stop, put an earlier copy of the database back, and start again. */
function restoreDatabase(copy: string, options: StartOptions = {}): MachineAccessService {
  site.db.close();
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(site.dbPath + suffix, { force: true });
  fs.copyFileSync(copy, site.dbPath);
  site.db = openDb(site.dbPath);
  return start(options);
}

const crashAt = (point: AccessPoint) => (reached: AccessPoint) => {
  if (reached === point) throw new SimulatedCrash(`simulated crash at ${point}`);
};

const dir = () => journalDir(site.secretsDir);
function journal(): VerifiedJournal {
  const ring = loadKeyring(site.keyringFile);
  const read = readJournal(dir(), (id) => keyById(ring, id), ring.installationId);
  if (read.status !== "ok") throw new Error(`expected a trusted journal, got ${JSON.stringify(read)}`);
  return read.journal;
}
const segments = () => fs.readdirSync(dir()).filter((name) => name.endsWith(".jsonl")).sort();
const state = () => site.db.prepare("SELECT epoch, suspended, suspended_reason, recovery_id FROM machine_access_state").get() as {
  epoch: number; suspended: number; suspended_reason: string | null; recovery_id: string | null;
};
const auditActions = () => (site.db.prepare("SELECT action FROM project_api_audit ORDER BY id").all() as Array<{ action: string }>).map((row) => row.action);

/** Retire the active H2 key and activate a new one, as a completed H2 rotation leaves the keyring. */
function rotateRootKey(): string {
  const ring = loadKeyring(site.keyringFile);
  const now = Date.now();
  let id = newKeyId(now);
  while (ring.keys.some((key) => key.id === id)) id = `${newKeyId(now)}${randomBytes(2).toString("hex")}`;
  const next: Keyring = {
    ...ring,
    keys: [
      ...ring.keys.map((key) => (key.status === "active" ? { ...key, status: "retired" as const, retiredAt: now } : key)),
      { id, key: randomBytes(32).toString("base64"), status: "active", createdAt: now, activatedAt: now, retiredAt: null },
    ],
  };
  replaceKeyringAtomic(site.keyringFile, next);
  return id;
}

const ROUTES = (flowPath = "/flow") => JSON.stringify({
  version: 1,
  routes: [
    { id: "level", method: "GET", path: "/level", handler: "getLevel", response: { type: "object" } },
    { id: "flow", method: "GET", path: flowPath, handler: "getFlow", response: { type: "object" } },
  ],
});
async function compile(flowPath = "/flow"): Promise<CompiledProjectApi> {
  return (await compileProjectApi([
    { path: "api/routes.json", content: ROUTES(flowPath) },
    { path: "api/handlers.ts", content: "export function getLevel() { return { level: 1 }; }\nexport function getFlow() { return { flow: 2 }; }" },
  ]))!;
}

const publications = () => createProjectApiStore(site.db);
const access = () => createApiAccessStore(site.db);
const revision = (id: string) => (site.db.prepare("SELECT revision FROM automation_rules WHERE id = ?").get(id) as { revision: number }).revision;

interface Seeded { apiId: string; clientId: string; credentialId: string; key: string; grantIds: string[] }

/** A published API (by u-pub), one client with one key and grants to both routes. */
async function seed(automationId = "a1", slug = "tank-levels"): Promise<Seeded> {
  const store = publications();
  store.setSlug(automationId, slug, PUBLISHER);
  const api = await compile();
  store.publish(automationId, api, revision(automationId), api.contentHash, PUBLISHER);
  const a = access();
  const client = a.createClient(`Farm ${automationId}`, ADMIN);
  const issued = a.issueKey(client.id, null, ADMIN);
  const grants = ["level", "flow"].map((routeId) => a.grant(client.id, automationId, routeId, ADMIN));
  return { apiId: grants[0]!.apiId, clientId: client.id, credentialId: issued.credential.id, key: issued.key, grantIds: grants.map((grant) => grant.id) };
}

/** What a Project API caller with this key gets: a working key and grant, and no suspension. */
function canCall(seeded: Seeded, routeId = "level"): "ok" | "401" | "404" | "503" {
  const a = access();
  const auth = a.authenticate(`Bearer ${seeded.key}`);
  if (!auth.ok) return "401";
  const resolved = publications().published(site.db.prepare("SELECT automation_id FROM project_apis WHERE id = ?").pluck().get(seeded.apiId) as string);
  const route = resolved?.routes.find((r) => r.id === routeId);
  const grant = site.db.prepare("SELECT 1 FROM api_grants WHERE client_id = ? AND api_id = ? AND route_id = ? AND revoked_at IS NULL").get(auth.client.id, seeded.apiId, routeId);
  if (!route || !grant) return "404";
  return site.service!.suspended() ? "503" : "ok";
}

const grantRevoked = (id: string) => site.db.prepare("SELECT revoked_at, revoke_reason FROM api_grants WHERE id = ?").get(id) as { revoked_at: number | null; revoke_reason: string | null };
const credentialRevoked = (id: string) => (site.db.prepare("SELECT revoked_at FROM api_credentials WHERE id = ?").pluck().get(id) as number | null) !== null;

beforeEach(() => {
  site = createSite();
  testDb = site.db;
});
afterEach(() => {
  installMachineAccess(unjournaledMachineAccessForTests);
  try {
    site.db.close();
  } catch {
    // already closed
  }
  fs.rmSync(site.root, { recursive: true, force: true });
});

// ─── Durability ───────────────────────────────────────────────────────────────

describe("durability", () => {
  it("sets synchronous=FULL on a WAL connection and accepts it", () => {
    site.db.pragma("synchronous = NORMAL");
    ensureDurableConnection(site.db);
    expect(Number(site.db.pragma("synchronous", { simple: true }))).toBe(2);
  });

  it("refuses to start on a database that is not in WAL mode", () => {
    const other = new Database(path.join(site.root, "rollback.db"));
    other.pragma("journal_mode = DELETE");
    expect(() => ensureDurableConnection(other)).toThrow(/WAL with synchronous=FULL/);
    other.close();
  });
});

// ─── Startup table ────────────────────────────────────────────────────────────

describe("startup", () => {
  it("initialises a new installation: genesis at epoch 0, recorded in the keyring", () => {
    const service = start();
    expect(service.suspended()).toBe(false);
    const j = journal();
    expect(j).toMatchObject({ startEpoch: 0, recoveryId: null, lastSeq: 0, entries: [] });
    expect(loadKeyring(site.keyringFile).accessJournal?.genesis).toBe(j.genesisHash);
    expect(state()).toMatchObject({ epoch: 0, suspended: 0 });
  });

  it("starts cleanly again on a consistent journal and database", async () => {
    start();
    const seeded = await seed();
    access().revokeKey(seeded.clientId, seeded.credentialId, ADMIN);
    const service = restart();
    expect(service.suspended()).toBe(false);
    expect(state().epoch).toBe(1);
    expect(journal().entries).toMatchObject([{ seq: 1, op: "key.revoke", status: "committed" }]);
  });

  it("does not trust a database that already holds machine authority without a journal: initialisation is required", async () => {
    installMachineAccess(unjournaledMachineAccessForTests);
    const seeded = await seed();
    const service = start();
    expect(service.suspended()).toBe(true);
    expect(service.status()).toMatchObject({ suspended: true, reason: "initialisation-required", invalidates: { credentials: 1, grants: 2 } });
    expect(fs.existsSync(dir())).toBe(false);
    expect(loadKeyring(site.keyringFile).accessJournal).toBeUndefined();
    expect(canCall(seeded)).toBe("503");
  });

  it("an explicit trust operation starts the journal and lifts that suspension, and only once", async () => {
    installMachineAccess(unjournaledMachineAccessForTests);
    const seeded = await seed();
    const service = start();
    service.trustCurrentState(ADMIN);
    expect(service.suspended()).toBe(false);
    expect(canCall(seeded)).toBe("ok");
    expect(auditActions()).toContain("access.trust-established");
    expect(() => service.trustCurrentState(ADMIN)).toThrow(MachineAccessError);
    expect(restart().suspended()).toBe(false);
  });

  it("is suspended when the keyring records a journal that is missing", () => {
    start();
    fs.rmSync(dir(), { recursive: true });
    const service = restart();
    expect(service.status()).toMatchObject({ suspended: true, reason: "journal-missing", recovery: "discard-untrusted-journal" });
    expect(() => service.trustCurrentState(ADMIN)).toThrow(MachineAccessError);
  });

  it("is suspended when the database has journaled changes but there is no journal and no marker", async () => {
    start();
    const seeded = await seed();
    access().revokeKey(seeded.clientId, seeded.credentialId, ADMIN);
    fs.rmSync(dir(), { recursive: true });
    const ring = loadKeyring(site.keyringFile);
    delete ring.accessJournal;
    replaceKeyringAtomic(site.keyringFile, ring);
    expect(restart().status()).toMatchObject({ suspended: true, reason: "journal-missing" });
  });

  it("does not auto-initialise a database that is already suspended", () => {
    site.db.prepare("UPDATE machine_access_state SET suspended = 1, suspended_reason = 'journal-untrusted'").run();
    expect(start().status()).toMatchObject({ suspended: true, reason: "journal-untrusted" });
    expect(fs.existsSync(dir())).toBe(false);
  });

  it("is suspended when a record fails authentication", async () => {
    start();
    const seeded = await seed();
    access().revokeKey(seeded.clientId, seeded.credentialId, ADMIN);
    const file = path.join(dir(), segments()[0]!);
    fs.writeFileSync(file, fs.readFileSync(file, "utf8").replace(seeded.credentialId, "c-forged"));
    expect(restart().status()).toMatchObject({ suspended: true, reason: "journal-untrusted" });
  });

  it("is suspended when a segment is missing", async () => {
    start();
    const seeded = await seed();
    access().revokeKey(seeded.clientId, seeded.credentialId, ADMIN);
    rotateRootKey();
    restart();
    access().setClientStatus(seeded.clientId, "disabled", ADMIN);
    expect(segments()).toHaveLength(2);
    fs.rmSync(path.join(dir(), segments()[0]!));
    expect(restart().status()).toMatchObject({ suspended: true, reason: "journal-untrusted" });
  });

  it("discards a torn final record and carries on", async () => {
    start();
    const seeded = await seed();
    access().revokeKey(seeded.clientId, seeded.credentialId, ADMIN);
    fs.appendFileSync(path.join(dir(), segments().at(-1)!), '{"v":1,"kind":"intent","seq":2,"op":"key.rev');
    const service = restart();
    expect(service.suspended()).toBe(false);
    access().setClientStatus(seeded.clientId, "disabled", ADMIN);
    expect(journal().entries.map((entry) => [entry.seq, entry.status])).toEqual([[1, "committed"], [2, "committed"]]);
  });

  it("is suspended when the journal was replaced by another one", () => {
    start();
    fs.rmSync(dir(), { recursive: true });
    const ring = loadKeyring(site.keyringFile);
    createJournal(dir(), activeKey(ring), ring.installationId, { startEpoch: 0, recoveryId: null }, Date.now() + 5);
    expect(restart().status()).toMatchObject({ suspended: true, reason: "journal-replaced" });
  });

  it("is suspended when the journal is older than the database (an old secrets volume restored)", async () => {
    start();
    const seeded = await seed();
    const oldJournal = path.join(site.root, "old-journal");
    fs.cpSync(dir(), oldJournal, { recursive: true });
    access().revokeKey(seeded.clientId, seeded.credentialId, ADMIN);
    fs.rmSync(dir(), { recursive: true });
    fs.cpSync(oldJournal, dir(), { recursive: true });
    expect(restart().status()).toMatchObject({ suspended: true, reason: "journal-older" });
  });

  it("is suspended when the database epoch names a withdrawal the journal aborted", async () => {
    start();
    const seeded = await seed();
    access().revokeKey(seeded.clientId, seeded.credentialId, ADMIN);
    expect(() => site.service!.reduce({ op: "client.disable", targets: { clientId: seeded.clientId, at: Date.now() } }, () => {
      throw new Error("refused");
    })).toThrow("refused");
    site.db.prepare("UPDATE machine_access_state SET epoch = 2").run();
    expect(restart().status()).toMatchObject({ suspended: true, reason: "journal-mismatch" });
  });

  it("belongs to one installation: a journal from another installation is untrusted", () => {
    start();
    const ring = loadKeyring(site.keyringFile);
    replaceKeyringAtomic(site.keyringFile, { ...ring, installationId: "00000000-0000-4000-8000-000000000000" });
    expect(restart().status()).toMatchObject({ suspended: true, reason: "journal-untrusted" });
  });
});

// ─── Restored databases ───────────────────────────────────────────────────────

describe("a restored database", () => {
  it("cannot bring a revoked key back: the revocation is re-applied and machine access is suspended", async () => {
    start();
    const seeded = await seed();
    expect(canCall(seeded)).toBe("ok");
    const backup = copyDatabase("before-revoke");
    access().revokeKey(seeded.clientId, seeded.credentialId, ADMIN);
    expect(canCall(seeded)).toBe("401");

    const service = restoreDatabase(backup);
    expect(canCall(seeded)).toBe("401");
    expect(credentialRevoked(seeded.credentialId)).toBe(true);
    expect(service.status()).toMatchObject({ suspended: true, reason: "restore-detected", recovery: "journaled", reapplied: 1 });
    expect(auditActions()).toContain("access.restore-detected");
    // Restarting again changes nothing.
    expect(restart().status()).toMatchObject({ suspended: true, reason: "restore-detected" });
    expect(canCall(seeded)).toBe("401");
  });

  it("serves no granted caller while suspended, and recovery revokes all machine access before lifting it", async () => {
    start();
    const seeded = await seed();
    const other = await seed("a2", "pump-flow");
    const backup = copyDatabase("before");
    access().revokeKey(seeded.clientId, seeded.credentialId, ADMIN);
    const service = restoreDatabase(backup);
    expect(canCall(other)).toBe("503");
    expect(service.status().invalidates).toEqual({ credentials: 1, grants: 4, eventApprovals: 0 });

    const report = service.recover({ actor: ADMIN });
    expect(report).toMatchObject({ mode: "journaled", revokedCredentials: 1, revokedGrants: 4, archivedJournal: null });
    expect(service.suspended()).toBe(false);
    expect(canCall(other)).toBe("401");
    expect(journal().entries.at(-1)).toMatchObject({ op: "access.recovery", status: "committed" });

    // Reissued authority works and survives a restart.
    const a = access();
    const issued = a.issueKey(other.clientId, null, ADMIN);
    a.grant(other.clientId, "a2", "level", ADMIN);
    const reissued = { ...other, key: issued.key, credentialId: issued.credential.id };
    expect(canCall(reissued)).toBe("ok");
    expect(restart().suspended()).toBe(false);
    expect(canCall(reissued)).toBe("ok");
  });

  it("re-applies every application reduction the database missed", async () => {
    start();
    const seeded = await seed();
    const second = await seed("a2", "pump-flow");
    const a = access();
    const extra = a.issueKey(seeded.clientId, null, ADMIN);
    const third = a.createClient("Third", ADMIN);
    const thirdKey = a.issueKey(third.id, null, ADMIN);
    const backup = copyDatabase("before");

    a.revokeGrant(seeded.clientId, "a1", "flow", ADMIN);
    a.rotateKey(seeded.clientId, extra.credential.id, { expiresAt: null, overlapSeconds: 60 }, ADMIN);
    a.setClientStatus(third.id, "disabled", ADMIN);
    publications().unpublish("a2", ADMIN);
    expect(journal().entries.map((entry) => entry.op)).toEqual(["grants.revoke", "key.expire", "client.disable", "api.unpublish"]);

    restoreDatabase(backup);
    expect(grantRevoked(seeded.grantIds[1]!)).toMatchObject({ revoke_reason: "revoked" });
    expect(grantRevoked(seeded.grantIds[0]!).revoked_at).toBeNull();
    const expiry = site.db.prepare("SELECT expires_at FROM api_credentials WHERE id = ?").pluck().get(extra.credential.id) as number;
    expect(expiry).toBeLessThanOrEqual(Date.now() + 60_000);
    expect(site.db.prepare("SELECT status FROM api_clients WHERE id = ?").pluck().get(third.id)).toBe("disabled");
    expect(publications().resolve("pump-flow")).toMatchObject({ ok: false, reason: "unpublished" });
    for (const id of second.grantIds) expect(grantRevoked(id).revoke_reason).toBe("unpublished");
    expect(access().authenticate(`Bearer ${thirdKey.key}`).ok).toBe(false);
  });

  it("re-applies a republish that ended grants to changed routes, by exact grant", async () => {
    start();
    const seeded = await seed();
    const backup = copyDatabase("before");
    const changed = await compile("/flow-v2");
    publications().publish("a1", changed, revision("a1"), changed.contentHash, PUBLISHER);
    const entry = journal().entries.at(-1)!;
    expect(entry).toMatchObject({ op: "grants.revoke", targets: { grantIds: [seeded.grantIds[1]], reason: "route-changed" } });
    restoreDatabase(backup);
    expect(grantRevoked(seeded.grantIds[1]!)).toMatchObject({ revoke_reason: "route-changed" });
    expect(grantRevoked(seeded.grantIds[0]!).revoked_at).toBeNull();
  });

  it("re-applies a deleted API: its grants are revoked and it is no longer published", async () => {
    start();
    const seeded = await seed();
    const backup = copyDatabase("before");
    publications().deleteWithAutomation("a1", ADMIN, () => {
      site.db.prepare("DELETE FROM automation_rules WHERE id = 'a1'").run();
    });
    expect(journal().entries.at(-1)).toMatchObject({ op: "api.delete", targets: { apiId: seeded.apiId, grantIds: expect.arrayContaining(seeded.grantIds) } });
    restoreDatabase(backup);
    for (const id of seeded.grantIds) expect(grantRevoked(id).revoke_reason).toBe("api-deleted");
    expect(publications().resolve("tank-levels")).toMatchObject({ ok: false, reason: "unpublished" });
  });

  it.each(["demote", "delete"] as const)("re-applies a publisher withdrawal (%s through user management)", async (how) => {
    start();
    const seeded = await seed();
    const backup = copyDatabase("before");
    if (how === "demote") await updateUser("u-pub", { role: "user" }, { userId: "u-admin", username: "admin" });
    else deleteUser("u-pub", { userId: "u-admin", username: "admin" });
    // One intent for the whole change: the account, and the approvals it withdraws (H3b).
    expect(journal().entries.at(-1)).toMatchObject({
      op: how === "demote" ? "user.demote" : "user.delete",
      targets: { userId: "u-pub", approvals: { userId: "u-pub", reason: how === "demote" ? "publisher-demoted" : "publisher-deleted", grantIds: expect.arrayContaining(seeded.grantIds) } },
    });
    const service = restoreDatabase(backup);
    expect(publications().resolve("tank-levels")).toMatchObject({ ok: false, reason: "unpublished" });
    for (const id of seeded.grantIds) expect(grantRevoked(id).revoke_reason).toBe("publication-withdrawn");
    expect(service.status().reason).toBe("restore-detected");
    // H3b re-applies the account change too: the publisher is not an admin again.
    const restored = site.db.prepare("SELECT role FROM users WHERE id = 'u-pub'").pluck().get();
    expect(restored).toBe(how === "demote" ? "user" : undefined);
  });

  it("withdraws an API that served the publisher's snapshot in the restored database, though another admin republished it later", async () => {
    start();
    await seed();
    await seed("a2", "pump-flow");
    const backup = copyDatabase("before");
    const republished = await compile("/flow-v2");
    publications().publish("a2", republished, revision("a2"), republished.contentHash, ADMIN);
    withdrawApprovalsBy(site.db, "u-pub", ADMIN, "publisher-demoted", () => {
      site.db.prepare("UPDATE users SET role = 'user' WHERE id = 'u-pub'").run();
    });
    expect(journal().entries.at(-1)!.targets).toMatchObject({ apis: [expect.objectContaining({})] });
    expect(publications().resolve("pump-flow").ok).toBe(true);
    restoreDatabase(backup);
    expect(publications().resolve("tank-levels")).toMatchObject({ ok: false, reason: "unpublished" });
    expect(publications().resolve("pump-flow")).toMatchObject({ ok: false, reason: "unpublished" });
  });

  it("a database copied before a discard recovery cannot bring old keys back", async () => {
    start();
    const seeded = await seed();
    const backup = copyDatabase("before-recovery");
    // The journal becomes untrusted, and recovery replaces it.
    const file = path.join(dir(), segments()[0]!);
    fs.appendFileSync(file, "garbage\n");
    const service = restart();
    expect(service.status()).toMatchObject({ reason: "journal-untrusted", recovery: "discard-untrusted-journal" });
    service.recover({ discardUntrustedJournal: true, actor: ADMIN });
    expect(canCall(seeded)).toBe("401");

    const restored = restoreDatabase(backup);
    expect(canCall(seeded)).toBe("401");
    expect(restored.status()).toMatchObject({ suspended: true, reason: "restore-detected" });
  });
});

// ─── API availability reductions (H3a review) ─────────────────────────────────
//
// Withdrawing an API without touching a key or grant: retiring its URL, or disabling
// the automation that serves it. Each is proved through the real /api/exposed router
// (and, for disabling, the real automation toggle route).

describe("withdrawing an API's availability", () => {
  async function serve(slug: string, key: string): Promise<{ status: number; error: unknown }> {
    const app = express();
    app.use("/api/exposed", createExposedApiRouter({
      publications: publications(), access: access(), machineAccessSuspended: () => site.service!.suspended(),
      stateFor: () => ({ get: () => 1, getAll: () => ({}) }),
      limiter: createRequestLimiter({ perMinute: 1000, concurrentPerClient: 4 }), requireHttps: false, logger: { info: vi.fn(), warn: vi.fn() },
    }));
    const server = app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/exposed/v1/${slug}/level`, { headers: { Authorization: `Bearer ${key}` } });
      const body = await res.json().catch(() => null) as { error?: unknown } | null;
      return { status: res.status, error: body?.error };
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }
  const SUSPENDED = { status: 503, error: "Machine access is suspended pending administrator review" };
  const UNAVAILABLE = { status: 503, error: "API unavailable" };
  const slugOf = (apiId: string) => site.db.prepare("SELECT slug FROM project_apis WHERE id = ?").pluck().get(apiId);
  const retiredBy = (slug: string) => site.db.prepare("SELECT api_id FROM project_api_retired_slugs WHERE slug = ?").pluck().get(slug);
  const enabled = (id: string) => site.db.prepare("SELECT enabled FROM automation_rules WHERE id = ?").pluck().get(id);

  /** PATCH /api/automations/:id/toggle through the real route, wired as src/index.ts wires it. */
  async function toggle(id: string, on: boolean): Promise<{ status: number; error: unknown }> {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => { (req as unknown as { user: unknown }).user = { userId: "u-admin", username: "admin", role: "admin", groupId: null }; next(); });
    // Reconciliation (F2-D2) confirms a rule registered; this stub registers whatever it is given.
    const registered = new Map<string, unknown>();
    const engine = {
      register: vi.fn((rule: { id: string }) => { registered.set(rule.id, rule); }),
      unregister: vi.fn((id: string) => { registered.delete(id); }),
      getRule: (id: string) => registered.get(id),
      hasCronTimer: () => true,
    };
    app.use("/api/automations", createAutomationRoutes(
      engine as never, site.db, {} as never, {} as never, {} as never, "", () => (_req, _res, next) => next(), {} as never,
      undefined, undefined, undefined, undefined, publications(),
    ));
    app.use(errorHandler);
    const server = app.listen(0);
    try {
      const res = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}/api/automations/${id}/toggle`, {
        method: "PATCH", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ enabled: on }),
      });
      const body = await res.json() as { error?: unknown };
      return { status: res.status, error: body.error };
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  }

  it("a slug change cannot be undone by restoring an older database: the old URL never serves again", async () => {
    start();
    const seeded = await seed();
    expect(await serve("tank-levels", seeded.key)).toMatchObject({ status: 200 });
    const backup = copyDatabase("before-rename");

    publications().setSlug("a1", "tank-gauges", ADMIN);
    expect(await serve("tank-levels", seeded.key)).toMatchObject({ status: 404 });
    expect(await serve("tank-gauges", seeded.key)).toMatchObject({ status: 200 });
    expect(journal().entries).toMatchObject([{ op: "api.slug.retire", status: "committed", targets: { apiId: seeded.apiId, slug: "tank-levels", newSlug: "tank-gauges" } }]);

    const service = restoreDatabase(backup);
    expect(service.status()).toMatchObject({ suspended: true, reason: "restore-detected", reapplied: 1 });
    expect(slugOf(seeded.apiId)).toBe("tank-gauges");
    expect(retiredBy("tank-levels")).toBe(seeded.apiId);
    expect(publications().resolve("tank-levels")).toEqual({ ok: false, reason: "not-found" });
    expect(await serve("tank-levels", seeded.key)).toMatchObject({ status: 404 });
    expect(await serve("tank-gauges", seeded.key)).toMatchObject(SUSPENDED);

    restart();
    expect(await serve("tank-levels", seeded.key)).toMatchObject({ status: 404 });
    site.service!.recover({ actor: ADMIN });
    expect(await serve("tank-levels", seeded.key)).toMatchObject({ status: 401 });
    expect(await serve("tank-gauges", seeded.key)).toMatchObject({ status: 401 });
  });

  it("fails closed when the restored database cannot take the new slug: the API is withdrawn and its grants revoked", async () => {
    start();
    const seeded = await seed();
    publications().setSlug("a2", "pump-flow", ADMIN);
    const backup = copyDatabase("before");
    // a2 is unpublished and holds no grants, so its rename is not journaled, as before.
    publications().setSlug("a2", "pump-flow-2", ADMIN);
    expect(journal().entries).toEqual([]);
    publications().setSlug("a1", "pump-flow", ADMIN, true);
    expect(await serve("pump-flow", seeded.key)).toMatchObject({ status: 200 });

    // In the restored database a2 still holds "pump-flow".
    restoreDatabase(backup);
    expect(slugOf(seeded.apiId)).toBe("tank-levels");
    expect(publications().resolve("tank-levels")).toMatchObject({ ok: false, reason: "unpublished" });
    for (const id of seeded.grantIds) expect(grantRevoked(id).revoke_reason).toBe("slug-retired");
    expect(await serve("tank-levels", seeded.key)).toMatchObject({ status: 404 });
  });

  it("re-applying a rename is a no-op once the API has moved on", async () => {
    start();
    const seeded = await seed();
    const backup = copyDatabase("before");
    publications().setSlug("a1", "tank-gauges", ADMIN);
    publications().setSlug("a1", "tank-dials", ADMIN);
    restoreDatabase(backup);
    expect(slugOf(seeded.apiId)).toBe("tank-dials");
    for (const slug of ["tank-levels", "tank-gauges"]) expect(retiredBy(slug)).toBe(seeded.apiId);
    const plan = { op: "api.slug.retire" as const, targets: { apiId: seeded.apiId, slug: "tank-levels", newSlug: "tank-gauges", at: Date.now(), revokedBy: "u-admin" } };
    expect(site.db.transaction(() => applyReduction(site.db, plan))()).toEqual(emptyEffect());
    expect(slugOf(seeded.apiId)).toBe("tank-dials");
  });

  it("disabling an automation cannot be undone by restoring an older database", async () => {
    start();
    const seeded = await seed();
    expect(await serve("tank-levels", seeded.key)).toMatchObject({ status: 200 });
    const backup = copyDatabase("before-disable");

    expect(await toggle("a1", false)).toMatchObject({ status: 200 });
    expect(await serve("tank-levels", seeded.key)).toMatchObject(UNAVAILABLE);
    expect(journal().entries).toMatchObject([{ op: "automation.disable", status: "committed", targets: { automationId: "a1" } }]);
    expect(auditActions()).toContain("api.automation-disabled");

    const service = restoreDatabase(backup);
    expect(service.status()).toMatchObject({ suspended: true, reason: "restore-detected", reapplied: 1 });
    expect(enabled("a1")).toBe(0);
    expect(publications().resolve("tank-levels")).toMatchObject({ ok: false, reason: "disabled" });
    expect(await serve("tank-levels", seeded.key)).toMatchObject(SUSPENDED);

    restart();
    expect(enabled("a1")).toBe(0);
    // Even with fresh authority after recovery, the API stays disabled until re-enabled.
    site.service!.recover({ actor: ADMIN });
    const a = access();
    const issued = a.issueKey(seeded.clientId, null, ADMIN);
    a.grant(seeded.clientId, "a1", "level", ADMIN);
    expect(await serve("tank-levels", issued.key)).toMatchObject(UNAVAILABLE);
  });

  it("enabling, and disabling an automation without a published API, are not journaled and work as before", async () => {
    start();
    const seeded = await seed();
    expect(await toggle("a2", false)).toMatchObject({ status: 200 });
    expect(enabled("a2")).toBe(0);
    expect(await toggle("a2", true)).toMatchObject({ status: 200 });
    expect(enabled("a2")).toBe(1);
    expect(journal().entries).toEqual([]);

    expect(await toggle("a1", false)).toMatchObject({ status: 200 });
    expect(await toggle("a1", false)).toMatchObject({ status: 200 });
    expect(await toggle("a1", true)).toMatchObject({ status: 200 });
    expect(journal().entries.map((entry) => entry.op)).toEqual(["automation.disable"]);
    expect(await serve("tank-levels", seeded.key)).toMatchObject({ status: 200 });
  });

  it("refuses to disable a serving automation, changing nothing, when the journal cannot record it", async () => {
    start();
    const seeded = await seed();
    fs.appendFileSync(path.join(dir(), segments()[0]!), "garbage\n");
    restart();
    const refused = await toggle("a1", false);
    expect(refused.status).toBe(503);
    expect(refused.error).toMatch(/serves a published Project API.*was not disabled/);
    expect(enabled("a1")).toBe(1);
    // A rename of a published API is refused the same way.
    expect(() => publications().setSlug("a1", "tank-gauges", ADMIN)).toThrow(MachineAccessError);
    expect(slugOf(seeded.apiId)).toBe("tank-levels");
    // An automation without a published API is still disabled normally.
    expect(await toggle("a2", false)).toMatchObject({ status: 200 });
  });

  it.each(["after-intent", "in-transaction", "after-db-commit"] as const)("a crash at %s during a rename or a disable is completed at the next start", async (point) => {
    start();
    const seeded = await seed();
    start({ fault: crashAt(point) });
    expect(() => publications().setSlug("a1", "tank-gauges", ADMIN)).toThrow(SimulatedCrash);
    restart();
    expect(slugOf(seeded.apiId)).toBe("tank-gauges");
    expect(site.service!.suspended()).toBe(false);
    start({ fault: crashAt(point) });
    expect(() => publications().disableAutomation("a1", ADMIN)).toThrow(SimulatedCrash);
    restart();
    expect(enabled("a1")).toBe(0);
    expect(site.service!.suspended()).toBe(false);
    expect(journal().entries.map((entry) => [entry.op, entry.status])).toEqual([["api.slug.retire", "committed"], ["automation.disable", "committed"]]);
  });
});

// ─── Dashboard and MQTT authority (H3b) ───────────────────────────────────────

describe("dashboard and MQTT reductions (H3b)", () => {
  const AT = 1_700_000_000_000;
  const session = (id: string, userId: string, createdAt = AT - 1000) =>
    site.db.prepare("INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, created_at) VALUES (?, ?, ?, ?, ?)").run(id, userId, `h-${id}`, AT * 2, createdAt);
  const sessionIds = () => (site.db.prepare("SELECT id FROM refresh_tokens ORDER BY id").pluck().all() as string[]);

  it("locks dashboard accounts if the journal goes missing during an existing restore suspension", () => {
    start();
    const backup = copyDatabase("before-delete");
    deleteUser("u-pub", ADMIN.actor);
    const restored = restoreDatabase(backup);
    expect(restored.status()).toMatchObject({ suspended: true, reason: "restore-detected", reapplied: 1 });
    expect(dashboardLock(site.db)).toBeNull();

    // A verified restore lets administrators sign in while machine access is suspended.
    session("after-restore", "u-admin");
    expect(sessionIds()).toEqual(["after-restore"]);
    fs.renameSync(dir(), path.join(site.root, "offline-journal"));
    const missing = restart();
    expect(missing.status()).toMatchObject({ suspended: true, reason: "journal-missing", recovery: "discard-untrusted-journal" });
    expect({ lock: dashboardLock(site.db), sessions: sessionIds(), startup: missing.startupOutcome() }).toMatchObject({
      lock: { reason: "journal-missing" },
      sessions: [],
      startup: { dashboardLocked: true, dashboardInvalidated: { sessions: 1 } },
    });

    // Continued absence must preserve the lock without rotating credentials on every start.
    expect(restart().startupOutcome()).toMatchObject({ dashboardLocked: false, dashboardInvalidated: null });
    expect(dashboardLock(site.db)).toMatchObject({ reason: "journal-missing" });
  });

  it("rolls back dashboard invalidation if persisting the suspension fails, then retries on restart", () => {
    start();
    session("current", "u-admin");
    const settingKeys = () => site.db.prepare("SELECT key FROM system_settings ORDER BY key").pluck().all();
    const before = settingKeys();
    fs.renameSync(dir(), path.join(site.root, "offline-journal"));
    site.db.exec(`CREATE TEMP TRIGGER fail_suspension BEFORE UPDATE OF suspended ON machine_access_state
      BEGIN SELECT RAISE(ABORT, 'suspension write failed'); END`);
    const failed = new MachineAccessService(site.db, {
      secretsDir: site.secretsDir, keyringFile: site.keyringFile, keyring: loadKeyring(site.keyringFile),
    });
    expect(() => failed.start()).toThrow("suspension write failed");
    expect(failed.startupOutcome()).toMatchObject({ dashboardInvalidated: null, dashboardLocked: false });
    expect(state().suspended).toBe(0);
    expect(settingKeys()).toEqual(before);
    expect(sessionIds()).toEqual(["current"]);

    // Reopening SQLite removes the failing connection's temporary trigger.
    expect(restart().status()).toMatchObject({ suspended: true, reason: "journal-missing" });
    expect(site.service!.startupOutcome()).toMatchObject({ dashboardInvalidated: { sessions: 1 }, dashboardLocked: true });
    expect(dashboardLock(site.db)).toMatchObject({ reason: "journal-missing" });
    expect(sessionIds()).toEqual([]);
  });

  it("checks the targets of every new operation", () => {
    const cases: Array<[Parameters<typeof checkTargets>[0], Record<string, unknown>]> = [
      ["user.delete", { userId: "u", at: AT, revokedBy: "a", approvals: { userId: "other", reason: "publisher-deleted", apis: [], grantIds: [], at: AT, revokedBy: "a" } }],
      ["user.demote", { userId: "u", at: AT }],
      ["user.password", { userId: "u", passwordHash: "$2b$12$plain", at: AT }],
      ["sessions.revoke", { sessionIds: "s1", userId: null, at: AT }],
      ["mqtt.credential.delete", { credentialId: "c", at: AT }],
    ];
    for (const [op, targets] of cases) expect(() => checkTargets(op, targets)).toThrow(ReductionTargetError);
    expect(checkTargets("user.demote", { userId: "u", at: AT, revokedBy: "a", approvals: null }).op).toBe("user.demote");
  });

  it("ends sessions by id and by account, only those that existed at the time", () => {
    session("s1", "u-admin");
    session("s2", "u-pub");
    session("s3", "u-pub", AT + 1000);
    const effect = site.db.transaction(() => applyReduction(site.db, { op: "sessions.revoke", targets: { sessionIds: ["s1", "gone"], userId: "u-pub", at: AT } }))();
    expect(effect.sessions).toBe(2);
    expect(sessionIds()).toEqual(["s3"]);
  });

  it("never removes the last administrator on replay: the account is locked and its sessions ended", () => {
    site.db.prepare("UPDATE users SET role = 'user' WHERE id = 'u-pub'").run();
    session("s1", "u-admin");
    for (const op of ["user.delete", "user.demote"] as const) {
      site.db.transaction(() => applyReduction(site.db, { op, targets: { userId: "u-admin", at: AT, revokedBy: "x", approvals: null } }))();
      expect(site.db.prepare("SELECT role, password_hash FROM users WHERE id = 'u-admin'").get()).toEqual({ role: "admin", password_hash: LOCKED_PASSWORD_HASH });
    }
    expect(sessionIds()).toEqual([]);
  });

  it("refuses a sealed password that is not a bcrypt hash, and opens one only at its own account", () => {
    const ring = loadKeyring(site.keyringFile);
    const keyFor = (id: string) => keyById(ring, id);
    const notBcrypt = sealSecret("plaintext", activeKey(ring), "journal-secret", passwordJournalContext("u-pub"));
    expect(() => applyReduction(site.db, { op: "user.password", targets: { userId: "u-pub", passwordHash: notBcrypt, at: AT } }, { keyFor })).toThrow(/not a bcrypt hash/);
    const elsewhere = sealSecret("$2b$04$abcdefghijklmnopqrstuv", activeKey(ring), "journal-secret", passwordJournalContext("u-admin"));
    expect(() => applyReduction(site.db, { op: "user.password", targets: { userId: "u-pub", passwordHash: elsewhere, at: AT } }, { keyFor })).toThrow();
  });

  it("removes an MQTT credential once, and reports it to the backend after a restore", () => {
    start();
    site.db.prepare("INSERT INTO mqtt_credentials (id, device_name, username, password_hash, created_at) VALUES ('m1', 'Gate', 'mqtt-gate', '$7$x', 1)").run();
    const backup = copyDatabase("before");
    const plan = { op: "mqtt.credential.delete" as const, targets: { credentialId: "m1", username: "mqtt-gate", at: Date.now() } };
    withAuthorityReduction(site.db, plan, () => applyReduction(site.db, plan));
    expect(site.db.transaction(() => applyReduction(site.db, plan))().mqttCredentials).toBe(0);
    const restored = restoreDatabase(backup);
    expect(restored.startupOutcome()).toMatchObject({ restoreDetected: true, revokedMqttUsernames: ["mqtt-gate"] });
    expect(site.db.prepare("SELECT COUNT(*) FROM mqtt_credentials").pluck().get()).toBe(0);
  });

  it("while the journal is unusable, a session or credential change is still made, unjournaled; one that withdraws approvals is refused", async () => {
    start();
    await seed();
    session("s1", "u-admin");
    fs.appendFileSync(path.join(dir(), segments()[0]!), "garbage\n");
    const service = restart();
    expect(service.status().reason).toBe("journal-untrusted");
    const lines = fs.readFileSync(path.join(dir(), segments()[0]!), "utf8");
    session("s2", "u-admin");
    const plan = { op: "sessions.revoke" as const, targets: { sessionIds: ["s2"], userId: null, at: Date.now() } };
    withAuthorityReduction(site.db, plan, () => applyReduction(site.db, plan));
    expect(sessionIds()).toEqual([]);
    expect(fs.readFileSync(path.join(dir(), segments()[0]!), "utf8")).toBe(lines);
    // A publisher's demotion withdraws Project API approvals: refused, as in H3a.
    await expect(updateUser("u-pub", { role: "user" }, { userId: "u-admin", username: "admin" })).rejects.toThrow(MachineAccessError);
    expect(site.db.prepare("SELECT role FROM users WHERE id = 'u-pub'").pluck().get()).toBe("admin");
    // Other refusals are not swallowed.
    expect(() => withAuthorityReduction(site.db, plan, () => { throw new Error("boom"); })).toThrow("boom");
  });

  it("ends dashboard authority once when the journal turns out untrusted, not at every start", () => {
    start();
    const before = site.db.prepare("SELECT value FROM system_settings WHERE key = 'jwt_secret'").pluck().get();
    session("s1", "u-admin");
    fs.appendFileSync(path.join(dir(), segments()[0]!), "garbage\n");
    const service = restart();
    expect(service.startupOutcome().dashboardInvalidated).toEqual({ sessions: 1, jwtSecretRotated: true });
    const after = site.db.prepare("SELECT value FROM system_settings WHERE key = 'jwt_secret'").pluck().get();
    expect(after).not.toBe(before);
    expect(site.db.prepare("SELECT value FROM system_settings WHERE key = 'auth_tokens_not_before'").pluck().get()).toEqual(expect.any(String));
    session("s2", "u-admin");
    expect(restart().startupOutcome().dashboardInvalidated).toBeNull();
    expect(sessionIds()).toEqual(["s2"]);
  });
});

// ─── Crash matrix ─────────────────────────────────────────────────────────────

describe("a crash during a revocation", () => {
  it.each(["after-intent", "in-transaction", "after-db-commit", "after-mark"] as const)("at %s leaves the key revoked after restart, and not suspended", async (point) => {
    start();
    const seeded = await seed();
    start({ fault: crashAt(point) });
    expect(() => access().revokeKey(seeded.clientId, seeded.credentialId, ADMIN)).toThrow(SimulatedCrash);
    const service = restart();
    expect(credentialRevoked(seeded.credentialId)).toBe(true);
    expect(service.suspended()).toBe(false);
    expect(state().epoch).toBe(1);
    expect(journal().entries).toMatchObject([{ seq: 1, status: "committed" }]);
    // And the next change carries on from there.
    access().setClientStatus(seeded.clientId, "disabled", ADMIN);
    expect(restart().suspended()).toBe(false);
    expect(state().epoch).toBe(2);
  });

  it("before the intent is written changes nothing", async () => {
    start();
    const seeded = await seed();
    rotateRootKey();
    start({ fault: crashAt("segment-temp-written") });
    expect(() => access().revokeKey(seeded.clientId, seeded.credentialId, ADMIN)).toThrow(SimulatedCrash);
    const service = restart();
    expect(credentialRevoked(seeded.credentialId)).toBe(false);
    expect(service.suspended()).toBe(false);
    expect(fs.readdirSync(dir()).filter((name) => name.endsWith(".tmp"))).toEqual([]);
  });

  it("just after a new segment is linked, before the intent, changes nothing and the segment is kept", async () => {
    start();
    const seeded = await seed();
    rotateRootKey();
    start({ fault: crashAt("segment-linked") });
    expect(() => access().revokeKey(seeded.clientId, seeded.credentialId, ADMIN)).toThrow(SimulatedCrash);
    const service = restart();
    expect(segments()).toHaveLength(2);
    expect(credentialRevoked(seeded.credentialId)).toBe(false);
    expect(service.suspended()).toBe(false);
    access().revokeKey(seeded.clientId, seeded.credentialId, ADMIN);
    expect(restart().suspended()).toBe(false);
    expect(journal().entries).toMatchObject([{ seq: 1, op: "key.revoke", status: "committed" }]);
  });
});

describe("a failed change", () => {
  it("is aborted in the journal and leaves the database unchanged", async () => {
    start();
    const seeded = await seed();
    expect(() => site.service!.reduce({ op: "key.revoke", targets: { credentialId: seeded.credentialId, at: Date.now() } }, () => {
      site.db.prepare("UPDATE api_credentials SET revoked_at = 1 WHERE id = ?").run(seeded.credentialId);
      throw new Error("constraint");
    })).toThrow("constraint");
    expect(credentialRevoked(seeded.credentialId)).toBe(false);
    expect(state().epoch).toBe(0);
    expect(journal().entries).toMatchObject([{ seq: 1, status: "aborted" }]);
    expect(restart().suspended()).toBe(false);
    expect(credentialRevoked(seeded.credentialId)).toBe(false);
  });

  it("is refused, and machine access suspended, when the intent cannot be written", async () => {
    start();
    const seeded = await seed();
    rotateRootKey();
    start({ fault: (point) => { if (point === "segment-temp-written") throw new Error("ENOSPC"); } });
    expect(() => access().revokeKey(seeded.clientId, seeded.credentialId, ADMIN)).toThrow(/could not record this change/);
    expect(credentialRevoked(seeded.credentialId)).toBe(false);
    expect(site.service!.suspended()).toBe(true);
    expect(state()).toMatchObject({ suspended: 1, suspended_reason: "journal-unwritable" });
    expect(() => access().setClientStatus(seeded.clientId, "disabled", ADMIN)).toThrow(MachineAccessError);
    // Once the journal is writable again, a restart lifts that suspension.
    expect(restart().suspended()).toBe(false);
    access().revokeKey(seeded.clientId, seeded.credentialId, ADMIN);
    expect(credentialRevoked(seeded.credentialId)).toBe(true);
  });

  it("cannot start inside another change, or inside an open transaction", async () => {
    start();
    const seeded = await seed();
    const service = site.service!;
    const plan = { op: "client.disable" as const, targets: { clientId: seeded.clientId, at: Date.now() } };
    expect(() => service.reduce(plan, () => service.reduce(plan, () => 1))).toThrow(/already in progress/);
    expect(() => site.db.transaction(() => withReduction(site.db, plan, () => 1))()).toThrow(/inside an open transaction/);
    expect(service.suspended()).toBe(false);
  });

  it("is refused when the database epoch changed behind the service's back", async () => {
    start();
    const seeded = await seed();
    site.db.prepare("UPDATE machine_access_state SET epoch = 7").run();
    expect(() => access().revokeKey(seeded.clientId, seeded.credentialId, ADMIN)).toThrow(MachineAccessError);
    expect(site.service!.suspended()).toBe(true);
  });

  it("checks the targets it journals", () => {
    start();
    expect(() => site.service!.reduce({ op: "key.revoke", targets: { credentialId: "", at: 0 } }, () => 1)).toThrow(/malformed targets/);
    expect(journal().entries).toEqual([]);
  });
});

// ─── Key rotation ─────────────────────────────────────────────────────────────

describe("H2 key rotation", () => {
  it("starts a segment under each new key and verifies the chain across them", async () => {
    start();
    const seeded = await seed();
    const a = access();
    const keys = [loadKeyring(site.keyringFile).keys[0]!.id];
    a.revokeGrant(seeded.clientId, "a1", "flow", ADMIN);
    keys.push(rotateRootKey());
    restart();
    access().revokeGrant(seeded.clientId, "a1", "level", ADMIN);
    keys.push(rotateRootKey());
    restart();
    access().revokeKey(seeded.clientId, seeded.credentialId, ADMIN);
    expect(segments()).toHaveLength(3);
    expect(journalKeyIds(dir())).toEqual([...keys].sort());
    const service = restart();
    expect(service.suspended()).toBe(false);
    expect(journal().entries.map((entry) => entry.seq)).toEqual([1, 2, 3]);
  });

  it("rotation between the intent and its mark: the mark goes into the new key's segment", async () => {
    start();
    const seeded = await seed();
    start({ fault: crashAt("after-db-commit") });
    expect(() => access().revokeKey(seeded.clientId, seeded.credentialId, ADMIN)).toThrow(SimulatedCrash);
    rotateRootKey();
    expect(restart().suspended()).toBe(false);
    expect(segments()).toHaveLength(2);
    expect(journal().entries).toMatchObject([{ seq: 1, status: "committed" }]);
  });

  it("a retained segment whose key left the keyring makes the journal untrusted", async () => {
    start();
    const seeded = await seed();
    access().revokeKey(seeded.clientId, seeded.credentialId, ADMIN);
    const first = loadKeyring(site.keyringFile).keys[0]!.id;
    rotateRootKey();
    restart();
    const ring = loadKeyring(site.keyringFile);
    replaceKeyringAtomic(site.keyringFile, { ...ring, keys: ring.keys.filter((key) => key.id !== first) });
    expect(restart().status()).toMatchObject({ suspended: true, reason: "journal-untrusted" });
  });
});

// ─── Recovery ─────────────────────────────────────────────────────────────────

describe("recovery", () => {
  it("is refused when machine access is not suspended, unless forced", async () => {
    start();
    const seeded = await seed();
    const service = site.service!;
    expect(() => service.recover()).toThrow(/not suspended/);
    expect(service.recover({ force: true, actor: ADMIN })).toMatchObject({ mode: "journaled", revokedCredentials: 1, revokedGrants: 2 });
    expect(canCall(seeded)).toBe("401");
  });

  it("needs explicit consent to discard an untrusted journal", async () => {
    start();
    await seed();
    fs.appendFileSync(path.join(dir(), segments()[0]!), "garbage\n");
    const service = restart();
    expect(() => service.recover({ actor: ADMIN })).toThrow(/cannot be trusted/);
    expect(service.suspended()).toBe(true);
  });

  it("with an untrusted journal: revokes everything, archives the journal and starts a new one past the old epoch", async () => {
    start();
    const seeded = await seed();
    access().revokeGrant(seeded.clientId, "a1", "flow", ADMIN);
    fs.appendFileSync(path.join(dir(), segments()[0]!), "garbage\n");
    const service = restart();
    const report = service.recover({ discardUntrustedJournal: true, actor: ADMIN });
    expect(report).toMatchObject({ mode: "discard-untrusted-journal", revokedCredentials: 1, revokedGrants: 1 });
    expect(report.archivedJournal && fs.existsSync(report.archivedJournal)).toBeTruthy();
    expect(service.suspended()).toBe(false);
    expect(canCall(seeded)).toBe("401");
    const j = journal();
    expect(j.startEpoch).toBe(2);
    expect(j.recoveryId).toEqual(expect.any(String));
    expect(loadKeyring(site.keyringFile).accessJournal?.genesis).toBe(j.genesisHash);
    expect(restart().suspended()).toBe(false);
  });

  it("recovers an installation whose journal is missing", async () => {
    start();
    const seeded = await seed();
    fs.rmSync(dir(), { recursive: true });
    const service = restart();
    expect(service.recover({ discardUntrustedJournal: true, actor: ADMIN })).toMatchObject({ archivedJournal: null, revokedCredentials: 1 });
    expect(canCall(seeded)).toBe("401");
    expect(restart().suspended()).toBe(false);
  });

  it.each([
    "recovery-revoked", "recovery-archived", "segment-temp-written", "segment-linked", "recovery-genesis", "recovery-marker",
  ] as const)("resumes after a crash at %s, never leaving old credentials usable", async (point) => {
    start();
    const seeded = await seed();
    fs.appendFileSync(path.join(dir(), segments()[0]!), "garbage\n");
    restart();
    start({ fault: crashAt(point) });
    expect(() => site.service!.recover({ discardUntrustedJournal: true, actor: ADMIN })).toThrow(SimulatedCrash);
    expect(credentialRevoked(seeded.credentialId)).toBe(true);

    const recoveryId = state().recovery_id;
    expect(recoveryId).toBeTypeOf("string");
    const service = restart();
    expect(service.status()).toMatchObject({ suspended: true, reason: "recovery-in-progress" });
    expect(state().recovery_id).toBe(recoveryId);
    expect(canCall(seeded)).toBe("401");
    service.recover({ discardUntrustedJournal: true, actor: ADMIN });
    expect(service.suspended()).toBe(false);
    expect(restart().suspended()).toBe(false);
    expect(journal()).toMatchObject({ startEpoch: 1, entries: [] });
    // Never more than one archive of the untrusted journal, which is never deleted.
    const archives = fs.readdirSync(site.secretsDir).filter((name) => name.startsWith("access-journal.untrusted-"));
    expect(archives).toHaveLength(1);
  });

  it("after H2 recovers a lost keyring, machine access stays suspended until access recovery revokes the old keys", async () => {
    // A bound installation (H2) with a journal and live machine authority.
    fs.rmSync(site.keyringFile);
    startSecrets(site.db, site.dbPath, secretLookup, {});
    start();
    const seeded = await seed();
    access().revokeGrant(seeded.clientId, "a1", "flow", ADMIN);
    // The keyring is lost; H2 recover makes a new one.
    site.db.close();
    fs.rmSync(site.keyringFile);
    fs.rmSync(path.join(site.secretsDir, "keyring.prev.json"), { force: true });
    const offline = openDatabaseExclusive(site.dbPath);
    const report = recoverLostKeyring(offline, site.keyringFile, secretLookup, { env: {} });
    offline.close();
    expect(report.machineAccessSuspended).toEqual({ credentials: 1, grants: 1 });
    expect(loadKeyring(site.keyringFile).accessJournal).toBeUndefined();

    // The old journal cannot be verified, and the suspension recover set is kept.
    site.db = openDb(site.dbPath);
    const service = start();
    expect(service.status()).toMatchObject({ suspended: true, reason: "keyring-recovered", recovery: "discard-untrusted-journal" });
    expect(canCall(seeded)).toBe("503");
    expect(() => service.trustCurrentState(ADMIN)).toThrow(MachineAccessError);
    expect(() => service.recover({ actor: ADMIN })).toThrow(/cannot be trusted/);
    expect(restart().status().reason).toBe("keyring-recovered");

    site.service!.recover({ discardUntrustedJournal: true, actor: ADMIN });
    expect(canCall(seeded)).toBe("401");
    expect(restart().suspended()).toBe(false);
    expect(loadKeyring(site.keyringFile).accessJournal?.genesis).toBe(journal().genesisHash);
  });

  it("journaled recovery that crashes before its commit is finished at the next start", async () => {
    start();
    const seeded = await seed();
    const backup = copyDatabase("before");
    access().revokeKey(seeded.clientId, seeded.credentialId, ADMIN);
    restoreDatabase(backup, { fault: crashAt("in-transaction") });
    expect(() => site.service!.recover({ actor: ADMIN })).toThrow(SimulatedCrash);
    // The intent was durable; the start replays it and stays suspended.
    const service = restart();
    expect(service.status()).toMatchObject({ suspended: true, reason: "restore-detected", invalidates: { credentials: 0, grants: 0 } });
    service.recover({ actor: ADMIN });
    expect(service.suspended()).toBe(false);
  });
});
