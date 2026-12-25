#!/usr/bin/env node
// scripts/h5/adverse-drill.mjs — H5 adverse-condition drill on a disposable installation.
//
// Runs the real backend image in its own containers, volumes and network (every name
// starts with aeolus-h5-), and checks the H0–H4 protections against the documented
// operator procedures: hard kills, database restores, a damaged or missing journal, a
// lost or foreign keyring, proxy-header spoofing on an HTTPS-only server, and handler
// resource limits. It finishes with a credential scan of everything it collected.
//
// It never touches another stack. Each run names its containers, volumes and network
// aeolus-h5-<run id>-… (scripts/h5/run-resources.mjs), refuses a name that already
// exists instead of clearing it, and at the end removes only what it created. With
// --keep it removes nothing and prints what it kept.
//
//   docker build -t aeolus-h5-app:local .        (or let the drill build it)
//   node scripts/h5/adverse-drill.mjs [--keep] [--no-build] [--run-id <id>] [--recovery-only]
//
// --recovery-only runs setup, the online snapshot and recovery, then the same
// artifact checks and cleanup. The other adverse-condition tests run by default.
//
// Exit code 0 only when every check passed. A Markdown report and the collected logs,
// responses and journal copies are written to test-results/h5-drill/<run id>/.
import { execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { scanPaths } from "../e2e/credential-scan.mjs";
import { createRunResources } from "./run-resources.mjs";

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
// H5_DRILL_IMAGE and H5_DRILL_PLATFORM let H6 run the same drill on an ARM64 image (scripts/h6).
const IMAGE = process.env.H5_DRILL_IMAGE || "aeolus-h5-app:local";
const PLATFORM = process.env.H5_DRILL_PLATFORM || "";
/** The image, preceded by --platform when one is set: always the last options of a docker run. */
const IMG = [...(PLATFORM ? ["--platform", PLATFORM] : []), IMAGE];
const runIdArg = process.argv.indexOf("--run-id");
const run = createRunResources({ docker: (argv) => docker(argv), ...(runIdArg > 0 ? { runId: process.argv[runIdArg + 1] } : {}) });
const OUT = path.join(ROOT, "test-results", "h5-drill", run.runId);
const NET = run.name("net");
const BROKER = run.name("mosquitto");
const BACKEND = run.name("backend");
const OTHER = run.name("other");
const VOL = Object.fromEntries(["data", "secrets", "backup-data", "restored-data", "backup-secrets", "other-data", "other-secrets"].map((suffix) => [suffix.replace(/-(\w)/g, (_m, c) => c.toUpperCase()), run.name(suffix)]));
/** The backend's published port, chosen by Docker for each container so no fixed port can collide. */
let BASE = "";
const KEY_PATTERN = /aeo_[0-9a-f]{16}_[A-Za-z0-9_-]{43}/g;
const args = new Set(process.argv.slice(2));
const recoveryOnly = args.has("--recovery-only");
let dataVolume = VOL.data;

// ─── Bookkeeping ─────────────────────────────────────────────────────────────

const results = [];
let section = "setup";
const secrets = new Set();
/** Every response body the drill saw, except the ones that hand out a key or a token by design. */
const responses = [];

function check(name, ok, detail = "") {
  results.push({ section, name, ok: Boolean(ok), detail: String(detail) });
  console.log(`${ok ? "PASS" : "FAIL"}  [${section}] ${name}${detail ? ` (${detail})` : ""}`);
}
function begin(name) {
  section = name;
  console.log(`\n== ${name}`);
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const secret = (value) => { secrets.add(value); return value; };

// ─── Docker ──────────────────────────────────────────────────────────────────

function docker(argv, options = {}) {
  for (const value of argv) {
    if (/^aeolus-(?!h[56]-)/.test(value)) throw new Error(`refusing to touch ${value}`); // h6: the ARM64 image
  }
  return execFileSync("docker", argv, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: options.timeout ?? 120_000, input: options.input });
}
function tryDocker(argv) {
  try { return docker(argv); } catch { return null; }
}
/** Run a shell command as root in a throwaway container with the named volumes mounted. */
function volumeShell(mounts, script, env = {}) {
  const argv = ["run", "--rm", "--network", "none", "--entrypoint", "sh"]; // the image follows, via IMG
  for (const [volume, target] of mounts) argv.push("-v", `${volume}:${target}`);
  for (const [name, value] of Object.entries(env)) argv.push("-e", `${name}=${value}`);
  return docker([...argv, ...IMG, "-c", script]);
}
/** The snapshot, retained database and restored database each have their own volume. */
function prepareDatabase(action, from, to) {
  const helper = path.join(ROOT, "scripts/h5/restore-fixture.mjs");
  docker(["run", "--rm", "--network", "none", "--entrypoint", "node", "-w", "/drill",
    "-v", `${helper}:/drill/fixture.mjs:ro`, "-v", `${from}:/drill/from:ro`, "-v", `${to}:/drill/to`,
    ...IMG, "fixture.mjs", action]);
}
/** The offline CLI, run the way the operations guide runs it: as the app user, backend stopped. */
function cli(cliArgs, env = {}) {
  const argv = ["run", "--rm", "--network", "none", "-v", `${dataVolume}:/app/data`, "-v", `${VOL.secrets}:/app/secrets`, "-e", "DB_PATH=/app/data/aeolus.db", "-e", "LOG_LEVEL=warn"];
  for (const [name, value] of Object.entries(env)) argv.push("-e", `${name}=${value}`);
  try {
    const out = docker([...argv, ...IMG, ...cliArgs], { timeout: 180_000 });
    fs.appendFileSync(path.join(OUT, "cli.txt"), `$ ${cliArgs.join(" ")}\n${out}\n`);
    return { ok: true, out };
  } catch (error) {
    const out = `${error.stdout ?? ""}${error.stderr ?? ""}`;
    fs.appendFileSync(path.join(OUT, "cli.txt"), `$ ${cliArgs.join(" ")} (failed)\n${out}\n`);
    return { ok: false, out };
  }
}

const BASE_ENV = {
  NODE_ENV: "production",
  PORT: "3001",
  MQTT_BROKER_URL: `mqtt://${BROKER}:1883`,
  MQTT_TOPICS: "#",
  DB_PATH: "/app/data/aeolus.db",
  LOG_LEVEL: "info",
  AEOLUS_E2E: "true",
  EXPOSED_API_REQUESTS_PER_MINUTE: "600",
  EXPOSED_API_CONCURRENT_PER_CLIENT: "8",
};

/** A container's stdout and stderr together (the backend logs to both). */
function dockerLogsBoth(container) {
  const result = spawnSync("docker", ["logs", container], { encoding: "utf8", timeout: 60_000 });
  return `${result.stdout ?? ""}${result.stderr ?? ""}`;
}

function saveLogs(container) {
  fs.appendFileSync(path.join(OUT, "backend-logs.txt"), `\n===== ${container} @ ${new Date().toISOString()} =====\n${dockerLogsBoth(container)}`);
}

/** Replace the backend container (same volumes) and wait until it serves, or until it exits. */
async function startBackend(env = {}, { expectExit = false } = {}) {
  stopBackend();
  const argv = ["--network", NET, "-p", "127.0.0.1::3001", "-v", `${dataVolume}:/app/data`, "-v", `${VOL.secrets}:/app/secrets`];
  for (const [name, value] of Object.entries({ ...BASE_ENV, ...env })) argv.push("-e", `${name}=${value}`);
  run.runContainer(BACKEND, [...argv, ...IMG]);
  BASE = "";
  const deadline = Date.now() + 90_000;
  while (Date.now() < deadline) {
    const state = tryDocker(["inspect", "-f", "{{.State.Running}} {{.State.ExitCode}}", BACKEND])?.trim() ?? "";
    if (state.startsWith("false")) return { exited: true, exitCode: Number(state.split(" ")[1]) };
    if (!BASE) {
      const published = tryDocker(["port", BACKEND, "3001/tcp"])?.trim().split("\n")[0];
      if (published) BASE = `http://${published}`;
    }
    if (!expectExit && BASE) {
      try {
        const health = await fetch(`${BASE}/api/health`);
        if (health.ok && (await health.json()).e2e === true) return { exited: false };
      } catch { /* starting */ }
    }
    await sleep(500);
  }
  if (expectExit) return { exited: false };
  throw new Error("the backend did not become healthy");
}
function stopBackend({ kill = false } = {}) {
  if (!run.owned().some((resource) => resource.name === BACKEND)) return;
  if (kill) docker(["kill", "-s", "KILL", BACKEND]);
  else tryDocker(["stop", "-t", "20", BACKEND]);
  saveLogs(BACKEND);
  run.removeContainer(BACKEND);
}

// ─── HTTP ────────────────────────────────────────────────────────────────────

async function http(method, url, { token, body, headers = {}, record = true } = {}) {
  const res = await fetch(url.startsWith("http") ? url : `${BASE}${url}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* not JSON */ }
  if (record) responses.push({ method, url, status: res.status, text });
  return { status: res.status, json, text, headers: res.headers };
}

/** Sign in, waiting out the per-IP login limiter (5 a minute) rather than tripping over it. */
async function login(username, password) {
  for (let attempt = 0; attempt < 4; attempt += 1) {
    const res = await fetch(`${BASE}/api/auth/login`, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ username, password }) });
    const text = await res.text();
    if (res.status === 429) { await sleep((Number(res.headers.get("retry-after")) || 60) * 1000 + 500); continue; }
    if (res.status !== 200) responses.push({ method: "POST", url: "/api/auth/login", status: res.status, text });
    const json = (() => { try { return JSON.parse(text); } catch { return null; } })();
    const cookie = (res.headers.get("set-cookie") ?? "").split(";")[0];
    if (json?.accessToken) secret(json.accessToken);
    if (cookie.includes("=")) secret(cookie.split("=")[1]);
    return { status: res.status, token: json?.accessToken ?? null, cookie, json };
  }
  throw new Error("login stayed rate limited");
}

const exposed = (slug, route, key, headers = {}) => http("GET", `/api/exposed/v1/${slug}/${route}`, { headers: { ...(key ? { Authorization: `Bearer ${key}` } : {}), ...headers } });
const accessStatus = async (token) => (await http("GET", "/api/project-apis/access", { token })).json;

async function issueKey(token, clientId) {
  const res = await http("POST", `/api/project-apis/clients/${clientId}/keys`, { token, body: { expiresAt: null }, record: false });
  if (res.status !== 201) throw new Error(`issuing a key failed: ${res.status} ${res.text.slice(0, 200)}`);
  secret(res.json.key);
  return { key: res.json.key, id: res.json.credential.id };
}
const revokeKey = (token, clientId, id) => http("POST", `/api/project-apis/clients/${clientId}/keys/${id}/revoke`, { token });

// ─── The project the drill publishes ─────────────────────────────────────────

const OBJECT_S = { type: "object", properties: { s: { type: "string" } }, required: ["s"], additionalProperties: false };
const ROUTES = {
  version: 1,
  routes: [
    { id: "level", method: "GET", path: "/level", handler: "level", description: "Stored level", response: { type: "object", properties: { level: { type: "number" } }, required: ["level"], additionalProperties: false } },
    { id: "spin", method: "GET", path: "/spin", handler: "spin", description: "Never finishes", response: OBJECT_S },
    { id: "hog", method: "GET", path: "/hog", handler: "hog", description: "Exhausts memory", response: OBJECT_S },
    { id: "big", method: "GET", path: "/big", handler: "big", description: "Oversized response", response: OBJECT_S },
  ],
};
const PROJECT = {
  logicEntry: "logic/index.ts",
  uiEntry: null,
  files: [
    { path: "logic/index.ts", content: "export default async function run() {}" },
    { path: "api/routes.json", content: JSON.stringify(ROUTES, null, 2) },
    {
      path: "api/handlers.ts",
      content: [
        "export function level() { return { level: Number(state.get(\"level\") ?? 7) }; }",
        "export function spin() { while (true) { /* never returns */ } }",
        "export function hog() { const all = []; while (true) all.push(new Array(1_000_000).fill(1)); }",
        "export function big() { return { s: \"x\".repeat(4_000_000) }; }",
      ].join("\n"),
    },
  ],
};

// ─── Drill ───────────────────────────────────────────────────────────────────

function preflight() {
  docker(["version", "--format", "{{.Server.Version}}"]);
  fs.mkdirSync(OUT, { recursive: true });
  console.log(`Run ${run.runId}: resources are named ${run.name("…")}`);
  if (!args.has("--no-build")) {
    console.log("Building the backend image…");
    execFileSync("docker", ["build", "-q", ...(PLATFORM ? ["--platform", PLATFORM] : []), "-t", IMAGE, "."], { cwd: ROOT, stdio: ["ignore", "ignore", "inherit"], timeout: 1_200_000 });
  }
  run.createNetwork(NET);
  for (const volume of Object.values(VOL)) run.createVolume(volume);
  run.runContainer(BROKER, ["--network", NET, "-v", `${path.join(ROOT, "demo/config/mosquitto.conf")}:/mosquitto/config/mosquitto.conf:ro`, "eclipse-mosquitto:2"]);
}

async function exerciseCrashes({ ADMIN, USER, admin, keys, burst, client, slug }) {
  // ── 1. Process failures ────────────────────────────────────────────────────
  begin("1. hard kill after a revocation");
  const revoked = await revokeKey(admin, client.id, keys.killed.id);
  check("revocation answered", revoked.status === 200, revoked.status);
  stopBackend({ kill: true });
  await startBackend();
  admin = (await login(ADMIN.username, ADMIN.password)).token;
  check("after SIGKILL and restart the revoked key is still refused", (await exposed(slug, "level", keys.killed.key)).status === 401);
  check("a crash is not mistaken for a restore: access not suspended", (await accessStatus(admin))?.suspended === false);

  begin("1. hard kill during concurrent revocations");
  const inFlight = burst.map((name) => revokeKey(admin, client.id, keys[name].id).then((r) => r.status).catch(() => "no response"));
  // Killed while the revocations are still arriving, so some are cut off part-way.
  await sleep(4);
  docker(["kill", "-s", "KILL", BACKEND]);
  const answers = await Promise.all(inFlight);
  stopBackend();
  await startBackend();
  admin = (await login(ADMIN.username, ADMIN.password)).token;
  const after = [];
  for (const [index, name] of burst.entries()) {
    const status = (await exposed(slug, "level", keys[name].key)).status;
    after.push(`${name}: revoke ${answers[index]} → ${status}`);
    if (answers[index] === 200) check(`${name}: an acknowledged revocation survives the kill`, status === 401, status);
    else check(`${name}: an unacknowledged revocation is either complete or not applied`, status === 401 || status === 200, status);
  }
  const listed = (await http("GET", `/api/project-apis/clients/${client.id}`, { token: admin })).json;
  const credentials = listed?.credentials ?? [];
  for (const name of burst) {
    const row = credentials.find((c) => c.id === keys[name].id);
    const status = (await exposed(slug, "level", keys[name].key)).status;
    if (row) check(`${name}: the key list agrees with what the API enforces`, Boolean(row.revokedAt) === (status === 401), `revokedAt ${row.revokedAt ?? "null"} / ${status}`);
  }
  check("access not suspended after the crash", (await accessStatus(admin))?.suspended === false, after.join("; "));

  begin("1. sign-out and account changes survive a hard kill");
  const userSession = await login(USER.username, USER.password);
  const logout = await http("POST", "/api/auth/logout", { token: userSession.token, headers: { Cookie: userSession.cookie } });
  check("sign-out answered", logout.status === 200, logout.status);
  stopBackend({ kill: true });
  await startBackend();
  const refreshAfterKill = await http("POST", "/api/auth/refresh", { headers: { Cookie: userSession.cookie }, record: false });
  check("a signed-out refresh cookie stays refused after SIGKILL", refreshAfterKill.status === 401, refreshAfterKill.status);
}

async function main() {
  preflight();
  const ADMIN = { username: "h5-admin", password: secret(`h5-${randomBytes(12).toString("hex")}`) };
  const OTHER_ADMIN = { username: "h5-other-admin", password: secret(`h5-${randomBytes(12).toString("hex")}`) };
  const USER = { username: "h5-user", password: secret(`h5-${randomBytes(12).toString("hex")}`) };
  const USER_NEW_PASSWORD = secret(`h5-${randomBytes(12).toString("hex")}`);
  const METRICS_TOKEN = secret(randomBytes(24).toString("hex"));

  // ── Setup ──────────────────────────────────────────────────────────────────
  begin("setup");
  await startBackend();
  const setup = await http("POST", "/api/auth/setup", { body: ADMIN, record: false });
  check("first-run setup creates the administrator", setup.status === 201 || setup.status === 200, setup.status);
  let admin = setup.json.accessToken;
  secret(admin);
  async function createUser(account, role) {
    const created = await http("POST", "/api/auth/users", { token: admin, body: { ...account, groupId: null, role } });
    check(`creates ${account.username}`, created.status === 201, created.status);
    account.id = created.json.id;
  }
  await createUser(USER, "user");
  const slug = `h5-${Date.now().toString(36)}`;
  const automation = await http("POST", "/api/automations", { token: admin, body: { name: "H5 drill API", ruleType: "script", triggerType: "mqtt", triggerTopic: "h5/drill", project: PROJECT } });
  const automationId = automation.json?.id;
  await http("PUT", `/api/project-apis/${automationId}/slug`, { token: admin, body: { slug } });
  const declared = (await http("GET", `/api/project-apis/${automationId}`, { token: admin })).json?.declared;
  const published = await http("POST", `/api/project-apis/${automationId}/publish`, { token: admin, body: { contentHash: declared?.contentHash } });
  check("publishes the drill API", published.status === 201, `${published.status} ${published.status === 201 ? "" : published.text.slice(0, 200)}`);
  const client = (await http("POST", "/api/project-apis/clients", { token: admin, body: { name: "H5 drill client" } })).json;
  const grantAll = async (token) => {
    for (const route of ROUTES.routes) await http("POST", `/api/project-apis/${automationId}/grants`, { token, body: { clientId: client.id, routeId: route.id } });
  };
  await grantAll(admin);
  const keys = {};
  const burst = Array.from({ length: 6 }, (_, i) => `burst${i + 1}`); // a client holds at most 10 active keys
  const crashKeys = recoveryOnly ? [] : ["killed", ...burst];
  for (const name of [...crashKeys, "restoredRevoked", "restoredKept", "survivor"]) keys[name] = await issueKey(admin, client.id);
  check("a granted key reads the route", (await exposed(slug, "level", keys.survivor.key)).status === 200);
  check("an unknown key is refused", (await exposed(slug, "level", `aeo_${"0".repeat(16)}_${"A".repeat(43)}`)).status === 401);
  const metricsClosed = await http("GET", "/metrics");
  check("/metrics is closed without METRICS_TOKEN (F9)", metricsClosed.status === 503 && !metricsClosed.text.includes("aeolus_"), metricsClosed.status);

  if (!recoveryOnly) {
    await exerciseCrashes({ ADMIN, USER, admin, keys, burst, client, slug });
    admin = (await login(ADMIN.username, ADMIN.password)).token;
  }

  // ── 2. Restores ────────────────────────────────────────────────────────────
  begin("2. restore an older database");
  await createUser(OTHER_ADMIN, "admin");
  prepareDatabase("snapshot", VOL.data, VOL.backupData);
  check("online SQLite snapshot passes integrity checks and includes the new administrator", true);
  const staleAdminToken = admin;
  const otherAdminToken = (await login(OTHER_ADMIN.username, OTHER_ADMIN.password)).token;
  check("the second administrator can sign in before deletion", Boolean(otherAdminToken));
  check("revokes a key after the backup", (await revokeKey(admin, client.id, keys.restoredRevoked.id)).status === 200);
  check("deletes an administrator after the backup", (await http("DELETE", `/api/auth/users/${OTHER_ADMIN.id}`, { token: admin })).status === 200);
  check("resets a user's password after the backup", (await http("PUT", `/api/auth/users/${USER.id}`, { token: admin, body: { password: USER_NEW_PASSWORD } })).status === 200);
  stopBackend();
  // Switch only the data mount. Keep the stopped database and its sidecars
  // intact, and retain the current keyring and journal for revocation replay.
  prepareDatabase("restore", VOL.backupData, VOL.restoredData);
  dataVolume = VOL.restoredData;
  const verified = cli(["node", "dist/cli/aeolus-secrets.js", "verify", "--db", "/app/data/aeolus.db"]);
  if (!verified.ok) throw new Error("Restored database failed keyring verification");
  check("clean restore passes SQLite integrity and keyring verification before restart", true);
  await startBackend();
  check("the revoked key is not resurrected", (await exposed(slug, "level", keys.restoredRevoked.key)).status === 401);
  check("a key never revoked is suspended, not served (503)", (await exposed(slug, "level", keys.restoredKept.key)).status === 503);
  check("a bad key is still 401 while suspended", (await exposed(slug, "level", `aeo_${"1".repeat(16)}_${"B".repeat(43)}`)).status === 401);
  check("the deleted administrator cannot sign in", (await login(OTHER_ADMIN.username, OTHER_ADMIN.password)).status === 401);
  check("the reset password does not revert", (await login(USER.username, USER.password)).status === 401);
  check("the new password works", (await login(USER.username, USER_NEW_PASSWORD)).status === 200);
  check("an access token issued before the restore is refused", (await http("GET", "/api/auth/me", { token: staleAdminToken })).status === 401);
  check("the deleted administrator's earlier token is refused", (await http("GET", "/api/auth/me", { token: otherAdminToken })).status === 401);
  admin = (await login(ADMIN.username, ADMIN.password)).token;
  const restoredStatus = await accessStatus(admin);
  check("machine access is suspended as restore-detected", restoredStatus?.suspended === true && restoredStatus?.reason === "restore-detected", restoredStatus?.reason);
  const recovered = await http("POST", "/api/project-apis/access/recovery", { token: admin, body: { confirm: "revoke-all-machine-access" } });
  check("recovery from the dashboard succeeds", recovered.status === 200, recovered.status);
  check("after recovery every earlier key is revoked", (await exposed(slug, "level", keys.restoredKept.key)).status === 401 && (await exposed(slug, "level", keys.survivor.key)).status === 401);
  let fresh = await issueKey(admin, client.id);
  await grantAll(admin);
  check("a newly issued key works after recovery", (await exposed(slug, "level", fresh.key)).status === 200);
  stopBackend();
  await startBackend();
  admin = (await login(ADMIN.username, ADMIN.password)).token;
  check("a restart after recovery stays normal", (await accessStatus(admin))?.suspended === false && (await exposed(slug, "level", fresh.key)).status === 200);

  if (recoveryOnly) return;

  begin("2. damaged journal");
  stopBackend();
  const damaged = volumeShell([[VOL.secrets, "/app/secrets"]], `node -e '
    const fs = require("fs"); const dir = "/app/secrets/access-journal";
    for (const name of fs.readdirSync(dir).sort()) {
      const file = dir + "/" + name; if (!fs.statSync(file).isFile()) continue;
      const lines = fs.readFileSync(file, "utf8").split("\\n");
      if (lines.filter(Boolean).length < 2) continue;
      const at = Math.floor(lines[0].length / 2); const c = lines[0][at];
      lines[0] = lines[0].slice(0, at) + (c === "a" ? "b" : "a") + lines[0].slice(at + 1);
      fs.writeFileSync(file, lines.join("\\n")); console.log("damaged line 1 of " + name); process.exit(0);
    }
    console.log("no segment with two lines"); process.exit(1);'`);
  check("a journal line other than the last was altered", damaged.includes("damaged"), damaged.trim());
  await startBackend();
  const lockedLogin = await login(ADMIN.username, ADMIN.password);
  check("dashboard sign-in is locked (503)", lockedLogin.status === 503, lockedLogin.status);
  check("a valid key is suspended (503), never served", (await exposed(slug, "level", fresh.key)).status === 503);
  stopBackend();
  const status1 = cli(["node", "dist/cli/aeolus-secrets.js", "access-status", "--db", "/app/data/aeolus.db"]);
  check("access-status reports the untrusted journal", /journal-untrusted/.test(status1.out), status1.out.split("\n")[0]);
  const refusedRecovery = cli(["node", "dist/cli/aeolus-secrets.js", "access-recovery", "--db", "/app/data/aeolus.db"]);
  check("recovery without --discard-untrusted-journal is refused", !refusedRecovery.ok);
  check("access-recovery --discard-untrusted-journal succeeds", cli(["node", "dist/cli/aeolus-secrets.js", "access-recovery", "--db", "/app/data/aeolus.db", "--discard-untrusted-journal"]).ok);
  ADMIN.password = secret(`h5-${randomBytes(12).toString("hex")}`);
  const dashboardRecovery = cli(["sh", "-c", "printf %s \"$PW\" > /tmp/pw && node dist/cli/aeolus-secrets.js dashboard-recovery --db /app/data/aeolus.db --admin h5-admin --password-file /tmp/pw"], { PW: ADMIN.password });
  check("dashboard-recovery succeeds", dashboardRecovery.ok, dashboardRecovery.out.split("\n")[0]);
  const archived = volumeShell([[VOL.secrets, "/s"]], "ls /s");
  check("the untrusted journal was archived, not deleted", /access-journal\.untrusted-/.test(archived), archived.replace(/\s+/g, " ").trim());
  await startBackend();
  const afterRecovery = await login(ADMIN.username, ADMIN.password);
  check("the administrator signs in with the recovery password", afterRecovery.status === 200, afterRecovery.status);
  admin = afterRecovery.token;
  check("the key from before is revoked", (await exposed(slug, "level", fresh.key)).status === 401);
  check("machine access is normal", (await accessStatus(admin))?.suspended === false);
  fresh = await issueKey(admin, client.id);
  await grantAll(admin);
  check("a new key works", (await exposed(slug, "level", fresh.key)).status === 200);

  begin("2. missing journal");
  stopBackend();
  volumeShell([[VOL.secrets, "/s"]], "rm -rf /s/access-journal");
  await startBackend();
  check("dashboard sign-in is locked (503)", (await login(ADMIN.username, ADMIN.password)).status === 503);
  check("a valid key is suspended (503)", (await exposed(slug, "level", fresh.key)).status === 503);
  stopBackend();
  const status2 = cli(["node", "dist/cli/aeolus-secrets.js", "access-status", "--db", "/app/data/aeolus.db"]);
  check("access-status reports the missing journal", /journal-missing/.test(status2.out), status2.out.split("\n")[0]);
  check("access recovery succeeds", cli(["node", "dist/cli/aeolus-secrets.js", "access-recovery", "--db", "/app/data/aeolus.db", "--discard-untrusted-journal"]).ok);
  ADMIN.password = secret(`h5-${randomBytes(12).toString("hex")}`);
  check("dashboard recovery succeeds", cli(["sh", "-c", "printf %s \"$PW\" > /tmp/pw && node dist/cli/aeolus-secrets.js dashboard-recovery --db /app/data/aeolus.db --admin h5-admin --password-file /tmp/pw"], { PW: ADMIN.password }).ok);
  await startBackend();
  admin = (await login(ADMIN.username, ADMIN.password)).token;
  check("signed in, access normal, the earlier key revoked", Boolean(admin) && (await accessStatus(admin))?.suspended === false && (await exposed(slug, "level", fresh.key)).status === 401);
  fresh = await issueKey(admin, client.id);
  await grantAll(admin);

  begin("2. lost keyring");
  stopBackend();
  volumeShell([[VOL.secrets, "/s"], [VOL.backupSecrets, "/b"]], "cp -a /s/keyring.json /b/keyring.current.json && rm /s/keyring.json");
  const lost = await startBackend({}, { expectExit: true });
  check("startup refuses to run without the keyring", lost.exited && lost.exitCode !== 0, `exit ${lost.exitCode}`);
  check("no replacement keyring was generated", !volumeShell([[VOL.secrets, "/s"]], "ls /s").includes("keyring.json"));
  check("the failure names the keyring", /keyring/i.test(dockerLogsBoth(BACKEND)));
  stopBackend();
  volumeShell([[VOL.secrets, "/s"], [VOL.backupSecrets, "/b"]], "cp -a /b/keyring.current.json /s/keyring.json");
  await startBackend();
  admin = (await login(ADMIN.username, ADMIN.password)).token;
  check("restoring the keyring file restores normal service", Boolean(admin) && (await accessStatus(admin))?.suspended === false && (await exposed(slug, "level", fresh.key)).status === 200);

  begin("2. keyring from another installation");
  stopBackend();
  run.runContainer(OTHER, ["--network", NET, "-v", `${VOL.otherData}:/app/data`, "-v", `${VOL.otherSecrets}:/app/secrets`, ...Object.entries(BASE_ENV).flatMap(([n, v]) => ["-e", `${n}=${v}`]), ...IMG]);
  for (let i = 0; i < 60 && !volumeShell([[VOL.otherSecrets, "/s"]], "ls /s").includes("keyring.json"); i += 1) await sleep(1000);
  await sleep(2000);
  saveLogs(OTHER);
  run.removeContainer(OTHER);
  volumeShell([[VOL.secrets, "/s"], [VOL.otherSecrets, "/o"]], "cp /o/keyring.json /s/keyring.json && chown aeolus:aeolus /s/keyring.json && chmod 600 /s/keyring.json");
  const foreign = await startBackend({}, { expectExit: true });
  check("startup refuses a keyring this database is not bound to", foreign.exited && foreign.exitCode !== 0, `exit ${foreign.exitCode}`);
  stopBackend();
  volumeShell([[VOL.secrets, "/s"], [VOL.backupSecrets, "/b"]], "cp -a /b/keyring.current.json /s/keyring.json");
  await startBackend();
  admin = (await login(ADMIN.username, ADMIN.password)).token;
  check("with its own keyring back, the installation is normal", Boolean(admin) && (await exposed(slug, "level", fresh.key)).status === 200);

  // ── 5. Resource limits ─────────────────────────────────────────────────────
  begin("5. handler limits in the built image");
  const memBefore = tryDocker(["stats", "--no-stream", "--format", "{{.MemUsage}}", BACKEND])?.trim();
  const spinStart = Date.now();
  const spin = await exposed(slug, "spin", fresh.key);
  const spinMs = Date.now() - spinStart;
  check("a handler that never returns is ended with 504", spin.status === 504 && spinMs < 9000, `${spin.status} after ${spinMs} ms`);
  for (let i = 0; i < 3; i += 1) {
    const hog = await exposed(slug, "hog", fresh.key);
    check(`a handler that exhausts its memory fails (${i + 1})`, hog.status === 500 || hog.status === 504, hog.status);
  }
  const big = await exposed(slug, "big", fresh.key);
  check("an oversized response is refused", big.status === 500 && big.text.length < 200, `${big.status}, ${big.text.length} bytes`);
  check("the server still answers normally", (await exposed(slug, "level", fresh.key)).status === 200);
  const memAfter = tryDocker(["stats", "--no-stream", "--format", "{{.MemUsage}}", BACKEND])?.trim();
  check("container memory recorded", true, `${memBefore} → ${memAfter}`);
  const health = await http("GET", "/api/health");
  check("health stays OK", health.status === 200);

  begin("5. request limits");
  await startBackend({ EXPOSED_API_REQUESTS_PER_MINUTE: "5", EXPOSED_API_CONCURRENT_PER_CLIENT: "2" });
  const statuses = [];
  for (let i = 0; i < 6; i += 1) statuses.push((await exposed(slug, "level", fresh.key)).status);
  const limited = await exposed(slug, "level", fresh.key);
  check("the per-minute limit answers 429 with Retry-After", limited.status === 429 && Number(limited.headers.get("retry-after")) > 0, `${statuses.join(",")},${limited.status}`);
  await startBackend({ EXPOSED_API_CONCURRENT_PER_CLIENT: "2" });
  const concurrent = await Promise.all([0, 1, 2].map((i) => sleep(i * 100).then(() => exposed(slug, "spin", fresh.key))));
  const codes = concurrent.map((r) => r.status).sort();
  check("past the per-client concurrency cap the third request gets 429", codes.join(",") === "429,504,504", codes.join(","));
  check("slots are released afterwards", (await exposed(slug, "level", fresh.key)).status === 200);

  // ── 3. Network: HTTPS-only behind a proxy, spoofed headers ─────────────────
  begin("3. HTTPS-only server, proxy trusted on loopback only");
  await startBackend({ EXPOSED_API_REQUIRE_HTTPS: "true", TRUST_PROXY_HOPS: "1", TRUSTED_PROXY_ADDRESSES: "loopback", METRICS_TOKEN });
  check("plain HTTP from the network is refused (403)", (await exposed(slug, "level", fresh.key)).status === 403);
  check("a forged X-Forwarded-Proto from an untrusted peer is ignored (403)", (await exposed(slug, "level", fresh.key, { "X-Forwarded-Proto": "https" })).status === 403);
  const viaLoopback = docker(["exec", "-e", `K=${fresh.key}`, BACKEND, "node", "-e", `fetch("http://127.0.0.1:3001/api/exposed/v1/${slug}/level", { headers: { Authorization: "Bearer " + process.env.K, "X-Forwarded-Proto": "https" } }).then((r) => console.log(r.status))`]).trim();
  check("the same request from the trusted proxy address is served", viaLoopback === "200", viaLoopback);
  admin = (await login(ADMIN.username, ADMIN.password)).token;
  const tryNoUrl = await http("POST", `/api/project-apis/${automationId}/try`, { token: admin, body: { routeId: "level", key: fresh.key } });
  check("the dashboard test request says it needs EXPOSED_API_TEST_URL (409), never downgrades", tryNoUrl.status === 409 && tryNoUrl.json?.details?.reason === "test-url-required", tryNoUrl.status);
  const metricsWrong = await http("GET", "/metrics", { token: "wrong" });
  const metricsRight = await fetch(`${BASE}/metrics`, { headers: { Authorization: `Bearer ${METRICS_TOKEN}` } });
  check("/metrics refuses a wrong token and serves the right one", metricsWrong.status === 401 && metricsRight.status === 200, `${metricsWrong.status}/${metricsRight.status}`);
  const loginCodes = [];
  for (let i = 0; i < 7; i += 1) {
    const res = await http("POST", "/api/auth/login", { body: { username: ADMIN.username, password: "wrong-password" }, headers: { "X-Forwarded-For": `203.0.113.${i + 1}` } });
    loginCodes.push(res.status);
  }
  check("rotating a forged X-Forwarded-For does not escape the login limiter", loginCodes.includes(429), loginCodes.join(","));
}

function scanArtifacts() {
  // ── 6. Credential safety ───────────────────────────────────────────────────
  begin("6. credential safety");
  stopBackend();
  const journal = docker(["run", "--rm", "--network", "none", "-v", `${VOL.secrets}:/s`, "--entrypoint", "sh", ...IMG, "-c", "find /s -path '*access-journal*' -type f -exec cat {} +"]);
  fs.writeFileSync(path.join(OUT, "journal.txt"), journal);
  fs.writeFileSync(path.join(OUT, "responses.json"), JSON.stringify(responses, null, 1));
  const scan = scanPaths([OUT]);
  check("no API key in logs, responses, journal or CLI output (credential-scan.mjs)", scan.findings.length === 0, `${scan.scanned} files${scan.findings.length ? `: ${scan.findings.join("; ")}` : ""}`);
  const leaks = [];
  for (const file of fs.readdirSync(OUT)) {
    const text = fs.readFileSync(path.join(OUT, file), "latin1");
    let count = 0;
    for (const value of secrets) if (value.length >= 16 && text.includes(value)) count += 1;
    if (count) leaks.push(`${file}: ${count}`);
  }
  check("no password, access token, refresh token or metrics token in any artifact", leaks.length === 0, leaks.join("; "));
  const keyShaped = responses.filter((r) => KEY_PATTERN.test(r.text)).length;
  check("no recorded response echoes a key", keyShaped === 0, keyShaped);
}

function report() {
  const failed = results.filter((r) => !r.ok);
  const lines = ["# H5 adverse-condition drill", "", `Run: ${new Date().toISOString()}. ${results.length} checks, ${failed.length} failed.`, "", "| Section | Check | Result | Detail |", "|---|---|---|---|"];
  for (const r of results) lines.push(`| ${r.section} | ${r.name} | ${r.ok ? "pass" : "**FAIL**"} | ${r.detail.replace(/\|/g, "/")} |`);
  fs.writeFileSync(path.join(OUT, "report.md"), `${lines.join("\n")}\n`);
  console.log(`\n${results.length - failed.length}/${results.length} checks passed. Report: ${path.relative(ROOT, path.join(OUT, "report.md"))}`);
  return failed.length === 0;
}

let ok = false;
try {
  await main();
  scanArtifacts();
  ok = report();
} catch (error) {
  console.error(`\nThe drill stopped: ${error instanceof Error ? error.message : error}`);
  check("the drill ran to completion", false, error instanceof Error ? error.message : String(error));
  report();
} finally {
  const keep = args.has("--keep");
  if (!keep) {
    try { stopBackend(); } catch { /* already gone */ }
  }
  const { removed, kept, failed } = run.cleanup({ keep });
  if (kept.length) console.log(`Kept (--keep): ${kept.join(", ")}. Remove them with: docker rm -f / docker volume rm / docker network rm, or filter on label ${run.label}.`);
  if (removed.length) console.log(`Removed ${removed.length} resources created by run ${run.runId}.`);
  if (failed.length) { console.error(`Could not remove: ${failed.join(", ")}`); ok = false; }
}
process.exit(ok ? 0 : 1);
