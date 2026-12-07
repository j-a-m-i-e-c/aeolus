// scripts/h6/report-parsing.test.mjs — the H6 report reads child-tool output correctly.
import assert from "node:assert/strict";
import fs from "node:fs";
import { describe, it } from "node:test";
import { fileResults, parseMemUsage, parseVitestSummary, parseVmRss, skippedTests, stripAnsi, suiteVerdict } from "./report-parsing.mjs";

const fixture = (name) => fs.readFileSync(new URL(`./fixtures/${name}`, import.meta.url), "utf8");
/** The Pi 5 run's summary, in Vitest 5's coloured format. */
const PI5 = fixture("pi5-suites-summary.txt");
/** A real capture of Vitest 5.0.1's coloured summary. */
const CAPTURED = fixture("vitest-5-ansi-summary.txt");
/** The emulated ARM64 run's summary, uncoloured, with failures. */
const EMULATED = [
  " FAIL  __integration__/project-api-resilience.integration.test.ts > a handler that never finishes > is ended at the deadline",
  "AssertionError: /spin: expected 1690 to be less than 1000",
  " Test Files  1 failed | 72 passed | 1 skipped (74)",
  "      Tests  2 failed | 1350 passed | 13 skipped (1365)",
  "   Duration  1149.34s (tests 85%, import 7%, setup 5%, transform 2%, worker 1%)",
].join("\n");

describe("Vitest summary", () => {
  it("the fixtures really are coloured", () => {
    assert.ok(PI5.includes("\u001b[") && CAPTURED.includes("\u001b["));
  });

  it("the parser used for the Pi run found no summary in coloured output (the reporting defect)", () => {
    const old = [...PI5.matchAll(/^\s*Test Files\s+(.+)$/gm)].at(-1)?.[1];
    assert.equal(old, undefined);
  });

  it("reads the Pi 5 run's coloured summary", () => {
    assert.deepEqual(parseVitestSummary(PI5), {
      files: { passed: 74, failed: 0, skipped: 0, todo: 0, total: 74 },
      tests: { passed: 1364, failed: 0, skipped: 1, todo: 0, total: 1365 },
      durationSeconds: 244.92,
      failing: [],
    });
  });

  it("reads a real Vitest 5 capture", () => {
    const summary = parseVitestSummary(CAPTURED);
    assert.deepEqual(summary.files, { passed: 3, failed: 0, skipped: 0, todo: 0, total: 3 });
    assert.deepEqual(summary.tests, { passed: 35, failed: 0, skipped: 2, todo: 0, total: 37 });
    assert.equal(summary.durationSeconds, 1.21);
  });

  it("reads failures and the failing test names from uncoloured output", () => {
    const summary = parseVitestSummary(EMULATED);
    assert.deepEqual(summary.files, { passed: 72, failed: 1, skipped: 1, todo: 0, total: 74 });
    assert.deepEqual(summary.tests, { passed: 1350, failed: 2, skipped: 13, todo: 0, total: 1365 });
    assert.equal(summary.failing.length, 1);
  });

  it("strips colour without touching the text", () => {
    assert.equal(stripAnsi("\u001b[2m Test Files \u001b[22m \u001b[1m\u001b[32m74 passed\u001b[39m"), " Test Files  74 passed");
  });
});

describe("suite verdict", () => {
  it("passes the Pi 5 run when the process exited 0", () => {
    const verdict = suiteVerdict({ status: 0, text: PI5 });
    assert.equal(verdict.ok, true);
    assert.equal(verdict.detail, "exit 0; files: 74 passed of 74; tests: 1364 passed, 1 skipped of 1365; 244.92 s");
  });

  it("fails on a non-zero exit even when the summary looks clean", () => {
    assert.equal(suiteVerdict({ status: 1, text: PI5 }).ok, false);
    assert.equal(suiteVerdict({ status: null, signal: "SIGKILL", text: PI5 }).ok, false);
  });

  it("fails on a clean exit with no summary, and on reported failures", () => {
    assert.equal(suiteVerdict({ status: 0, text: "npm ERR! something" }).ok, false);
    const failed = suiteVerdict({ status: 1, text: EMULATED });
    assert.equal(failed.ok, false);
    assert.match(failed.detail, /2 failed/);
    assert.match(failed.detail, /failing: __integration__\/project-api-resilience/);
  });
});

describe("Vitest JSON report", () => {
  const report = {
    testResults: [
      { name: "/home/pi/aeolus-h6/src/__integration__/mqtt-broker-provisioning.integration.test.ts", assertionResults: Array.from({ length: 11 }, (_, i) => ({ status: "passed", fullName: `broker ${i}` })) },
      { name: "/home/pi/aeolus-h6/src/secrets/keyring.test.ts", assertionResults: [{ status: "passed", fullName: "a" }, { status: "skipped", fullName: "permissions (Windows development) does not claim to have checked permissions" }] },
      { name: "C:\\repo\\src\\__integration__\\dashboard-rollback.integration.test.ts", assertionResults: [{ status: "pending", fullName: "broker refuses a revoked credential" }] },
    ],
  };

  it("reports per-file results for the real-broker suites", () => {
    assert.deepEqual(fileResults(report, ["__integration__/mqtt-broker-provisioning.integration.test.ts", "__integration__/absent.test.ts"]), [
      { file: "__integration__/mqtt-broker-provisioning.integration.test.ts", missing: false, passed: 11, failed: 0, skipped: 0, skippedTests: [] },
      { file: "__integration__/absent.test.ts", missing: true, passed: 0, failed: 0, skipped: 0, skippedTests: [] },
    ]);
    assert.equal(fileResults(report, ["__integration__/dashboard-rollback.integration.test.ts"])[0].skipped, 1);
  });

  it("names every skipped test", () => {
    assert.deepEqual(skippedTests(report), [
      "secrets/keyring.test.ts > permissions (Windows development) does not claim to have checked permissions",
      "__integration__/dashboard-rollback.integration.test.ts > broker refuses a revoked credential",
    ]);
  });
});

describe("docker stats memory", () => {
  it("reads real readings in every unit Docker prints", () => {
    assert.equal(parseMemUsage("245.7MiB / 15.19GiB"), 245.7);
    assert.equal(parseMemUsage("1.5GiB / 15.19GiB"), 1536);
    assert.equal(parseMemUsage("512KiB / 1GiB"), 0.5);
    assert.ok(Math.abs(parseMemUsage("100MB / 2GB") - 95.367) < 0.01);
  });

  it("treats 0B / 0B (no memory cgroup) and garbage as unavailable, never as zero", () => {
    assert.equal(parseMemUsage("0B / 0B"), null);
    assert.equal(parseMemUsage("--"), null);
    assert.equal(parseMemUsage(""), null);
    assert.equal(parseMemUsage(undefined), null);
  });

  it("reads VmRSS from /proc status", () => {
    assert.equal(parseVmRss("Name:\tnode\nVmRSS:\t  251904 kB\n"), 246);
    assert.equal(parseVmRss("Name:\tnode\n"), null);
  });
});
