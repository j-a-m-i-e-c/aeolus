// Exercise production paths with generated data and no broker or hardware.
// Run from a source checkout with node --no-node-snapshot --import tsx.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { cpus, platform, tmpdir } from "node:os";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { compare } from "./measurements.mjs";

const { values } = parseArgs({ options: {
  samples: { type: "string", default: "100" },
  baseline: { type: "string" },
} });
const samples = Number(values.samples);
assert.ok(Number.isInteger(samples) && samples >= 10 && samples <= 1000, "Use 10 to 1000 samples");
const baseline = values.baseline === undefined ? undefined : JSON.parse(readFileSync(values.baseline, "utf8"));
const version = name => JSON.parse(readFileSync(new URL(`../../node_modules/${name}/package.json`, import.meta.url), "utf8")).version;
const report = {
  schema: 1,
  platform: {
    os: platform(), arch: process.arch, cpu: cpus()[0]?.model, cores: cpus().length,
    node: process.version, sqliteDriver: version("better-sqlite3"), isolatedVm: version("isolated-vm"),
  },
  timings: {},
};

const checkout = process.cwd();
const root = mkdtempSync(join(tmpdir(), "aeolus-runtime-"));
try {
  // Load application modules only after moving away from the checkout's .env.
  process.chdir(root);
  const dbPath = join(root, "data", "bench.db");
  Object.assign(process.env, {
    DB_PATH: dbPath, LOG_LEVEL: "silent", JWT_SECRET: randomBytes(48).toString("hex"),
    AEOLUS_SECRETS_DIR: join(root, "secrets"), AEOLUS_KEYRING_FILE: "",
  });
  const { config } = await import("../../src/config.ts");
  assert.equal(config.dbPath, dbPath, "Refusing to run outside the temporary installation");
  const { getDatabase, closeDatabase } = await import("../../src/db/database.ts");
  try {
    const { runWorkloads } = await import("./runtime-workloads.mjs");
    await runWorkloads(getDatabase(), samples, report.timings);
  } finally {
    closeDatabase();
  }
} finally {
  process.chdir(checkout);
  rmSync(root, { recursive: true, force: true });
}
if (baseline !== undefined) report.changePercent = compare(baseline, report);
process.stdout.write(JSON.stringify(report, null, 2) + "\n");
