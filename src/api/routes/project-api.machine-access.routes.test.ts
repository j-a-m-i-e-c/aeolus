// src/api/routes/project-api.machine-access.routes.test.ts — the admin status and
// recovery routes for machine access (H3a), against a real journal on disk.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { runMigrations } from "../../db/migration-runner.js";
import { migrations } from "../../db/migrations/index.js";
import { createKeyringExclusive, generateKeyring, loadKeyring } from "../../secrets/keyring.js";
import { createProjectApiStore } from "../../project-api/publication-store.js";
import { createApiAccessStore } from "../../project-api/access-store.js";
import { installMachineAccess, MachineAccessService, unjournaledMachineAccessForTests } from "../../access/service.js";
import { errorHandler } from "../middleware/error-handler.js";
import { createProjectApiRoutes } from "./project-api.routes.js";
vi.mock("../../logger.js", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() } }));

const ADMIN = { userId: "u-admin", username: "admin", role: "admin" as const, groupId: null };
const CONFIRM = { confirm: "revoke-all-machine-access" };
let root = "";
let dbPath = "";
let secretsDir = "";
let db: DatabaseType;
let service: MachineAccessService;

function open(): DatabaseType {
  const connection = new Database(dbPath);
  connection.pragma("journal_mode = WAL");
  connection.pragma("foreign_keys = ON");
  return connection;
}
function start(): void {
  service = new MachineAccessService(db, { secretsDir, keyringFile: path.join(secretsDir, "keyring.json"), keyring: loadKeyring(path.join(secretsDir, "keyring.json")) }).start();
  installMachineAccess(service);
}

async function request(method: string, url: string, body?: unknown, user: Record<string, unknown> = ADMIN, publicDemo = false) {
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => { (req as unknown as { user: unknown }).user = user; next(); });
  app.use("/api/project-apis", createProjectApiRoutes(db, createProjectApiStore(db), createApiAccessStore(db), { machineAccess: service, publicDemo }));
  app.use(errorHandler);
  const server = app.listen(0);
  try {
    const res = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}${url}`, {
      method, headers: { "Content-Type": "application/json" }, body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, body: (text ? JSON.parse(text) : {}) as Record<string, any> };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

/** A client with one live key, created through the API. */
async function clientWithKey(): Promise<{ clientId: string; credentialId: string }> {
  const client = await request("POST", "/api/project-apis/clients", { name: "Farm" });
  const issued = await request("POST", `/api/project-apis/clients/${client.body.id}/keys`, {});
  return { clientId: client.body.id, credentialId: issued.body.credential.id };
}
const revoked = (credentialId: string) => (db.prepare("SELECT revoked_at FROM api_credentials WHERE id = ?").pluck().get(credentialId) as number | null) !== null;

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "aeolus-access-routes-"));
  dbPath = path.join(root, "aeolus.db");
  secretsDir = path.join(root, "secrets");
  fs.mkdirSync(secretsDir);
  createKeyringExclusive(path.join(secretsDir, "keyring.json"), generateKeyring());
  db = open();
  runMigrations(db, migrations, { skipCheckpoint: true });
  db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u-admin', 'admin', 'x', 'admin', 1)").run();
  start();
});
afterEach(() => {
  installMachineAccess(unjournaledMachineAccessForTests);
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("machine access status", () => {
  it("reports working access with an explanation and live counts", async () => {
    await clientWithKey();
    const res = await request("GET", "/api/project-apis/access");
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ suspended: false, reason: null, explanation: "Machine access is working normally.", invalidates: { credentials: 1, grants: 0 } });
  });

  it("is for real admins only, and refused in the public demo", async () => {
    expect((await request("GET", "/api/project-apis/access", undefined, { ...ADMIN, role: "user" })).status).toBe(403);
    expect((await request("GET", "/api/project-apis/access", undefined, { ...ADMIN, sessionType: "public-demo" })).status).toBe(403);
    expect((await request("GET", "/api/project-apis/access", undefined, ADMIN, true)).status).toBe(403);
    expect((await request("POST", "/api/project-apis/access/recovery", CONFIRM, { ...ADMIN, role: "user" })).status).toBe(403);
  });
});

describe("access recovery", () => {
  it("needs the confirmation phrase, and a suspension", async () => {
    const { credentialId } = await clientWithKey();
    expect((await request("POST", "/api/project-apis/access/recovery", {})).status).toBe(400);
    expect((await request("POST", "/api/project-apis/access/recovery", { confirm: "yes" })).status).toBe(400);
    const refused = await request("POST", "/api/project-apis/access/recovery", CONFIRM);
    expect(refused).toMatchObject({ status: 409, body: { details: { reason: "not-suspended" } } });
    expect(revoked(credentialId)).toBe(false);
  });

  it("after a restore is detected: explains it, then revokes every key and grant and lifts the suspension", async () => {
    const { clientId, credentialId } = await clientWithKey();
    const other = await request("POST", `/api/project-apis/clients/${clientId}/keys`, {});
    const backup = path.join(root, "backup.db");
    db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);
    expect((await request("POST", `/api/project-apis/clients/${clientId}/keys/${credentialId}/revoke`)).status).toBe(200);
    db.close();
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(dbPath + suffix, { force: true });
    fs.copyFileSync(backup, dbPath);
    db = open();
    start();

    const status = await request("GET", "/api/project-apis/access");
    expect(status.body).toMatchObject({ suspended: true, reason: "restore-detected", recovery: "journaled", reapplied: 1, invalidates: { credentials: 1, grants: 0 } });
    expect(status.body.explanation).toMatch(/restored from an earlier copy/);
    expect(revoked(credentialId)).toBe(true);

    const res = await request("POST", "/api/project-apis/access/recovery", CONFIRM);
    expect(res).toMatchObject({ status: 200, body: { mode: "journaled", revokedCredentials: 1, revokedGrants: 0, revokedEventApprovals: 0, archivedJournal: false, status: { suspended: false } } });
    expect(revoked(other.body.credential.id)).toBe(true);
    const audit = db.prepare("SELECT actor_user_id FROM project_api_audit WHERE action = 'access.recovery'").pluck().all();
    expect(audit).toContain("u-admin");
  });

  it("with an untrusted journal: refused without consent to replace it, then done with it", async () => {
    const { credentialId } = await clientWithKey();
    fs.appendFileSync(path.join(secretsDir, "access-journal", "segment-000001.jsonl"), "garbage\n");
    db.close();
    db = open();
    start();
    expect((await request("GET", "/api/project-apis/access")).body).toMatchObject({ suspended: true, reason: "journal-untrusted", recovery: "discard-untrusted-journal" });
    expect(await request("POST", "/api/project-apis/access/recovery", CONFIRM)).toMatchObject({ status: 409, body: { details: { reason: "needs-discard" } } });
    expect(revoked(credentialId)).toBe(false);
    const res = await request("POST", "/api/project-apis/access/recovery", { ...CONFIRM, discardUntrustedJournal: true });
    expect(res).toMatchObject({ status: 200, body: { mode: "discard-untrusted-journal", revokedCredentials: 1, archivedJournal: true, status: { suspended: false } } });
    expect(revoked(credentialId)).toBe(true);
  });

  it("a revocation the journal cannot record is refused with 503, not a server error", async () => {
    const { clientId, credentialId } = await clientWithKey();
    fs.appendFileSync(path.join(secretsDir, "access-journal", "segment-000001.jsonl"), "garbage\n");
    db.close();
    db = open();
    start();
    const res = await request("POST", `/api/project-apis/clients/${clientId}/keys/${credentialId}/revoke`);
    expect(res).toMatchObject({ status: 503, body: { details: { reason: "unavailable" } } });
    expect(res.body.error).toMatch(/access journal is unavailable/);
  });
});
