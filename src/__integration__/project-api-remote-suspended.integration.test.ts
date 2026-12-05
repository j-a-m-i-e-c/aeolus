// src/__integration__/project-api-remote-suspended.integration.test.ts — two installations
// in one process (H3a): an Aeolus Remote connector reads a published Project API over
// real HTTP. When the publishing installation detects a restored database and suspends
// machine access, the consumer keeps its last reading marked stale as
// "remote-unavailable", never an error and never fresh data. After the publisher's
// recovery the old key is refused, so the consumer withdraws the reading.
//
// Disposable installations in temporary directories only.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { Server } from "node:http";
import express from "express";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import { createKeyringExclusive, generateKeyring, loadKeyring } from "../secrets/keyring.js";
import { compileProjectApi } from "../project-api/api-compiler.js";
import { createProjectApiStore, type AuditContext } from "../project-api/publication-store.js";
import { createApiAccessStore } from "../project-api/access-store.js";
import { createExposedApiRouter } from "../project-api/exposed-router.js";
import { createRequestLimiter } from "../project-api/request-limits.js";
import { installMachineAccess, MachineAccessService, unjournaledMachineAccessForTests } from "../access/service.js";
import { AeolusRemoteConnector } from "../connectors/aeolus-remote/connector.js";

vi.mock("../logger.js", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) } }));

let isolatedVmAvailable = true;
try {
  await import("isolated-vm");
} catch {
  isolatedVmAvailable = false;
}
const realIt = isolatedVmAvailable ? it : it.skip;

const ADMIN: AuditContext = { actor: { userId: "u-admin", username: "admin" }, requestId: "req" };
let root = "";
let dbPath = "";
let secretsDir = "";
let db: DatabaseType;
let service: MachineAccessService;
let server: Server;
let port = 0;

function open(): DatabaseType {
  const connection = new Database(dbPath);
  connection.pragma("journal_mode = WAL");
  connection.pragma("foreign_keys = ON");
  return connection;
}
/** Start (or restart) the publishing installation's machine access and its /api/exposed. */
async function startPublisher(): Promise<void> {
  const keyringFile = path.join(secretsDir, "keyring.json");
  service = new MachineAccessService(db, { secretsDir, keyringFile, keyring: loadKeyring(keyringFile) }).start();
  installMachineAccess(service);
  const app = express();
  app.use("/api/exposed", createExposedApiRouter({
    publications: createProjectApiStore(db),
    access: createApiAccessStore(db),
    machineAccessSuspended: () => service.suspended(),
    stateFor: () => ({ get: () => 61, getAll: () => ({ level: 61 }) }),
    limiter: createRequestLimiter({ perMinute: 1000, concurrentPerClient: 4 }),
    requireHttps: false,
    logger: { info: vi.fn(), warn: vi.fn() },
  }));
  await new Promise<void>((resolve) => { server = app.listen(port, "127.0.0.1", () => resolve()); });
  port = (server.address() as { port: number }).port;
}
async function stopPublisher(): Promise<void> {
  await new Promise((resolve) => server.close(resolve));
}

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), "aeolus-remote-suspended-"));
  dbPath = path.join(root, "publisher.db");
  secretsDir = path.join(root, "secrets");
  fs.mkdirSync(secretsDir);
  createKeyringExclusive(path.join(secretsDir, "keyring.json"), generateKeyring());
  db = open();
  runMigrations(db, migrations, { skipCheckpoint: true });
  db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u-admin', 'admin', 'x', 'admin', 1)").run();
  db.prepare(`INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, authored_unrestricted, revision, created_at)
    VALUES ('a1', 'Tanks', 't', 'script', 1, 1, 1, 1)`).run();
  port = 0;
});
afterEach(() => {
  installMachineAccess(unjournaledMachineAccessForTests);
  db.close();
  fs.rmSync(root, { recursive: true, force: true });
});

describe("an Aeolus Remote consumer of a suspended publisher", () => {
  realIt("keeps the last reading marked stale (remote-unavailable), then withdraws it once recovery revokes the key", async () => {
    await startPublisher();
    const publications = createProjectApiStore(db);
    const access = createApiAccessStore(db);
    publications.setSlug("a1", "site-a", ADMIN);
    const api = (await compileProjectApi([
      { path: "api/routes.json", content: JSON.stringify({ version: 1, routes: [{ id: "summary", method: "GET", path: "/summary", handler: "summary", response: { type: "object" } }] }) },
      { path: "api/handlers.ts", content: "export function summary() { return { level: state.get(\"level\") }; }" },
    ]))!;
    publications.publish("a1", api, 1, api.contentHash, ADMIN);
    const client = access.createClient("Consumer", ADMIN);
    const { key } = access.issueKey(client.id, null, ADMIN);
    const spare = access.issueKey(client.id, null, ADMIN);
    access.grant(client.id, "a1", "summary", ADMIN);
    const backup = path.join(root, "backup.db");
    db.exec(`VACUUM INTO '${backup.replace(/'/g, "''")}'`);

    const consumer = new AeolusRemoteConnector({
      baseUrl: `http://127.0.0.1:${port}`, endpointPath: "/api/exposed/v1/site-a/summary", apiKey: key, allowPlaintextHttp: true,
    }, "consumer-1");
    const read = async () => (await consumer.discoverDevices())[0]!.state as Record<string, unknown>;
    expect(await read()).toMatchObject({ data: { level: 61 }, stale: false, httpStatus: 200 });

    // The publisher revokes another key, then its database is restored from before that.
    access.revokeKey(client.id, spare.credential.id, ADMIN);
    await stopPublisher();
    db.close();
    for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(dbPath + suffix, { force: true });
    fs.copyFileSync(backup, dbPath);
    db = open();
    await startPublisher();
    expect(service.status()).toMatchObject({ suspended: true, reason: "restore-detected" });

    const suspended = await read();
    expect(suspended).toMatchObject({ data: { level: 61 }, stale: true, staleReason: "remote-unavailable", httpStatus: 503 });

    // Recovery revokes every key: the consumer's key is refused and the reading withdrawn.
    service.recover({ actor: ADMIN });
    const refused = await read();
    expect(refused).toMatchObject({ stale: true, staleReason: "unauthorized", httpStatus: 401 });
    expect(refused.data).toBeNull();
    await consumer.dispose();
    await stopPublisher();
  });
});
