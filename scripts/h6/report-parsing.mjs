// scripts/h6/report-parsing.mjs — parse what the H6 validation reads from child tools:
// Vitest's text summary and JSON report, and `docker stats` memory readings.
//
// Also a small CLI, to re-check a saved run without repeating it:
//
//   node scripts/h6/report-parsing.mjs test-results/h6/<run id>/suites.txt [suites.json]

/** Remove ANSI escape sequences (colours, cursor movement). Vitest colours its output when it decides to. */
export function stripAnsi(text) {
  return text.replace(/\u001b\[[0-9;?]*[ -/]*[@-~]/g, "").replace(/\u001b[@-Z\\-_]/g, "");
}

/** "1 failed | 72 passed | 1 skipped (74)" → counts. Null when it is not a count line. */
export function parseCounts(segment) {
  const total = segment.match(/\((\d+)\)\s*$/);
  if (!total) return null;
  const counts = { passed: 0, failed: 0, skipped: 0, todo: 0, total: Number(total[1]) };
  for (const [, n, kind] of segment.matchAll(/(\d+)\s+(passed|failed|skipped|todo)/g)) counts[kind] = Number(n);
  return counts;
}

/**
 * The last Vitest run summary in `text`, ANSI or not: Test Files and Tests counts and the
 * duration in seconds. A field is null when the summary does not contain it.
 */
export function parseVitestSummary(text) {
  const lines = stripAnsi(text).split(/\r?\n/);
  const last = (label) => {
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const match = lines[i].match(new RegExp(`^\\s*${label}\\s+(.+)$`));
      if (match) return match[1].trim();
    }
    return null;
  };
  const files = last("Test Files");
  const tests = last("Tests");
  const duration = last("Duration");
  const seconds = duration?.match(/^([\d.]+)(ms|s|m)\b/);
  return {
    files: files ? parseCounts(files) : null,
    tests: tests ? parseCounts(tests) : null,
    durationSeconds: seconds ? Number(seconds[1]) / (seconds[2] === "ms" ? 1000 : 1) * (seconds[2] === "m" ? 60 : 1) : null,
    failing: lines.map((line) => line.match(/^\s*FAIL\s+(\S+ > .+)$/)?.[1]?.trim()).filter(Boolean),
  };
}

/**
 * Whether a Vitest child process passed: it exited 0 AND its summary shows no failed
 * file or test. Either alone is not enough (a crash can leave no summary; a summary can
 * be parsed from earlier output).
 */
export function suiteVerdict({ status, signal = null, text }) {
  const summary = parseVitestSummary(text);
  const counts = (c) => (c ? `${c.passed} passed${c.failed ? `, ${c.failed} failed` : ""}${c.skipped ? `, ${c.skipped} skipped` : ""} of ${c.total}` : "no summary");
  const parts = [
    `exit ${status ?? "none"}${signal ? ` (${signal})` : ""}`,
    `files: ${counts(summary.files)}`,
    `tests: ${counts(summary.tests)}`,
    ...(summary.durationSeconds !== null ? [`${summary.durationSeconds} s`] : []),
    ...(summary.failing.length ? [`failing: ${summary.failing.join(" | ")}`] : []),
  ];
  const ok = status === 0 && summary.files !== null && summary.tests !== null && summary.files.failed === 0 && summary.tests.failed === 0;
  return { ok, summary, detail: parts.join("; ") };
}

/**
 * Per-file results for the named test files from Vitest's JSON report: how many tests
 * passed, failed and were skipped, and which. A file absent from the report is "missing".
 */
export function fileResults(report, files) {
  return files.map((file) => {
    const result = report?.testResults?.find((r) => r.name.replace(/\\/g, "/").endsWith(file));
    if (!result) return { file, missing: true, passed: 0, failed: 0, skipped: 0, skippedTests: [] };
    const tally = { passed: 0, failed: 0, skipped: 0 };
    const skippedTests = [];
    for (const test of result.assertionResults ?? []) {
      if (test.status === "passed") tally.passed += 1;
      else if (test.status === "failed") tally.failed += 1;
      else { tally.skipped += 1; skippedTests.push(test.fullName ?? test.title); }
    }
    return { file, missing: false, ...tally, skippedTests };
  });
}

/** Every skipped test in a Vitest JSON report, as "file > full name". */
export function skippedTests(report) {
  return (report?.testResults ?? []).flatMap((r) => (r.assertionResults ?? [])
    .filter((t) => t.status !== "passed" && t.status !== "failed")
    .map((t) => `${r.name.replace(/\\/g, "/").replace(/^.*\/src\//, "")} > ${t.fullName ?? t.title}`));
}

const UNIT = { b: 1 / 2 ** 20, kib: 1 / 1024, mib: 1, gib: 1024, kb: 1000 / 2 ** 20, mb: 1e6 / 2 ** 20, gb: 1e9 / 2 ** 20 };
function toMiB(value) {
  const match = value.trim().match(/^([\d.]+)\s*([KMG]i?B|B)$/i);
  if (!match) return null;
  return Number(match[1]) * UNIT[match[2].toLowerCase()];
}

/**
 * `docker stats` MemUsage ("245.7MiB / 15.19GiB") → MiB used, or null when Docker
 * cannot account memory. Without the kernel's memory cgroup (the Raspberry Pi kernel
 * default) it reports "0B / 0B", which is "unavailable", not zero.
 */
export function parseMemUsage(memUsage) {
  const [used, limit] = String(memUsage ?? "").split("/");
  const usedMiB = used === undefined ? null : toMiB(used);
  const limitMiB = limit === undefined ? null : toMiB(limit);
  if (usedMiB === null || limitMiB === null || limitMiB === 0) return null;
  return usedMiB;
}

/** VmRSS from /proc/<pid>/status text, in MiB, or null. */
export function parseVmRss(status) {
  const match = String(status ?? "").match(/^VmRSS:\s+(\d+)\s+kB/m);
  return match ? Number(match[1]) / 1024 : null;
}

// ─── CLI ─────────────────────────────────────────────────────────────────────

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("report-parsing.mjs")) {
  const fs = await import("node:fs");
  const [textFile, jsonFile] = process.argv.slice(2);
  if (!textFile) {
    console.error("usage: node scripts/h6/report-parsing.mjs <suites.txt> [suites.json]");
    process.exit(2);
  }
  const summary = parseVitestSummary(fs.readFileSync(textFile, "utf8"));
  console.log(JSON.stringify(summary, null, 2));
  if (jsonFile && fs.existsSync(jsonFile)) {
    const report = JSON.parse(fs.readFileSync(jsonFile, "utf8"));
    console.log("skipped:", skippedTests(report));
  }
  console.log("The exit status is not in a saved text summary; a live run checks it.");
}
