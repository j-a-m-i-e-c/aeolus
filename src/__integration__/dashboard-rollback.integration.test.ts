// src/__integration__/dashboard-rollback.integration.test.ts — H3b: an older database
// restored under the current secrets volume cannot bring back dashboard authority that
// was withdrawn after it was copied: deleted or demoted admins, old passwords, ended
// sessions, earlier access tokens, removed MQTT device credentials.
//
// Each test is a disposable installation (real H2 keyring and encrypted secrets, real
// H3a journal). "Restart" closes the database, runs the H2 and H3 startup again and drops
// the token caches, as a new backend process would. "Restore" puts a consistent copy
// (VACUUM INTO) of an earlier database back and keeps the secrets volume. The MQTT test
// runs a real Mosquitto broker in Docker and is skipped without Docker.
import { dockerAvailable } from "../__test-helpers__/docker-available.js";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import bcrypt from "bcrypt";
import express from "express";
import { rateLimit } from "express-rate-limit";
import { TEST_API_RATE_LIMIT } from "../__test-helpers__/api-rate-limit.js";
import mqtt from "mqtt";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createInstallation, lookup, removeInstallation, type Installation } from "../__test-helpers__/h2c-fixtures.js";

const current = vi.hoisted(() => ({ db: null as unknown as import("better-sqlite3").Database }));
vi.mock("../db/database.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/database.js")>()),
  getDatabase: () => current.db,
}));
vi.mock("../logger.js", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), fatal: vi.fn() } }));

const { startSecrets } = await import("../secrets/startup.js");
const { installMachineAccess, MachineAccessService, SimulatedCrash, unjournaledMachineAccessForTests } = await import("../access/service.js");
const { loadKeyring } = await import("../secrets/keyring.js");
const { readSecretSetting } = await import("../secrets/secret-store.js");
const { _resetSecretCache, generateAccessToken } = await import("../auth/token-service.js");
const { authenticate } = await import("../auth/auth-middleware.js");
const { createAuthRoutes } = await import("../api/routes/auth.routes.js");
const { errorHandler } = await import("../api/middleware/error-handler.js");
const authService = await import("../auth/auth-service.js");
const userService = await import("../auth/user-service.js");
const mqttCredentials = await import("../auth/mqtt-credential-service.js");
const dashboardLockModule = await import("../auth/dashboard-lock.js");
const { MqttProvisioningService } = await import("../mqtt/mqtt-provisioning-service.js");

type Service = InstanceType<typeof MachineAccessService>;
const ACTOR = { userId: "u-boss", username: "boss" };
const PASSWORDS = { boss: "boss-password-1", alice: "alice-password-1", bob: "bob-password-1" } as const;

let inst: Installation;
let service: Service;

function open(): DatabaseType {
  const db = new Database(inst.dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  return db;
}

/** A backend start: H2 (keyring, binding), then H3 (journal, replay), with no cached token state. */
function boot(fault?: (point: string) => void): Service {
  current.db = open();
  startSecrets(current.db, inst.dbPath, lookup, {});
  service = new MachineAccessService(current.db, {
    secretsDir: inst.secretsDir, keyringFile: inst.keyringFile, keyring: loadKeyring(inst.keyringFile), fault: fault as never,
  }).start();
  installMachineAccess(service);
  _resetSecretCache();
  return service;
}
function stop(): void {
  installMachineAccess(unjournaledMachineAccessForTests);
  if (current.db?.open) current.db.close();
}
const restart = (fault?: (point: string) => void): Service => { stop(); return boot(fault); };

function copyDatabase(name: string): string {
  const file = path.join(inst.root, `${name}.db`);
  current.db.exec(`VACUUM INTO '${file.replace(/'/g, "''")}'`);
  return file;
}
function restoreDatabase(copy: string, fault?: (point: string) => void): Service {
  stop();
  for (const suffix of ["", "-wal", "-shm"]) fs.rmSync(inst.dbPath + suffix, { force: true });
  fs.copyFileSync(copy, inst.dbPath);
  return boot(fault);
}

function addUser(id: string, username: keyof typeof PASSWORDS, role: "admin" | "user"): void {
  current.db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)")
    .run(id, username, bcrypt.hashSync(PASSWORDS[username], 4), role, Date.now());
}
const userRow = (id: string) => current.db.prepare("SELECT username, role FROM users WHERE id = ?").get(id) as { username: string; role: string } | undefined;
const sessions = (userId: string) => (current.db.prepare("SELECT COUNT(*) AS n FROM refresh_tokens WHERE user_id = ?").get(userId) as { n: number }).n;
const canLogIn = async (username: string, password: string) => authService.login(username, password).then(() => true, () => false);

async function http(method: string, url: string, init: { token?: string; cookie?: string; body?: unknown } = {}) {
  const app = express();
  app.use(express.json());
  app.use(rateLimit(TEST_API_RATE_LIMIT));
  app.use(authenticate);
  app.use("/api/auth", createAuthRoutes());
  app.use(errorHandler);
  const server = app.listen(0);
  try {
    const headers: Record<string, string> = { "Content-Type": "application/json" };
    if (init.token) headers.Authorization = `Bearer ${init.token}`;
    if (init.cookie) headers.Cookie = `refreshToken=${init.cookie}`;
    const res = await fetch(`http://127.0.0.1:${(server.address() as { port: number }).port}${url}`, {
      method, headers, body: init.body === undefined ? undefined : JSON.stringify(init.body),
    });
    return { status: res.status, body: await res.json().catch(() => ({})) as Record<string, unknown> };
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
}

beforeEach(() => {
  delete process.env.JWT_SECRET;
  inst = createInstallation("per_device");
  boot();
  addUser("u-boss", "boss", "admin");
  addUser("u-alice", "alice", "admin");
  addUser("u-bob", "bob", "user");
});
afterEach(() => {
  stop();
  delete process.env.JWT_SECRET;
  _resetSecretCache();
  removeInstallation(inst);
});

it("a stale dashboard cannot refresh or extend a different user's cookie", async () => {
  const { refreshToken: cookie } = await authService.login("bob", PASSWORDS.bob);
  const activity = () => current.db.prepare("SELECT last_activity_at FROM refresh_tokens WHERE user_id = 'u-bob'").pluck().get();
  const previous = Date.now() - 60_000;
  current.db.prepare("UPDATE refresh_tokens SET last_activity_at = ? WHERE user_id = 'u-bob'").run(previous);
  const refresh = (expectedUserId?: string) => http("POST", "/api/auth/refresh", {
    cookie, body: { active: true, expectedUserId },
  });

  const rejected = await refresh("u-alice");
  expect(rejected.status).toBe(409);
  expect(rejected.body.details).toEqual({ reason: "refresh-account-changed" });
  expect(rejected.body).not.toHaveProperty("accessToken");
  expect(activity()).toBe(previous);
  expect((await refresh("u-bob")).status).toBe(200);
  expect(activity()).toBeGreaterThan(previous);
  expect((await refresh()).status).toBe(200);

  authService.logout(cookie);
  expect((await refresh("u-alice")).status).toBe(401);
});

describe("a restored database cannot bring back dashboard authority", () => {
  it("a deleted admin cannot sign in with the restored account", async () => {
    expect(await canLogIn("alice", PASSWORDS.alice)).toBe(true);
    const backup = copyDatabase("before-delete");
    userService.deleteUser("u-alice", ACTOR);
    expect(service.startupOutcome().restoreDetected).toBe(false);

    const restored = restoreDatabase(backup);
    expect(restored.status()).toMatchObject({ suspended: true, reason: "restore-detected", reapplied: 1 });
    expect(restored.startupOutcome()).toMatchObject({ restoreDetected: true, dashboardInvalidated: { jwtSecretRotated: true } });
    expect(userRow("u-alice")).toBeUndefined();
    expect(await canLogIn("alice", PASSWORDS.alice)).toBe(false);
    expect(await canLogIn("boss", PASSWORDS.boss)).toBe(true);
  });

  it("a demoted admin cannot regain admin access through an access token issued before", async () => {
    const { accessToken } = await authService.login("alice", PASSWORDS.alice);
    expect((await http("GET", "/api/auth/users", { token: accessToken })).status).toBe(200);
    const backup = copyDatabase("before-demote");
    await userService.updateUser("u-alice", { role: "user" }, ACTOR);
    // At once, without waiting for the token to expire.
    expect((await http("GET", "/api/auth/users", { token: accessToken })).status).toBe(403);
    expect((await http("GET", "/api/auth/me", { token: accessToken })).body).toMatchObject({ role: "user" });

    restoreDatabase(backup);
    expect(userRow("u-alice")?.role).toBe("user");
    expect((await http("GET", "/api/auth/me", { token: accessToken })).status).toBe(401);
    const fresh = await authService.login("alice", PASSWORDS.alice);
    expect(fresh.user.role).toBe("user");
    expect((await http("GET", "/api/auth/users", { token: fresh.accessToken })).status).toBe(403);
  });

  it.each(["self-service", "admin reset"] as const)("a changed password (%s) cannot revert to its earlier value", async (how) => {
    const backup = copyDatabase("before-password");
    const next = "bob-password-2";
    if (how === "self-service") await userService.changePassword("u-bob", PASSWORDS.bob, next);
    else await userService.updateUser("u-bob", { password: next }, ACTOR);
    const entry = fs.readFileSync(path.join(inst.secretsDir, "access-journal", "segment-000001.jsonl"), "utf8");
    // The journal holds the new verifier sealed, never the password or a bare hash.
    expect(entry).toContain("\"op\":\"user.password\"");
    expect(entry).not.toContain(next);
    expect(entry).not.toMatch(/\$2[aby]\$/);

    restoreDatabase(backup);
    expect(await canLogIn("bob", PASSWORDS.bob)).toBe(false);
    expect(await canLogIn("bob", next)).toBe(true);
  });

  it("a revoked refresh cookie cannot create another session, and no restored session survives", async () => {
    const alice = await authService.login("alice", PASSWORDS.alice);
    const bob = await authService.login("bob", PASSWORDS.bob);
    expect((await http("POST", "/api/auth/refresh", { cookie: alice.refreshToken })).status).toBe(200);
    const backup = copyDatabase("before-logout");
    expect((await http("POST", "/api/auth/logout", { cookie: alice.refreshToken, token: alice.accessToken })).status).toBe(200);
    expect((await http("POST", "/api/auth/refresh", { cookie: alice.refreshToken })).status).toBe(401);

    restoreDatabase(backup);
    expect((await http("POST", "/api/auth/refresh", { cookie: alice.refreshToken })).status).toBe(401);
    // Every session the restored database held is ended: its history cannot be trusted.
    expect((await http("POST", "/api/auth/refresh", { cookie: bob.refreshToken })).status).toBe(401);
    expect(sessions("u-alice") + sessions("u-bob")).toBe(0);
  });

  it("an access token signed with the earlier database-managed secret is refused", async () => {
    const before = readSecretSetting(current.db, "jwt_secret");
    const token = generateAccessToken({ userId: "u-boss", username: "boss", role: "admin", groupId: null });
    expect((await http("GET", "/api/auth/users", { token })).status).toBe(200);
    const backup = copyDatabase("before");
    userService.deleteUser("u-bob", ACTOR);

    restoreDatabase(backup);
    const after = readSecretSetting(current.db, "jwt_secret");
    expect(after).not.toBe(before);
    expect((await http("GET", "/api/auth/users", { token })).status).toBe(401);
    const fresh = await authService.login("boss", PASSWORDS.boss);
    expect((await http("GET", "/api/auth/users", { token: fresh.accessToken })).status).toBe(200);
  });

  it("with JWT_SECRET supplied externally, the secret is not changed, and earlier tokens are still refused", async () => {
    process.env.JWT_SECRET = "an-externally-supplied-jwt-secret-for-tests";
    _resetSecretCache();
    const token = generateAccessToken({ userId: "u-alice", username: "alice", role: "admin", groupId: null });
    const backup = copyDatabase("before");
    await userService.updateUser("u-alice", { role: "user" }, ACTOR);
    // Tokens issued in the same second as the restore count as before it.
    await new Promise((resolve) => setTimeout(resolve, 1100));

    const restored = restoreDatabase(backup);
    expect(restored.startupOutcome().dashboardInvalidated).toMatchObject({ jwtSecretRotated: false });
    expect((await http("GET", "/api/auth/me", { token })).status).toBe(401);
    await new Promise((resolve) => setTimeout(resolve, 1100));
    const fresh = await authService.login("alice", PASSWORDS.alice);
    expect((await http("GET", "/api/auth/me", { token: fresh.accessToken })).body).toMatchObject({ role: "user" });
  });

  it("repeated starts after a restore change nothing more, and new sessions survive them", async () => {
    const backup = copyDatabase("before");
    await userService.changePassword("u-bob", PASSWORDS.bob, "bob-password-2");
    userService.deleteUser("u-alice", ACTOR);
    restoreDatabase(backup);
    const secret = readSecretSetting(current.db, "jwt_secret");
    const session = await authService.login("boss", PASSWORDS.boss);

    for (let i = 0; i < 3; i++) {
      const again = restart();
      expect(again.startupOutcome()).toMatchObject({ restoreDetected: false, dashboardInvalidated: null });
      expect(again.status()).toMatchObject({ suspended: true, reason: "restore-detected" });
    }
    expect(readSecretSetting(current.db, "jwt_secret")).toBe(secret);
    expect((await http("POST", "/api/auth/refresh", { cookie: session.refreshToken })).status).toBe(200);
    expect(userRow("u-alice")).toBeUndefined();
    expect(await canLogIn("bob", "bob-password-2")).toBe(true);
  });

  it("a replay interrupted by a crash is applied once, completely, at the next start", async () => {
    const backup = copyDatabase("before");
    await userService.changePassword("u-bob", PASSWORDS.bob, "bob-password-2");
    userService.deleteUser("u-alice", ACTOR);
    const crash = (point: string) => { if (point === "in-replay") throw new SimulatedCrash("crash during replay"); };
    expect(() => restoreDatabase(backup, crash)).toThrow(SimulatedCrash);
    // Nothing of the replay committed: the restored state is intact for the next start.
    expect(userRow("u-alice")).toBeDefined();

    const service = restart();
    expect(service.status()).toMatchObject({ suspended: true, reason: "restore-detected", reapplied: 2 });
    expect(userRow("u-alice")).toBeUndefined();
    expect(await canLogIn("bob", PASSWORDS.bob)).toBe(false);
    expect(await canLogIn("bob", "bob-password-2")).toBe(true);
  });

  it("a password change interrupted by a crash is completed at the next start", async () => {
    restart((point) => { if (point === "in-transaction") throw new SimulatedCrash("crash"); });
    await expect(userService.changePassword("u-bob", PASSWORDS.bob, "bob-password-2")).rejects.toThrow(SimulatedCrash);
    restart();
    expect(service.status().suspended).toBe(false);
    expect(await canLogIn("bob", PASSWORDS.bob)).toBe(false);
    expect(await canLogIn("bob", "bob-password-2")).toBe(true);
  });

  it("with an unverifiable journal, a restored deleted admin cannot sign in: sign-in stays locked through machine-access recovery until dashboard recovery", async () => {
    const alice = await authService.login("alice", PASSWORDS.alice);
    const backup = copyDatabase("before-delete");
    userService.deleteUser("u-alice", ACTOR);
    // The older database comes back, and the journal that recorded the deletion is damaged.
    fs.appendFileSync(path.join(inst.secretsDir, "access-journal", "segment-000001.jsonl"), "garbage\n");
    const restored = restoreDatabase(backup);
    expect(restored.status()).toMatchObject({ suspended: true, reason: "journal-untrusted" });
    expect(restored.startupOutcome()).toMatchObject({ dashboardLocked: true, dashboardInvalidated: { jwtSecretRotated: true } });
    expect(userRow("u-alice")).toMatchObject({ role: "admin" });

    const locked = (attempt: Promise<unknown>) => expect(attempt).rejects.toMatchObject({ statusCode: 503, details: { reason: "dashboard-locked" } });
    await locked(authService.login("alice", PASSWORDS.alice));
    await locked(authService.login("boss", PASSWORDS.boss));
    expect((await http("POST", "/api/auth/refresh", { cookie: alice.refreshToken })).status).toBe(503);
    expect((await http("POST", "/api/auth/login", { body: { username: "boss", password: PASSWORDS.boss } })).body).toMatchObject({ details: { reason: "dashboard-locked" } });

    // Recovering machine access does not reauthorise the accounts, nor does a restart.
    restored.recover({ discardUntrustedJournal: true, actor: { actor: ACTOR, requestId: "test" } });
    expect(restored.suspended()).toBe(false);
    await locked(authService.login("boss", PASSWORDS.boss));
    restart();
    await locked(authService.login("boss", PASSWORDS.boss));

    // The offline administrative path: one administrator, everything else locked and demoted.
    const report = dashboardLockModule.recoverDashboard(current.db, "boss", bcrypt.hashSync("boss-password-2", 4));
    expect(report).toMatchObject({ admin: { username: "boss", created: false }, demotedAdmins: expect.arrayContaining(["admin", "alice"]) });
    expect(report.lockedAccounts).toEqual(expect.arrayContaining(["admin", "alice", "bob"]));
    expect(await canLogIn("boss", PASSWORDS.boss)).toBe(false);
    expect(await canLogIn("boss", "boss-password-2")).toBe(true);
    expect(await canLogIn("alice", PASSWORDS.alice)).toBe(false);
    expect(userRow("u-alice")).toMatchObject({ role: "user" });
    expect(() => dashboardLockModule.recoverDashboard(current.db, "boss", bcrypt.hashSync("x-password-3", 4))).toThrow(/not locked/);
    expect(restart().startupOutcome().dashboardLocked).toBe(false);
    expect(await canLogIn("boss", "boss-password-2")).toBe(true);

    // A database from before that recovery is locked again: its accounts are still unverifiable.
    const older = restoreDatabase(backup);
    expect(older.status()).toMatchObject({ suspended: true, reason: "restore-detected" });
    expect(older.startupOutcome().dashboardLocked).toBe(true);
    await locked(authService.login("alice", PASSWORDS.alice));
  });

  it("never leaves the restored database without an administrator", async () => {
    const backup = copyDatabase("before");
    userService.deleteUser("u-alice", ACTOR);
    restoreDatabase(backup);
    // In the restored database the deleted admin is gone; boss remains, so setup stays closed.
    expect(authService.needsSetup()).toBe(false);
  });
});

// ─── MQTT device credentials, against a real broker ──────────────────────────

const describeBroker = dockerAvailable() ? describe : describe.skip;

async function freePort(): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer().listen(0, () => {
      const port = (server.address() as net.AddressInfo).port;
      server.close(() => resolve(port));
    });
  });
}

function tryConnect(port: number, username: string, password: string): Promise<boolean> {
  return new Promise((resolve) => {
    const client = mqtt.connect(`mqtt://127.0.0.1:${port}`, { username, password, reconnectPeriod: 0, connectTimeout: 3000 });
    const done = (ok: boolean) => { client.end(true); resolve(ok); };
    client.once("connect", () => done(true));
    client.once("error", () => done(false));
    client.once("close", () => done(false));
  });
}

describeBroker("a removed MQTT device credential stays removed (real broker)", () => {
  let container = "";
  let port = 0;
  const passwordFile = () => path.join(inst.root, "mosquitto", "password_file");
  const docker = (...args: string[]) => execFileSync("docker", args, { stdio: "pipe", timeout: 60_000 }).toString();
  /** Copy the password file into the broker and make it reload, as the deployment's reloader does. */
  async function syncAndReload(): Promise<void> {
    docker("cp", passwordFile(), `${container}:/mosquitto/config/password_file`);
    docker("kill", "--signal=HUP", container);
    await new Promise((resolve) => setTimeout(resolve, 1500));
  }

  beforeEach(async () => {
    process.env.MQTT_PASSWORD_FILE = passwordFile();
    process.env.MQTT_RELOAD_STRATEGY = "none";
    process.env.MQTT_PBKDF2_ITERATIONS = "1000";
    port = await freePort();
    docker("pull", "eclipse-mosquitto:2");
    container = docker("create", "-p", `${port}:1883`, "eclipse-mosquitto:2").trim();
  }, 180_000);
  afterEach(() => {
    if (container) execFileSync("docker", ["rm", "-f", container], { stdio: "pipe" });
    delete process.env.MQTT_PASSWORD_FILE;
    delete process.env.MQTT_RELOAD_STRATEGY;
    delete process.env.MQTT_PBKDF2_ITERATIONS;
  });

  it("revoked, then the older database and even the older password file restored: after restart the broker refuses it", async () => {
    current.db.prepare("INSERT INTO system_settings (key, value) VALUES ('mqtt_security_level', 'per_device') ON CONFLICT(key) DO UPDATE SET value = excluded.value").run();
    const backend = await mqttCredentials.ensureBackendCredential();
    const gate = await mqttCredentials.createCredential("valve-north");
    const boiler = await mqttCredentials.createCredential("valve-south");
    const config = path.join(inst.root, "mosquitto.conf");
    fs.writeFileSync(config, "listener 1883\nallow_anonymous false\npassword_file /mosquitto/config/password_file\n");
    docker("cp", config, `${container}:/mosquitto/config/mosquitto.conf`);
    docker("cp", passwordFile(), `${container}:/mosquitto/config/password_file`);
    docker("start", container);
    for (let i = 0; i < 40 && !(await tryConnect(port, backend.username, backend.password)); i++) await new Promise((resolve) => setTimeout(resolve, 250));
    expect(await tryConnect(port, gate.username, gate.password)).toBe(true);

    const backup = copyDatabase("before-revoke");
    const oldPasswordFile = fs.readFileSync(passwordFile(), "utf8");
    mqttCredentials.deleteCredential(gate.id);
    await syncAndReload();
    expect(await tryConnect(port, gate.username, gate.password)).toBe(false);

    // The worst case: the old password file comes back with the database.
    fs.writeFileSync(passwordFile(), oldPasswordFile);
    await syncAndReload();
    expect(await tryConnect(port, gate.username, gate.password)).toBe(true);
    const restored = restoreDatabase(backup);
    expect(restored.startupOutcome().revokedMqttUsernames).toEqual([gate.username]);
    // The backend's startup rebuilds the password file from the replayed database.
    const provisioning = new MqttProvisioningService(
      { setCredentials: vi.fn(), isConnected: () => true } as never,
      { writeAuthenticatedConfig: vi.fn(), writeOpenConfig: vi.fn() } as never,
      { reload: async () => true } as never,
    );
    await provisioning.initialize();
    expect(fs.readFileSync(passwordFile(), "utf8")).not.toContain(`${gate.username}:`);
    await syncAndReload();

    expect(await tryConnect(port, gate.username, gate.password)).toBe(false);
    expect(await tryConnect(port, boiler.username, boiler.password)).toBe(true);
  }, 120_000);
});
