#!/usr/bin/env node
// scripts/h6/pi-validation.mjs — H6: validate the security architecture on a Raspberry
// Pi or another Linux ARM64 host, on disposable containers and volumes only.
//
//   node scripts/h6/pi-validation.mjs                    on the Pi (native ARM64 Docker)
//   node scripts/h6/pi-validation.mjs --emulate          elsewhere: linux/arm64 under QEMU
//   options: --skip-suites --skip-event-load --event-load-args "<options>" --skip-drill
//            --skip-package-compile --keep --run-id <id>
//
// Steps: preflight (hardware, isolation, free resources) → ARM64 image builds → native
// dependency and SQLite durability smoke → project package compilation (latency, memory)
// → a disposable installation (start time, secrets volume permissions, encryption at rest,
// WAL) → sign-in, dashboard and an automation →
// Project API load, timeouts and sandbox cleanup → a real Aeolus Remote connection
// between two disposable installations, then revocation → the existing security suites
// (MQTT broker authentication, crash, restore) → the F3-E2-C4 event-dispatch load test
// (scripts/h6/event-load.mjs, natively) → the H5 drill on the ARM64 image →
// offline CLI checks → a credential scan. CPU, memory and disk are sampled throughout.
//
// Every container, volume and network is created for this run only (aeolus-h6-<run id>-…,
// scripts/h5/run-resources.mjs) and nothing else is touched. The report says which
// environment the results come from: Raspberry Pi hardware, another ARM64 host, or
// emulation. Results: test-results/h6/<run id>/report.md and results.json.
import { execFile, execFileSync, spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { promisify } from "node:util";
import { scanPaths } from "../e2e/credential-scan.mjs";
import { createRunResources } from "../h5/run-resources.mjs";
import { fileResults, parseMemUsage, parseVmRss, skippedTests, suiteVerdict } from "./report-parsing.mjs";

const execFileAsync = promisify(execFile);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../..");
const argv = process.argv.slice(2);
const flag = (name) => argv.includes(name);
const option = (name) => { const i = argv.indexOf(name); return i >= 0 ? argv[i + 1] : undefined; };
const EMULATE = flag("--emulate");
const PLATFORM = "linux/arm64";
const PLATFORM_ARGS = EMULATE ? ["--platform", PLATFORM] : [];
const IMAGE = "aeolus-h6-app:local";
const FRONTEND_IMAGE = "aeolus-h6-frontend:local";
const IMG = [...PLATFORM_ARGS, IMAGE];
const MIN_FREE_DISK_GIB = 4;
const MIN_TOTAL_RAM_GIB = 1.5;

function docker(args, options = {}) {
  for (const value of args) if (/^aeolus-(?!h[56]-)/.test(value)) throw new Error(`refusing to touch ${value}`);
  return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: options.timeout ?? 180_000, cwd: ROOT });
}
const tryDocker = (args) => { try { return docker(args); } catch { return null; } };
const run = createRunResources({ docker, prefix: "aeolus-h6-", ...(option("--run-id") ? { runId: option("--run-id") } : {}) });
const OUT = path.join(ROOT, "test-results", "h6", run.runId);
const NET = run.name("net");
const BROKER = run.name("mosquitto");
const B = run.name("backend");
const A = run.name("peer");
const FRONTEND = run.name("frontend");
const VOL = { bData: run.name("data"), bSecrets: run.name("secrets"), aData: run.name("peer-data"), aSecrets: run.name("peer-secrets") };

// ─── Results ─────────────────────────────────────────────────────────────────

const results = [];
const measurements = [];
const secrets = new Set();
const responses = [];
let section = "preflight";
let environment = "unknown";
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const secret = (value) => { secrets.add(value); return value; };
function begin(name) { section = name; console.log(`\n== ${name}`); }
function check(name, ok, detail = "") {
  results.push({ section, name, ok: Boolean(ok), detail: String(detail), environment });
  console.log(`${ok ? "PASS" : "FAIL"}  [${section}] ${name}${detail ? ` (${detail})` : ""}`);
  return Boolean(ok);
}
function measure(name, value, unit = "") {
  measurements.push({ section, name, value, unit, environment });
  console.log(`      ${name}: ${value}${unit ? ` ${unit}` : ""}`);
}
const read = (file) => { try { return fs.readFileSync(file, "utf8").replace(/\0/g, "").trim(); } catch { return null; } };

// ─── Resource sampling ───────────────────────────────────────────────────────

/**
 * docker stats for this run's running containers: CPU % and memory MiB per container.
 * Without the kernel's memory cgroup (the Raspberry Pi kernel default) docker stats
 * reports "0B / 0B"; memory is then the resident size of the container's PID 1 from
 * /proc (`rss: true`), or null if that cannot be read. Never a made-up zero.
 */
async function stats() {
  const names = run.owned().filter((r) => r.kind === "container").map((r) => r.name);
  if (names.length === 0) return [];
  try {
    const { stdout } = await execFileAsync("docker", ["stats", "--no-stream", "--format", "{{.Name}}\t{{.CPUPerc}}\t{{.MemUsage}}", ...names], { timeout: 30_000 });
    return await Promise.all(stdout.trim().split("\n").filter(Boolean).map(async (line) => {
      const [name, cpu, mem] = line.split("\t");
      const mib = parseMemUsage(mem);
      if (mib !== null) return { name, cpu: Number.parseFloat(cpu), mib, rss: false };
      const status = await execFileAsync("docker", ["exec", name, "cat", "/proc/1/status"], { timeout: 15_000 }).then((r) => r.stdout, () => "");
      return { name, cpu: Number.parseFloat(cpu), mib: parseVmRss(status), rss: true };
    }));
  } catch { return []; }
}
/** A memory reading for the report: MiB, labelled when it is PID 1's RSS, or "unavailable". */
const memoryText = (s) => (s?.mib == null ? "unavailable" : `${s.mib.toFixed(0)} MiB${s.rss ? " (PID 1 RSS; docker stats has no memory accounting)" : ""}`);
/** Sample while `work` runs; record the peak CPU and memory of each container. */
async function sampled(label, work) {
  const peaks = new Map();
  let running = true;
  const loop = (async () => {
    while (running) {
      for (const s of await stats()) {
        const peak = peaks.get(s.name) ?? { cpu: 0, mib: null, rss: s.rss };
        peaks.set(s.name, { cpu: Math.max(peak.cpu, s.cpu || 0), mib: s.mib == null ? peak.mib : Math.max(peak.mib ?? 0, s.mib), rss: peak.rss || s.rss });
      }
      await sleep(1000);
    }
  })();
  const started = Date.now();
  try { return await work(); } finally {
    running = false;
    await loop;
    measure(`${label}: duration`, ((Date.now() - started) / 1000).toFixed(1), "s");
    for (const [name, peak] of peaks) {
      const short = name.replace(`${run.name("")}`, "");
      measure(`${label}: ${short} peak CPU`, peak.cpu.toFixed(0), "% of one core");
      measure(`${label}: ${short} peak memory`, memoryText(peak));
    }
  }
}

// ─── HTTP ────────────────────────────────────────────────────────────────────

const bases = new Map();
async function baseOf(container) {
  if (!bases.has(container)) bases.set(container, `http://${docker(["port", container, "3001/tcp"]).trim().split("\n")[0]}`);
  return bases.get(container);
}
async function http(container, method, url, { token, body, headers = {}, record = true } = {}) {
  const res = await fetch(`${await baseOf(container)}${url}`, {
    method,
    headers: { ...(token ? { Authorization: `Bearer ${token}` } : {}), ...(body ? { "Content-Type": "application/json" } : {}), ...headers },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(60_000),
  });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch { /* text */ }
  if (record) responses.push({ container, method, url, status: res.status, text: text.slice(0, 2000) });
  return { status: res.status, json, text, headers: res.headers };
}
async function waitHealthy(container, timeoutMs = 300_000) {
  const started = Date.now();
  while (Date.now() - started < timeoutMs) {
    const state = tryDocker(["inspect", "-f", "{{.State.Running}}", container])?.trim();
    if (state === "false") throw new Error(`${container} exited: ${spawnSync("docker", ["logs", "--tail", "20", container], { encoding: "utf8" }).stderr}`);
    try {
      const res = await fetch(`${await baseOf(container)}/api/health`, { signal: AbortSignal.timeout(5000) });
      if (res.ok && (await res.json()).e2e === true) return Date.now() - started;
    } catch { /* starting */ }
    await sleep(500);
  }
  throw new Error(`${container} did not become healthy in ${timeoutMs / 1000} s`);
}

const BASE_ENV = {
  NODE_ENV: "production", PORT: "3001", MQTT_TOPICS: "#", DB_PATH: "/app/data/aeolus.db", LOG_LEVEL: "info",
  AEOLUS_E2E: "true", EXPOSED_API_REQUESTS_PER_MINUTE: "600", EXPOSED_API_CONCURRENT_PER_CLIENT: "4",
};
function startInstallation(container, data, secretsVolume, env = {}) {
  const args = ["--network", NET, "-p", "127.0.0.1::3001", "-v", `${data}:/app/data`, "-v", `${secretsVolume}:/app/secrets`];
  for (const [name, value] of Object.entries({ ...BASE_ENV, MQTT_BROKER_URL: `mqtt://${BROKER}:1883`, ...env })) args.push("-e", `${name}=${value}`);
  bases.delete(container);
  run.runContainer(container, [...args, ...IMG]);
}
function saveLogs(container) {
  const logs = spawnSync("docker", ["logs", container], { encoding: "utf8", timeout: 60_000 });
  fs.appendFileSync(path.join(OUT, "container-logs.txt"), `\n===== ${container} =====\n${logs.stdout ?? ""}${logs.stderr ?? ""}`);
}
function stopInstallation(container) {
  if (!run.owned().some((r) => r.name === container)) return;
  tryDocker(["stop", "-t", "30", container]);
  saveLogs(container);
  run.removeContainer(container);
  bases.delete(container);
}
/** A shell in a throwaway container with volumes mounted (root, no network). */
function volumeShell(mounts, script) {
  const args = ["run", "--rm", "--network", "none", "--entrypoint", "sh"];
  for (const [volume, target] of mounts) args.push("-v", `${volume}:${target}`);
  return docker([...args, ...IMG, "-c", script]);
}
function cli(args) {
  const result = spawnSync("docker", ["run", "--rm", "--network", "none", "-v", `${VOL.bData}:/app/data`, "-v", `${VOL.bSecrets}:/app/secrets`, "-e", "DB_PATH=/app/data/aeolus.db", "-e", "LOG_LEVEL=warn", ...IMG, "node", "dist/cli/aeolus-secrets.js", ...args], { encoding: "utf8", timeout: 300_000 });
  const out = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  fs.appendFileSync(path.join(OUT, "cli.txt"), `$ aeolus-secrets ${args.join(" ")} (exit ${result.status})\n${out}\n`);
  return { ok: result.status === 0, out };
}
const percentile = (values, p) => { const sorted = [...values].sort((x, y) => x - y); return sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))]; };

// ─── Steps ───────────────────────────────────────────────────────────────────

function preflight() {
  begin("preflight");
  fs.mkdirSync(OUT, { recursive: true });
  const model = read("/proc/device-tree/model") ?? read("/sys/firmware/devicetree/base/model");
  const osRelease = read("/etc/os-release")?.match(/^PRETTY_NAME="?([^"\n]*)"?/m)?.[1] ?? null;
  const info = JSON.parse(docker(["info", "--format", "{{json .}}"]));
  const disk = fs.statfsSync(ROOT);
  const freeDiskGiB = (disk.bavail * disk.bsize) / 2 ** 30;
  const hardware = {
    model, os: osRelease ?? `${os.type()} ${os.release()}`, kernel: os.release(), hostArch: os.arch(),
    cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model ?? null, totalRamGiB: +(os.totalmem() / 2 ** 30).toFixed(2),
    freeDiskGiB: +freeDiskGiB.toFixed(1), node: process.versions.node,
    docker: { server: info.ServerVersion, arch: info.Architecture, os: info.OperatingSystem, ncpu: info.NCPU, memGiB: +(info.MemTotal / 2 ** 30).toFixed(2), storageDriver: info.Driver, memoryLimitSupport: info.MemoryLimit, cgroup: `${info.CgroupDriver ?? "?"} v${info.CgroupVersion ?? "?"}` },
    throttled: spawnSync("vcgencmd", ["get_throttled"], { encoding: "utf8" }).stdout?.trim() || null,
    temperatureC: read("/sys/class/thermal/thermal_zone0/temp") ? Number(read("/sys/class/thermal/thermal_zone0/temp")) / 1000 : null,
  };
  const dockerArm = /^(aarch64|arm64)$/.test(info.Architecture);
  if (EMULATE) {
    const probe = spawnSync("docker", ["run", "--rm", ...PLATFORM_ARGS, "alpine:3", "uname", "-m"], { encoding: "utf8", timeout: 300_000 }).stdout?.trim();
    hardware.emulatedArch = probe;
    environment = dockerArm ? "arm64-linux" : "arm64-emulated";
    if (!check("linux/arm64 containers run (QEMU)", probe === "aarch64", probe)) throw new Error("this Docker cannot run linux/arm64 containers");
  } else {
    if (!check("Docker runs natively on ARM64", dockerArm, info.Architecture)) throw new Error("not an ARM64 Docker host; use --emulate to run under emulation");
    environment = /raspberry pi/i.test(model ?? "") ? "raspberry-pi" : "arm64-linux";
  }
  fs.writeFileSync(path.join(OUT, "hardware.json"), JSON.stringify(hardware, null, 2));
  check("hardware identified", true, `${model ?? "no device-tree model"}; ${hardware.os}; ${hardware.cpus} CPUs; ${hardware.totalRamGiB} GiB RAM; Docker ${info.ServerVersion} ${info.Architecture}; environment ${environment}`);
  check(`at least ${MIN_FREE_DISK_GIB} GiB free disk`, freeDiskGiB >= MIN_FREE_DISK_GIB, `${freeDiskGiB.toFixed(1)} GiB`);
  check(`at least ${MIN_TOTAL_RAM_GIB} GiB RAM`, hardware.totalRamGiB >= MIN_TOTAL_RAM_GIB, `${hardware.totalRamGiB} GiB`);
  // Isolation: list what exists and is never touched. Everything this run creates is new.
  const others = (tryDocker(["ps", "-a", "--format", "{{.Names}}"]) ?? "").split("\n").filter((n) => /aeolus/i.test(n));
  const otherVolumes = (tryDocker(["volume", "ls", "--format", "{{.Name}}"]) ?? "").split("\n").filter((n) => /aeolus|backend_data|mosquitto/i.test(n));
  fs.writeFileSync(path.join(OUT, "untouched.txt"), `Existing containers:\n${others.join("\n")}\n\nExisting volumes:\n${otherVolumes.join("\n")}\n`);
  check("existing Aeolus containers and volumes are listed and left alone", true, `${others.length} containers, ${otherVolumes.length} volumes (untouched.txt)`);
  if (freeDiskGiB < MIN_FREE_DISK_GIB) throw new Error("not enough free disk for a safe run");
  return hardware;
}

function buildImages() {
  begin("ARM64 images");
  for (const [image, context] of [[IMAGE, "."], [FRONTEND_IMAGE, "./frontend"]]) {
    const started = Date.now();
    const result = spawnSync("docker", ["build", "-q", ...PLATFORM_ARGS, "-t", image, context], { cwd: ROOT, encoding: "utf8", timeout: 3_600_000 });
    if (!check(`builds ${image}`, result.status === 0, result.status === 0 ? "" : (result.stderr ?? "").slice(-400))) throw new Error(`building ${image} failed`);
    measure(`${image} build time`, ((Date.now() - started) / 1000).toFixed(0), "s");
    const inspect = JSON.parse(docker(["image", "inspect", image]))[0];
    check(`${image} is linux/arm64`, inspect.Architecture === "arm64" && inspect.Os === "linux", `${inspect.Os}/${inspect.Architecture}`);
    measure(`${image} size on disk`, docker(["image", "ls", "--format", "{{.Size}}", image]).trim().split("\n")[0]);
  }
}

function nativeSmoke() {
  begin("native dependencies and SQLite durability");
  const result = spawnSync("docker", ["run", "--rm", "--network", "none", "-v", `${path.join(ROOT, "scripts/h6")}:/h6:ro`, "-w", "/app", "--entrypoint", "node", ...IMG, "/h6/native-smoke.mjs"], { encoding: "utf8", timeout: 600_000 });
  const line = (result.stdout ?? "").trim().split("\n").at(-1) ?? "";
  let report = null;
  try { report = JSON.parse(line); } catch { /* reported below */ }
  if (!check("smoke script ran in the image", report !== null, report ? "" : `${result.stdout}${result.stderr}`.slice(-400))) return;
  for (const c of report.checks) {
    check(c.name, c.ok, c.detail);
    measure(`${c.name} time`, c.ms.toFixed(0), "ms");
  }
}

/**
 * F1: verifying and compiling project packages in the image, as inspect, import and
 * install do (scripts/h6/package-compile-bench.mjs): latency cold and warm, and peak
 * memory of Node and of the esbuild service, up to two concurrent near-limit compiles.
 */
function packageCompile() {
  begin("project package compilation");
  const result = spawnSync("docker", ["run", "--rm", "--network", "none", "-v", `${path.join(ROOT, "scripts/h6")}:/h6:ro`, "-v", `${path.join(ROOT, "src")}:/bench-src:ro`, "-w", "/app", "--entrypoint", "node", ...IMG, "/h6/package-compile-bench.mjs"], { encoding: "utf8", timeout: 1_200_000 });
  const line = (result.stdout ?? "").trim().split("\n").at(-1) ?? "";
  let report = null;
  try { report = JSON.parse(line); } catch { /* reported below */ }
  fs.writeFileSync(path.join(OUT, "package-compile.json"), `${line}\n`);
  if (!check("package compile benchmark ran in the image", report?.ok === true, report?.error ?? `${result.stdout}${result.stderr}`.slice(-400))) return;
  for (const scenario of report.scenarios) {
    if (scenario.name === "baseline") {
      measure("modules loaded, nothing compiled: Node peak RSS", scenario.childMaxRssMiB, "MiB");
      continue;
    }
    const label = `${scenario.name} (${scenario.files} files, ${scenario.sourceKiB} KiB)`;
    measure(`${label} compile, cold`, scenario.compileMs.cold, "ms");
    measure(`${label} compile, warm median`, scenario.compileMs.median, "ms");
    measure(`${label} compile, warm max`, scenario.compileMs.max, "ms");
    measure(`${label} decode and verify, warm median`, scenario.decodeMs.median, "ms");
    measure(`${label} peak RSS, Node`, scenario.childMaxRssMiB, "MiB");
    measure(`${label} peak RSS, esbuild`, scenario.esbuildPeakRssMiB, "MiB");
    measure(`${label} peak RSS, Node and esbuild`, scenario.peakContainerRssMiB, "MiB");
  }
  if (report.cgroupPeakMiB !== null) measure("benchmark container memory peak (cgroup)", report.cgroupPeakMiB, "MiB");
}

async function installation(admin) {
  begin("disposable installation");
  run.createNetwork(NET);
  for (const volume of Object.values(VOL)) run.createVolume(volume);
  run.runContainer(BROKER, ["--network", NET, "-v", `${path.join(ROOT, "demo/config/mosquitto.conf")}:/mosquitto/config/mosquitto.conf:ro`, ...PLATFORM_ARGS, "eclipse-mosquitto:2"]);
  startInstallation(B, VOL.bData, VOL.bSecrets);
  const coldMs = await waitHealthy(B);
  measure("first start to healthy (fresh volumes, keyring creation)", (coldMs / 1000).toFixed(1), "s");
  const setup = await http(B, "POST", "/api/auth/setup", { body: admin, record: false });
  check("first-run setup", setup.status === 201 || setup.status === 200, setup.status);
  stopInstallation(B);
  startInstallation(B, VOL.bData, VOL.bSecrets);
  const warmMs = await waitHealthy(B);
  measure("restart to healthy", (warmMs / 1000).toFixed(1), "s");

  const perms = docker(["exec", B, "sh", "-c", "stat -c '%a %U' /app/secrets /app/secrets/keyring.json; grep -E '^Uid' /proc/1/status; ls /app/secrets"]).trim().split("\n");
  check("secrets directory is 700 and owned by the app user", perms[0] === "700 aeolus", perms[0]);
  check("keyring file is 600 and owned by the app user", perms[1] === "600 aeolus", perms[1]);
  check("the backend process does not run as root", !/^Uid:\s+0\b/.test(perms[2] ?? ""), (perms[2] ?? "").replace(/\s+/g, " "));
  check("the access journal exists on the secrets volume", perms.slice(3).includes("access-journal"), perms.slice(3).join(" "));
  const atRest = JSON.parse(docker(["exec", "-w", "/app", B, "node", "-e", `
    const Database = require("better-sqlite3"); const fs = require("fs");
    const db = new Database("/app/data/aeolus.db", { readonly: true });
    const mode = db.pragma("journal_mode", { simple: true });
    let envelopes = 0, plaintext = 0;
    for (const r of db.prepare("SELECT value FROM system_settings WHERE key IN ('jwt_secret','mqtt_backend_password','mqtt_shared_password')").all()) {
      if (typeof r.value !== "string" || r.value === "") continue; if (r.value.startsWith("aeolus-enc:v1:")) envelopes++; else plaintext++;
    }
    db.close();
    process.stdout.write(JSON.stringify({ mode, envelopes, plaintext, keyringInDataVolume: fs.readdirSync("/app/data").some((f) => /keyring/.test(f)) }));`]));
  check("the database runs in WAL mode", atRest.mode === "wal", atRest.mode);
  check("stored secrets are encrypted envelopes, none plaintext", atRest.envelopes > 0 && atRest.plaintext === 0, `${atRest.envelopes} envelopes, ${atRest.plaintext} plaintext`);
  check("the keyring is not on the database volume", atRest.keyringInDataVolume === false);
  for (const s of await stats()) measure(`idle: ${s.name.replace(run.name(""), "")}`, `CPU ${s.cpu}%, memory ${memoryText(s)}`);
}

async function functional(admin) {
  begin("sign-in, dashboard and automation");
  const login = await http(B, "POST", "/api/auth/login", { body: admin, record: false });
  check("sign-in", login.status === 200, login.status);
  const token = secret(login.json?.accessToken ?? "");
  check("dashboard API with the session", (await http(B, "GET", "/api/auth/me", { token })).status === 200 && (await http(B, "GET", "/api/layout", { token })).status === 200);
  check("dashboard API without a session is refused", (await http(B, "GET", "/api/layout")).status === 401);
  run.runContainer(FRONTEND, ["--network", NET, "-p", "127.0.0.1::8080", ...PLATFORM_ARGS, FRONTEND_IMAGE]);
  const frontendBase = await (async () => {
    for (let i = 0; i < 120; i += 1) {
      const published = tryDocker(["port", FRONTEND, "8080/tcp"])?.trim().split("\n")[0];
      if (published) {
        try { const res = await fetch(`http://${published}/`); if (res.ok) return `http://${published}`; } catch { /* starting */ }
      }
      await sleep(1000);
    }
    return null;
  })();
  const page = frontendBase ? await (await fetch(`${frontendBase}/`)).text() : "";
  const asset = page.match(/src="(\/assets\/[^"]+\.js)"/)?.[1];
  const assetStatus = asset ? (await fetch(`${frontendBase}${asset}`)).status : 0;
  check("the dashboard (nginx frontend) serves its page and script", Boolean(frontendBase) && page.includes('id="root"') && assetStatus === 200, `${asset ?? "no script"} ${assetStatus}`);

  const created = await http(B, "POST", "/api/automations", { token, body: {
    name: "H6 tick counter", ruleType: "script", triggerType: "mqtt", triggerTopic: "h6/tick",
    project: { logicEntry: "logic/index.ts", uiEntry: null, files: [{ path: "logic/index.ts", content: "export default async function run(context) {\n  const n = Number(state.get(\"ticks\") ?? 0) + 1;\n  state.set(\"ticks\", n);\n}" }] },
  } });
  const ruleId = created.json?.id;
  check("creates a script automation", created.status === 201 || created.status === 200, created.status);
  const historyLength = async () => ((await http(B, "GET", `/api/automations/history?ruleId=${ruleId}`, { token, record: false })).json ?? []).length;
  const waitForRuns = async (count, timeoutMs) => {
    const started = Date.now();
    while (Date.now() - started < timeoutMs) {
      if ((await historyLength()) >= count) return Date.now() - started;
      await sleep(100);
    }
    return null;
  };
  // One trigger at a time: each must run, and the time from publish to recorded run is measured.
  const ticks = 10;
  const latencies = await sampled("automation: 10 MQTT-triggered runs, one at a time", async () => {
    const times = [];
    for (let i = 1; i <= ticks; i += 1) {
      await http(B, "POST", "/api/mqtt/publish", { token, body: { topic: "h6/tick", payload: { i } } });
      times.push(await waitForRuns(i, 30_000));
    }
    return times;
  });
  const history = (await http(B, "GET", `/api/automations/history?ruleId=${ruleId}`, { token, record: false })).json ?? [];
  check("every MQTT message ran the automation", latencies.every((ms) => ms !== null) && history.length === ticks && history.every((h) => h.success !== false), `${history.length} runs`);
  if (latencies.every((ms) => ms !== null)) {
    measure("MQTT publish to recorded run p50", percentile(latencies, 50), "ms");
    measure("MQTT publish to recorded run max", Math.max(...latencies), "ms");
  }
  const state = (await http(B, "GET", `/api/automations/${ruleId}/state`, { token })).json;
  check("the automation's state recorded every run", JSON.stringify(state).includes(`"ticks":${ticks}`), JSON.stringify(state).slice(0, 120));
  // A burst on one topic: the engine keeps the latest pending trigger per source (coalescing), by design.
  for (let i = 0; i < 20; i += 1) await http(B, "POST", "/api/mqtt/publish", { token, body: { topic: "h6/tick", payload: { burst: i } } });
  await waitForRuns(ticks + 2, 30_000);
  await sleep(3000);
  const afterBurst = (await historyLength()) - ticks;
  check("a burst of 20 on one topic runs at least twice and no more than 20 times (keep-latest coalescing)", afterBurst >= 2 && afterBurst <= 20, `${afterBurst} runs`);
  measure("runs for a 20-message burst on one topic", afterBurst);
  return { token };
}

const LEVEL_ROUTE = { id: "level", method: "GET", path: "/level", handler: "level", description: "Level", response: { type: "object", properties: { level: { type: "number" } }, required: ["level"], additionalProperties: false } };
const SPIN_ROUTE = { id: "spin", method: "GET", path: "/spin", handler: "spin", description: "Never finishes", response: { type: "object", properties: { s: { type: "string" } }, required: ["s"], additionalProperties: false } };
async function publish(container, token, slug) {
  const project = { logicEntry: "logic/index.ts", uiEntry: null, files: [
    { path: "logic/index.ts", content: "export default async function run() {}" },
    { path: "api/routes.json", content: JSON.stringify({ version: 1, routes: [LEVEL_ROUTE, SPIN_ROUTE] }) },
    { path: "api/handlers.ts", content: "export function level() { return { level: Number(state.get(\"level\") ?? 42) }; }\nexport function spin() { while (true) { /* never returns */ } }" },
  ] };
  const automation = (await http(container, "POST", "/api/automations", { token, body: { name: `H6 API ${slug}`, ruleType: "script", triggerType: "mqtt", triggerTopic: `h6/${slug}`, project } })).json;
  await http(container, "PUT", `/api/project-apis/${automation.id}/slug`, { token, body: { slug } });
  const declared = (await http(container, "GET", `/api/project-apis/${automation.id}`, { token })).json?.declared;
  const res = await http(container, "POST", `/api/project-apis/${automation.id}/publish`, { token, body: { contentHash: declared?.contentHash } });
  const client = (await http(container, "POST", "/api/project-apis/clients", { token, body: { name: `H6 client ${slug}` } })).json;
  for (const routeId of ["level", "spin"]) await http(container, "POST", `/api/project-apis/${automation.id}/grants`, { token, body: { clientId: client.id, routeId } });
  const issued = (await http(container, "POST", `/api/project-apis/clients/${client.id}/keys`, { token, body: { expiresAt: null }, record: false })).json;
  secret(issued.key);
  return { published: res.status === 201, automationId: automation.id, clientId: client.id, key: issued.key, credentialId: issued.credential.id };
}

async function projectApi(token) {
  begin("Project API load, timeouts and sandbox cleanup");
  const api = await publish(B, token, "h6-load");
  check("publishes a Project API", api.published);
  const exposed = (route, key = api.key) => http(B, "GET", `/api/exposed/v1/h6-load/${route}`, { headers: { Authorization: `Bearer ${key}` }, record: false });
  const load = await sampled("Project API: 200 requests, 4 at a time", async () => {
    const latencies = [];
    const codes = {};
    let next = 0;
    await Promise.all([0, 1, 2, 3].map(async () => {
      while (next < 200) {
        next += 1;
        const started = performance.now();
        const res = await exposed("level");
        latencies.push(performance.now() - started);
        codes[res.status] = (codes[res.status] ?? 0) + 1;
      }
    }));
    return { latencies, codes };
  });
  check("every request served", load.codes[200] === 200, JSON.stringify(load.codes));
  measure("Project API latency p50", percentile(load.latencies, 50).toFixed(0), "ms");
  measure("Project API latency p95", percentile(load.latencies, 95).toFixed(0), "ms");
  measure("Project API latency max", Math.max(...load.latencies).toFixed(0), "ms");
  const spins = await sampled("sandbox: 5 endless handlers at once", async () => Promise.all([0, 1, 2, 3, 4].map(async () => {
    const started = Date.now();
    const res = await exposed("spin");
    return { status: res.status, ms: Date.now() - started };
  })));
  const ended = spins.filter((s) => s.status === 504);
  const limited = spins.filter((s) => s.status === 429 || s.status === 503);
  check("endless handlers end at the 5 s deadline; past the per-client cap they are refused", ended.length >= 1 && ended.every((s) => s.ms < 15_000) && ended.length + limited.length === 5, spins.map((s) => `${s.status}/${s.ms}ms`).join(" "));
  check("the server answers normally afterwards (slots released)", (await exposed("level")).status === 200);
  const after = await stats();
  measure("backend memory after the sandbox runs", memoryText(after.find((s) => s.name === B)));
  return api;
}

async function remote(tokenB) {
  begin("Aeolus Remote between two installations");
  startInstallation(A, VOL.aData, VOL.aSecrets);
  await waitHealthy(A);
  const adminA = { username: "h6-peer-admin", password: secret(`h6-${randomBytes(12).toString("hex")}`) };
  const tokenA = secret((await http(A, "POST", "/api/auth/setup", { body: adminA, record: false })).json?.accessToken ?? "");
  const api = await publish(A, tokenA, "h6-site-a");
  check("installation A publishes and grants a route", api.published);
  const enabled = await http(B, "POST", "/api/connectors", { token: tokenB, body: { connector_type: "aeolus-remote", config: {
    baseUrl: `http://${A}:3001`, endpointPath: "/api/exposed/v1/h6-site-a/level", apiKey: api.key, allowPlaintextHttp: true, pollIntervalSeconds: 5, staleAfterSeconds: 30,
  } } });
  check("installation B enables the Remote connector to A", enabled.status === 200, enabled.status === 200 ? "" : enabled.text.slice(0, 200));
  const deviceId = `aeolus-remote-${enabled.json?.id}`;
  const poll = async (predicate, timeoutMs = 90_000) => {
    const started = Date.now();
    let state = null;
    while (Date.now() - started < timeoutMs) {
      state = (await http(B, "GET", `/api/devices/${deviceId}`, { token: tokenB, record: false })).json?.state ?? null;
      if (state && predicate(state)) return { state, ms: Date.now() - started };
      await sleep(1000);
    }
    return { state, ms: null };
  };
  const reading = await poll((s) => s.data?.level === 42 && s.stale === false);
  check("B reads A's published route over the network", reading.ms !== null, reading.ms !== null ? `${reading.ms} ms` : JSON.stringify(reading.state).slice(0, 200));
  check("A's key is stored encrypted on B", !JSON.stringify((await http(B, "GET", "/api/connectors", { token: tokenB })).json).includes(api.key));
  await http(A, "POST", `/api/project-apis/clients/${api.clientId}/keys/${api.credentialId}/revoke`, { token: tokenA });
  const refused = await poll((s) => s.httpStatus === 401 && s.data === null);
  check("after A revokes the key, B fails closed (401, no reading)", refused.ms !== null, refused.ms !== null ? `${refused.ms} ms` : JSON.stringify(refused.state).slice(0, 200));
  stopInstallation(A);
}

// F3-E2 (C1 to C4): every one must run on ARM64 with no test skipped.
const E2_INTEGRATION = ["f3-e2-event-journal-crash", "f3-e2-delete-route", "f3-e2-c2-approvals", "f3-e2-c3-dispatch"].map((f) => `__integration__/${f}`);
const E2_SUITES = [
  "event-subscriptions", "db/migrations/029-event-subscriptions", "db/migrations/030-event-subscriptions-rebind-after-withdrawal",
  "automations/trusted-event-dispatcher", "automations/event-rate-limiter", "automations/execution-gate", "automations/automation-engine.events-trigger",
  "automations/automation-engine.cron-origin", "automations/command-history-store.provenance", "api/routes/automation.routes.events-trigger",
  ...E2_INTEGRATION,
];
function suites() {
  begin("security and deployment suites on ARM64");
  const list = [
    "access", "secrets", "cli", "auth", "security", "project-api", "connectors/aeolus-remote", "metrics", "api/proxy-trust",
    "__integration__/access-journal-crash", "__integration__/secrets-rotation-crash", "__integration__/secrets-migration-crash",
    "__integration__/dashboard-rollback", "__integration__/mqtt-broker-provisioning", "__integration__/project-api-resilience",
    "__integration__/project-api-exposed", "__integration__/project-api-sandbox", "__integration__/sandbox-real-isolate", "__integration__/log-safety",
    // F2-D2: activation, crash points (SIGKILL child processes), queued-request dropping and
    // deleted-automation refusals in a real isolate, on the ARM64 image.
    "project-deployments", "db/migrations/027-active-deployments", "__integration__/project-deployments", "__integration__/f2-d0-baseline",
    "__integration__/f2-d2-activation", "__integration__/f2-d2-activation-crash", "__integration__/f2-d2-runtime",
    "__integration__/sandbox-deleted-automation",
    // F2-D3: restore through the routes, its drain against a simulated actuator in a real
    // isolate, and the restore note.
    "db/migrations/028-deployment-notes", "__integration__/f2-d3-restore", "__integration__/f2-d3-restore-runtime",
    // F3-E1: declared event contracts, host validation with multibyte payloads, generation
    // eligibility in a real isolate, and the bounded event ingest.
    "automations/event-contracts", "automations/automation-event", "__integration__/f3-d0-baseline", "__integration__/f3-e1-contracts",
    // F3-E2: subscriptions, approvals and the journal (SIGKILL children), re-evaluation, the
    // events trigger, trusted dispatch in real isolates, provenance, buckets and counters.
    ...E2_SUITES,
  ];
  let output;
  let status;
  let signal = null;
  const jsonFile = path.join(OUT, "suites.json");
  const started = Date.now();
  if (!EMULATE) {
    // On the ARM64 host itself, with Docker, so the real-broker MQTT suites run too.
    const result = spawnSync("npx", ["vitest", "run", ...list, "--no-file-parallelism", "--reporter=default", "--reporter=json", `--outputFile.json=${jsonFile}`], { cwd: ROOT, encoding: "utf8", timeout: 5_400_000, env: { ...process.env, LOG_LEVEL: "silent" }, shell: process.platform === "win32" });
    output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    ({ status, signal } = result);
  } else {
    // Emulated: in a linux/arm64 Node container from the committed tree. No Docker inside,
    // so the suites that need a real broker skip themselves. pipefail keeps vitest's exit status.
    const tar = path.join(OUT, "tree.tar");
    execFileSync("git", ["archive", "--format=tar", "-o", tar, "HEAD"], { cwd: ROOT });
    const script = `set -eo pipefail; mkdir /w && cd /w && tar xf /in/tree.tar && npm ci --no-audit --no-fund > /tmp/ci.log 2>&1 || { tail -40 /tmp/ci.log; exit 1; }; LOG_LEVEL=silent npx vitest run ${list.join(" ")} --no-file-parallelism --reporter=default --reporter=json --outputFile.json=/in/suites.json 2>&1 | tail -200`;
    const result = spawnSync("docker", ["run", "--rm", ...PLATFORM_ARGS, "-v", `${OUT}:/in`, "node:24.20.0", "bash", "-c", script], { encoding: "utf8", timeout: 10_800_000 });
    output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
    ({ status, signal } = result);
    fs.rmSync(tar, { force: true });
  }
  fs.writeFileSync(path.join(OUT, "suites.txt"), output);
  const verdict = suiteVerdict({ status, signal, text: output });
  check("security suites pass", verdict.ok, verdict.detail);
  let report = null;
  try { report = JSON.parse(fs.readFileSync(jsonFile, "utf8")); } catch { /* reported below */ }
  const skipped = report ? skippedTests(report) : [];
  check("the JSON report names every skipped test", report !== null, report ? (skipped.join(" | ") || "none skipped") : "no suites.json");
  // The real-broker tests: all of mqtt-broker-provisioning, and dashboard-rollback's broker test.
  const broker = fileResults(report, ["__integration__/mqtt-broker-provisioning.integration.test.ts", "__integration__/dashboard-rollback.integration.test.ts"]);
  const brokerDetail = broker.map((b) => `${b.file.replace("__integration__/", "")}: ${b.missing ? "missing" : `${b.passed} passed, ${b.failed} failed, ${b.skipped} skipped`}`).join("; ");
  const brokerRan = broker.every((b) => !b.missing && b.passed > 0 && b.failed === 0 && b.skipped === 0);
  if (EMULATE) check("MQTT broker suites (skipped without Docker in the emulated container)", true, `not verified here: ${brokerDetail}`);
  else check("MQTT broker authentication, revocation and reload ran against a real broker", brokerRan, brokerDetail);
  // F3-E2: the real-isolate suites skip only where isolated-vm cannot load; here none may.
  const e2 = fileResults(report, E2_INTEGRATION.map((f) => `${f}.integration.test.ts`));
  check("F3-E2 integration suites ran in real isolates with nothing skipped", e2.every((b) => !b.missing && b.passed > 0 && b.failed === 0 && b.skipped === 0),
    e2.map((b) => `${b.file.replace("__integration__/", "")}: ${b.missing ? "missing" : `${b.passed} passed, ${b.failed} failed, ${b.skipped} skipped`}`).join("; "));  measure("suites duration", ((Date.now() - started) / 60_000).toFixed(1), "min");
}

// F3-E2-C4: the trusted event-dispatch load test and its scenarios (scripts/h6/event-load.mjs),
// natively on this host, with an anonymous broker of this run's own that the broker-outage
// scenario stops and starts. --event-load-args passes options through, e.g. "--rates 1,2,5".
function eventLoad() {
  begin("event dispatch load (F3-E2-C4)");
  if (EMULATE) {
    check("event dispatch load not measured under emulation", true, "QEMU timings say nothing about the hardware; run on the Pi without --emulate");
    return;
  }
  const conf = path.join(OUT, "event-load-mosquitto.conf");
  fs.writeFileSync(conf, "listener 1883\nallow_anonymous true\n");
  const broker = run.name("load-broker");
  run.runContainer(broker, ["-p", "127.0.0.1::1883", "-v", `${conf}:/mosquitto/config/mosquitto.conf:ro`, "eclipse-mosquitto:2"]);
  const port = docker(["port", broker, "1883/tcp"]).trim().split("\n")[0].split(":").pop();
  const out = path.join(OUT, "event-load");
  const extra = (option("--event-load-args") ?? "").split(" ").filter(Boolean);
  const started = Date.now();
  const result = spawnSync(process.execPath, [path.join(ROOT, "scripts/h6/event-load.mjs"), "--out", out, "--mqtt-url", `mqtt://127.0.0.1:${port}`, "--mqtt-container", broker, ...extra],
    { cwd: ROOT, encoding: "utf8", timeout: 14_400_000 });
  fs.writeFileSync(path.join(OUT, "event-load.txt"), `${result.stdout ?? ""}${result.stderr ?? ""}`);
  let report = null;
  try { report = JSON.parse(fs.readFileSync(path.join(out, "event-load.json"), "utf8")); } catch { /* reported below */ }
  check("the event-load report was written", report !== null, report ? path.relative(ROOT, path.join(out, "event-load.md")) : `${result.stderr ?? ""}`.slice(-300));
  if (report) {
    const v = report.verdict;
    // C4 acceptance needs the formal plan (no --event-load-args that change it), on the Pi, with this run's broker.
    const deviations = report.acceptance?.deviations ?? ["no acceptance record"];
    // ...and the run must have ended normally: a report from a run that crashed or timed out is not acceptance.
    const exited = result.status === 0 && result.signal === null && !result.error;
    const exit = result.error ? `could not run: ${result.error.message}` : result.signal ? `killed by ${result.signal}` : `exit status ${result.status}`;
    check("C4 practical validation (formal plan): 1, 2 and 4 consumers pass, the 4-consumer soak passes, overload degrades safely", report.acceptance?.c4 === "PASSED" && exited,
      `${exit}; ${deviations.length ? `custom run, not C4 acceptance: ${deviations.join("; ")}${v ? `; its own checks: ${v.result}` : ""}` : v ? `${v.result}: ${v.reason}` : "no verdict"}`);
    if (v) measure("measured limits, declared emits/s by consumers per emit", Object.entries(v.limits).map(([f, r]) => `${f} → ${r ?? "none"}`).join(", "));
    if (v?.soakConfirmed) measure("soak-confirmed", `${v.soakConfirmed.fanOut} consumers at ${v.soakConfirmed.rate}/s`);
    if (report.overload) {
      check("overload (32 consumers at 200/s): bounded, nothing unauthorized, recovers", report.overload.passed === true,
        report.overload.checks.filter((c) => c.ok === false).map((c) => `${c.name}: ${c.detail}`).join("; ") || "every check passed");
      for (const n of report.overload.notes ?? []) measure("overload", n);
    }
    if (report.probe) {
      const p = report.probe;
      measure("main thread per execution: total, execution_history write (FULL), isolate lifecycle", `${p.execution.mainThreadMsPerOp.toFixed(2)}, ${p.history.full.mainThreadMsPerOp.toFixed(2)}, ${p.isolate.mainThreadMsPerOp.toFixed(2)}`, "ms");
    }
    for (const e of [...report.screened, ...report.soaks.map((x) => ({ ...x, soak: true }))].filter((x) => x.status !== "not-run")) {
      measure(`${e.soak ? "soak" : "screen"} fan-out ${e.fanOut} at ${e.rate}/s: ${e.status}; loop p50/p99/max ms; window p99s`, `${e.summary.loopDelayMs}; ${e.summary.windowP99Ms}`);
    }
    for (const [name, s] of Object.entries(report.scenarios)) {
      check(`event scenario: ${name}`, s.checks.every((c) => c.ok !== false), s.checks.filter((c) => c.ok === false).map((c) => `${c.name}: ${c.detail}`).join("; ") || "every check passed");
    }
  }
  run.removeContainer(broker);
  measure("event load duration", ((Date.now() - started) / 60_000).toFixed(1), "min");
}

function drill() {
  begin("H5 drill on the ARM64 image");
  const started = Date.now();
  const result = spawnSync(process.execPath, [path.join(ROOT, "scripts/h5/adverse-drill.mjs"), "--no-build"], {
    cwd: ROOT, encoding: "utf8", timeout: 5_400_000, env: { ...process.env, H5_DRILL_IMAGE: IMAGE, H5_DRILL_PLATFORM: EMULATE ? PLATFORM : "" },
  });
  const output = `${result.stdout ?? ""}${result.stderr ?? ""}`;
  fs.writeFileSync(path.join(OUT, "drill.txt"), output);
  const summary = output.match(/(\d+)\/(\d+) checks passed/);
  check("the H5 drill passes", result.status === 0, summary ? summary[0] : output.slice(-300));
  for (const line of output.split("\n").filter((l) => l.startsWith("FAIL"))) check(`drill: ${line.slice(6, 160)}`, false);
  measure("drill duration", ((Date.now() - started) / 60_000).toFixed(1), "min");
}

function offline() {
  begin("offline checks");
  stopInstallation(B);
  const verify = cli(["verify", "--db", "/app/data/aeolus.db"]);
  check("aeolus-secrets verify: the database is bound to its keyring", verify.ok, verify.out.split("\n")[0]);
  const access = cli(["access-status", "--db", "/app/data/aeolus.db"]);
  check("aeolus-secrets access-status: not suspended", access.ok && !/SUSPENDED/.test(access.out), access.out.split("\n")[0]);
  const du = volumeShell([[VOL.bData, "/d"], [VOL.bSecrets, "/s"]], "du -sk /d /s").trim().split("\n").map((l) => l.split(/\s+/)[0]);
  measure("database volume after the run", (Number(du[0]) / 1024).toFixed(1), "MiB");
  measure("secrets volume after the run", (Number(du[1]) / 1024).toFixed(2), "MiB");
}

function credentialScan() {
  begin("credential safety");
  for (const container of run.owned().filter((r) => r.kind === "container").map((r) => r.name)) saveLogs(container);
  fs.writeFileSync(path.join(OUT, "responses.json"), JSON.stringify(responses, null, 1));
  const scanned = fs.readdirSync(OUT).filter((f) => f !== "drill.txt" && f !== "suites.txt").map((f) => path.join(OUT, f)).filter((f) => fs.statSync(f).isFile());
  const scan = scanPaths([...scanned, path.join(OUT, "event-load")]);
  check("no API key in container logs, responses or CLI output", scan.findings.length === 0, `${scan.scanned} files ${scan.findings.join("; ")}`);
  const leaks = [];
  for (const file of scanned) {
    const text = fs.readFileSync(file, "latin1");
    const count = [...secrets].filter((value) => value.length >= 16 && text.includes(value)).length;
    if (count) leaks.push(`${path.basename(file)}: ${count}`);
  }
  check("no password or token in any artifact", leaks.length === 0, leaks.join("; "));
}

function report(hardware) {
  const failed = results.filter((r) => !r.ok);
  const label = { "raspberry-pi": "Verified on Raspberry Pi hardware", "arm64-linux": "Verified on an ARM64 Linux host (not a Raspberry Pi)", "arm64-emulated": "Verified in emulated linux/arm64 containers (QEMU), not on ARM64 hardware" }[environment] ?? "Environment not identified";
  const lines = [
    "# H6 ARM64 / Raspberry Pi validation", "",
    `Run ${run.runId}, ${new Date().toISOString()}, commit ${spawnSync("git", ["rev-parse", "--short", "HEAD"], { cwd: ROOT, encoding: "utf8" }).stdout.trim()}.`, "",
    `**${label}.** ${results.length} checks, ${failed.length} failed.`, "",
    "## Hardware", "", "```json", JSON.stringify(hardware ?? {}, null, 2), "```", "",
    "## Checks", "", "| Section | Check | Result | Detail |", "|---|---|---|---|",
    ...results.map((r) => `| ${r.section} | ${r.name} | ${r.ok ? "pass" : "**FAIL**"} | ${r.detail.replace(/\|/g, "/").replace(/\n/g, " ")} |`),
    "", "## Measurements", "", "| Section | Measurement | Value |", "|---|---|---|",
    ...measurements.map((m) => `| ${m.section} | ${m.name} | ${m.value}${m.unit ? ` ${m.unit}` : ""} |`), "",
  ];
  fs.writeFileSync(path.join(OUT, "report.md"), lines.join("\n"));
  fs.writeFileSync(path.join(OUT, "results.json"), JSON.stringify({ runId: run.runId, environment, hardware, results, measurements }, null, 2));
  console.log(`\n${label}. ${results.length - failed.length}/${results.length} checks passed. Report: ${path.relative(ROOT, path.join(OUT, "report.md"))}`);
  return failed.length === 0;
}

let ok = false;
let hardware = null;
try {
  hardware = preflight();
  buildImages();
  nativeSmoke();
  if (!flag("--skip-package-compile")) packageCompile();
  const admin = { username: "h6-admin", password: secret(`h6-${randomBytes(12).toString("hex")}`) };
  await installation(admin);
  const { token } = await functional(admin);
  await projectApi(token);
  await remote(token);
  if (!flag("--skip-suites")) suites();
  if (!flag("--skip-event-load")) eventLoad();
  offline();
  credentialScan();
  if (!flag("--skip-drill")) drill();
} catch (error) {
  console.error(`\nThe validation stopped: ${error instanceof Error ? error.message : error}`);
  check("the validation ran to completion", false, error instanceof Error ? error.message : String(error));
} finally {
  const keep = flag("--keep");
  if (!keep) for (const container of [FRONTEND, A, B]) { try { stopInstallation(container); } catch { /* gone */ } }
  const { kept, failed } = run.cleanup({ keep });
  if (kept.length) console.log(`Kept (--keep): ${kept.join(", ")} (label ${run.label}).`);
  if (failed.length) console.error(`Could not remove: ${failed.join(", ")}`);
  ok = report(hardware) && failed.length === 0;
}
process.exit(ok ? 0 : 1);
