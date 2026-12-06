// scripts/h6/native-smoke.mjs — native dependency and SQLite durability checks, run
// INSIDE the backend image (scripts/h6/pi-validation.mjs mounts it read-only):
//
//   docker run --rm --network none -v "$PWD/scripts/h6:/h6:ro" --entrypoint node <image> /h6/native-smoke.mjs
//
// Prints one JSON object: the runtime, and each check with ok, detail and timing. Uses
// only the image's own node_modules and a temporary directory; touches no volume.
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createRequire } from "node:module";

const require = createRequire("/app/package.json");
const checks = [];
function check(name, fn) {
  const started = process.hrtime.bigint();
  try {
    const detail = fn();
    checks.push({ name, ok: true, detail: String(detail ?? ""), ms: Number(process.hrtime.bigint() - started) / 1e6 });
  } catch (error) {
    checks.push({ name, ok: false, detail: error instanceof Error ? error.message : String(error), ms: Number(process.hrtime.bigint() - started) / 1e6 });
  }
}
const assert = (condition, message) => { if (!condition) throw new Error(message); };

// A child mode: commit rows one transaction at a time, then die without any clean-up.
if (process.argv[2] === "--commit-then-kill") {
  const Database = require("better-sqlite3");
  const db = new Database(process.argv[3]);
  db.pragma("journal_mode = WAL");
  db.pragma("synchronous = FULL");
  const insert = db.prepare("INSERT INTO rows (n) VALUES (?)");
  for (let n = 1; n <= 200; n += 1) insert.run(n);
  process.stdout.write("committed 200\n");
  process.kill(process.pid, "SIGKILL");
}

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aeolus-h6-"));

check("runtime architecture", () => {
  assert(process.arch === "arm64", `process.arch is ${process.arch}, not arm64`);
  return `${process.platform}/${process.arch}, Node ${process.versions.node}, V8 ${process.versions.v8}`;
});

check("isolated-vm loads and runs code", () => {
  const ivm = require("isolated-vm");
  const isolate = new ivm.Isolate({ memoryLimit: 32 });
  const context = isolate.createContextSync();
  const value = context.evalSync("[1, 2, 3].map((n) => n * 2).join(',')");
  isolate.dispose();
  assert(value === "2,4,6", `unexpected result ${value}`);
  return `isolated-vm ${require("isolated-vm/package.json").version}`;
});

check("isolated-vm ends an endless loop at its timeout", () => {
  const ivm = require("isolated-vm");
  const isolate = new ivm.Isolate({ memoryLimit: 32 });
  const context = isolate.createContextSync();
  const started = Date.now();
  let message = "";
  try { context.evalSync("while (true) {}", { timeout: 250 }); } catch (error) { message = error.message; }
  const elapsed = Date.now() - started;
  isolate.dispose();
  assert(/timed out/i.test(message), `no timeout error (${message || "none"})`);
  assert(elapsed < 5000, `took ${elapsed} ms`);
  return `ended after ${elapsed} ms`;
});

check("isolated-vm ends an isolate at its memory limit, and the host survives", () => {
  const ivm = require("isolated-vm");
  const isolate = new ivm.Isolate({ memoryLimit: 16 });
  const context = isolate.createContextSync();
  let message = "";
  try { context.evalSync("const all = []; while (true) all.push(new Array(100000).fill(1));", { timeout: 20_000 }); } catch (error) { message = error.message; }
  assert(isolate.isDisposed, "the isolate was not disposed");
  assert(/memory/i.test(message), `unexpected error: ${message}`);
  const fresh = new ivm.Isolate({ memoryLimit: 16 });
  const ok = fresh.createContextSync().evalSync("40 + 2");
  fresh.dispose();
  assert(ok === 42, "a fresh isolate did not run");
  return message.slice(0, 80);
});

check("better-sqlite3 runs WAL with synchronous=FULL", () => {
  const Database = require("better-sqlite3");
  const file = path.join(tmp, "pragmas.db");
  const db = new Database(file);
  const mode = db.pragma("journal_mode = WAL", { simple: true });
  db.pragma("synchronous = FULL");
  const sync = db.pragma("synchronous", { simple: true });
  db.exec("CREATE TABLE t (v TEXT)");
  db.prepare("INSERT INTO t (v) VALUES (?)").run("x");
  const walExists = fs.existsSync(`${file}-wal`);
  db.close();
  assert(mode === "wal", `journal_mode ${mode}`);
  assert(sync === 2, `synchronous ${sync} (2 = FULL)`);
  assert(walExists, "no -wal file while open");
  return `better-sqlite3 ${require("better-sqlite3/package.json").version}, SQLite ${new Database(":memory:").prepare("select sqlite_version() v").get().v}`;
});

check("committed rows survive a SIGKILL of the writing process", () => {
  const Database = require("better-sqlite3");
  const file = path.join(tmp, "durable.db");
  const setup = new Database(file);
  setup.pragma("journal_mode = WAL");
  setup.exec("CREATE TABLE rows (n INTEGER NOT NULL)");
  setup.close();
  const child = spawnSync(process.execPath, [new URL(import.meta.url).pathname, "--commit-then-kill", file], { encoding: "utf8", timeout: 60_000 });
  assert(child.signal === "SIGKILL", `child ended with ${child.signal ?? child.status}`);
  assert(child.stdout.includes("committed 200"), "the child did not report its commits");
  assert(fs.existsSync(`${file}-wal`), "no -wal file was left behind by the killed writer");
  const db = new Database(file);
  const count = db.prepare("SELECT count(*) AS c FROM rows").get().c;
  const integrity = db.pragma("integrity_check", { simple: true });
  db.close();
  assert(count === 200, `${count} of 200 committed rows after recovery`);
  assert(integrity === "ok", `integrity_check: ${integrity}`);
  return "200 of 200 rows, integrity ok";
});

check("bcrypt (password hashing) native binding works", () => {
  const bcrypt = require("bcrypt");
  const started = Date.now();
  const hash = bcrypt.hashSync("h6-check", 10);
  const ms = Date.now() - started;
  assert(bcrypt.compareSync("h6-check", hash) && !bcrypt.compareSync("other", hash), "bcrypt compare failed");
  return `cost 10 hash in ${ms} ms`;
});

check("esbuild (automation TypeScript compilation) binary works", () => {
  const esbuild = require("esbuild");
  const out = esbuild.transformSync("const n: number = 2; export default n * 21;", { loader: "ts", format: "esm" }).code;
  assert(out.includes("n * 21"), "unexpected esbuild output");
  return `esbuild ${esbuild.version}`;
});

fs.rmSync(tmp, { recursive: true, force: true });
process.stdout.write(`${JSON.stringify({ arch: process.arch, node: process.versions.node, cpus: os.cpus().length, checks })}\n`);
process.exit(checks.every((c) => c.ok) ? 0 : 1);
