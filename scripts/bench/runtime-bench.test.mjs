import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { compare, measure, summarize } from "./measurements.mjs";

test("nearest rank retains outliers and excludes warmup samples", async () => {
  const samples = Array.from({ length: 100 }, (_, i) => 100 - i);
  assert.deepEqual(summarize(samples), { count: 100, p50: 50, p95: 95, p99: 99 });
  assert.throws(() => summarize([]));
  assert.throws(() => summarize([1, Number.NaN]));
  let checked = 0;
  const measured = await measure(10, i => i, value => assert.equal(value, checked++));
  assert.equal(checked, 15);
  assert.equal(measured.count, 10);
});

test("compare only like-for-like samples and report the direction of change", () => {
  const previous = {
    schema: 1, platform: { node: "v24" },
    timings: { run: { count: 100, p50: 2, p95: 5, p99: 10 } },
  };
  const after = { ...previous, timings: { run: { count: 100, p50: 1, p95: 5, p99: 12 } } };
  assert.deepEqual(compare(previous, after), { run: { p50: -50, p95: 0, p99: 20 } });
  for (const change of [{ schema: 2 }, { platform: { node: "v25" } }, { timings: {} }]) {
    assert.throws(() => compare({ ...previous, ...change }, after));
  }
  for (const change of [{ count: 99 }, { p50: 0 }, { p99: -1 }]) {
    const run = { ...previous.timings.run, ...change };
    assert.throws(() => compare({ ...previous, timings: { run } }, after));
  }
});

test("all workloads use disposable data even with existing installation settings", t => {
  const dir = mkdtempSync(join(tmpdir(), "aeolus-bench-test-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const db = join(dir, "existing.db");
  const keyring = join(dir, "existing.keyring");
  const temp = join(dir, "temp");
  mkdirSync(temp);
  for (const path of [db, keyring]) writeFileSync(path, "leave intact");
  const stdout = execFileSync(process.execPath, [
    "--no-node-snapshot", "--import", "tsx", "scripts/bench/runtime-bench.mjs", "--samples", "10",
  ], {
    cwd: new URL("../../", import.meta.url), encoding: "utf8", timeout: 30000,
    env: { ...process.env, DB_PATH: db, AEOLUS_KEYRING_FILE: keyring, AEOLUS_SECRETS_DIR: dir, TMPDIR: temp },
  });
  const report = JSON.parse(stdout);
  assert.equal(report.schema, 1);
  assert.deepEqual(Object.keys(report.timings).sort(), [
    "dispatch", "historyRead", "historyWrite", "inventory100", "inventory1000", "inventory500",
    "logicRun", "websocket1", "websocket20", "websocket5",
  ]);
  for (const row of Object.values(report.timings)) {
    assert.equal(row.count, 10);
    assert.ok(0 <= row.p50 && row.p50 <= row.p95 && row.p95 <= row.p99);
  }
  assert.deepEqual(readdirSync(dir).sort(), ["existing.db", "existing.keyring", "temp"]);
  assert.ok(!readdirSync(temp).some(name => name.startsWith("aeolus-runtime-")));
  for (const path of [db, keyring]) assert.equal(readFileSync(path, "utf8"), "leave intact");
});
