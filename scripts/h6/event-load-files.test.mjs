// scripts/h6/event-load-files.test.mjs — what event-load.mjs may create and remove, and the
// options it refuses before touching anything (npm run test:h5-harness).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createScratch, optionErrors, prepareOut, removeScratch, SCRATCH_PREFIX } from "./event-load-files.mjs";

const SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), "event-load.mjs");
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "aeolus-event-load-files-"));
const sentinel = (dir) => {
  const file = path.join(dir, "unrelated.txt");
  fs.writeFileSync(file, "keep me");
  fs.mkdirSync(path.join(dir, "sites"));
  fs.writeFileSync(path.join(dir, "sites", "also-unrelated.txt"), "keep me too");
  return file;
};
const intact = (dir) => fs.readFileSync(path.join(dir, "unrelated.txt"), "utf8") === "keep me"
  && fs.readFileSync(path.join(dir, "sites", "also-unrelated.txt"), "utf8") === "keep me too";

test("optionErrors: an unknown --only, a bad number or an empty list is refused", () => {
  assert.deepEqual(optionErrors({}), []);
  assert.deepEqual(optionErrors({ only: "screen", numbers: { "--soak-seconds": [600, 1] }, lists: { "--rates": [1, 2] } }), []);
  assert.match(optionErrors({ only: "bogus" })[0], /--only bogus: expected one of probe, screen, overload, scenarios/);
  assert.match(optionErrors({ only: "overload", benchmark: true })[0], /does not apply to --benchmark/);
  assert.match(optionErrors({ numbers: { "--soak-seconds": [Number("x"), 1] } })[0], /is not a number/);
  assert.match(optionErrors({ numbers: { "--fail-windows": [0, 1] } })[0], /--fail-windows 0: must be a number of at least 1/);
  assert.match(optionErrors({ lists: { "--fanouts": [] } })[0], /--fanouts: expected a comma-separated list/);
});

test("prepareOut: creates a new directory, accepts an empty one, refuses a non-empty one and changes nothing in it", () => {
  const root = tmp();
  try {
    assert.deepEqual(prepareOut(path.join(root, "new")), { created: true });
    assert.deepEqual(prepareOut(path.join(root, "new")), { created: false });
    const used = path.join(root, "used");
    fs.mkdirSync(used);
    sentinel(used);
    assert.throws(() => prepareOut(used), /is not empty \(sites, unrelated\.txt\); choose a new directory/);
    assert.ok(intact(used));
    fs.writeFileSync(path.join(root, "file"), "x");
    assert.throws(() => prepareOut(path.join(root, "file")), /not a directory/);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("removeScratch: removes only this run's scratch directory, never results or other paths", () => {
  const root = tmp();
  try {
    const out = path.join(root, "out");
    prepareOut(out);
    const scratch = createScratch(out);
    assert.ok(path.basename(scratch).startsWith(SCRATCH_PREFIX));
    fs.mkdirSync(path.join(scratch, "screen-f1-r1", "data"), { recursive: true });
    fs.writeFileSync(path.join(scratch, "screen-f1-r1", "data", "aeolus.db"), "db");
    // Written by the run beside its scratch directory: results, and a file with an unrelated name.
    fs.writeFileSync(path.join(out, "event-load.json"), "{}");
    sentinel(out);
    removeScratch(out, scratch);
    assert.equal(fs.existsSync(scratch), false);
    assert.ok(intact(out));
    assert.equal(fs.readFileSync(path.join(out, "event-load.json"), "utf8"), "{}");
    assert.throws(() => removeScratch(out, path.join(out, "sites")), /not this run's scratch directory/);
    assert.throws(() => removeScratch(out, out), /not this run's scratch directory/);
    assert.throws(() => removeScratch(path.join(root, "other"), createScratch(out)), /not this run's scratch directory/);
    assert.ok(intact(out));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test("event-load.mjs: an invalid option or a non-empty --out stops before anything is started, created or removed", () => {
  const root = tmp();
  try {
    const fresh = path.join(root, "never-created");
    const bad = spawnSync(process.execPath, [SCRIPT, "--only", "bogus", "--out", fresh], { encoding: "utf8", timeout: 30_000 });
    assert.equal(bad.status, 2, bad.stderr);
    assert.match(bad.stderr, /--only bogus: expected one of probe, screen, overload, scenarios\. Nothing was started\./);
    assert.equal(fs.existsSync(fresh), false);
    const nan = spawnSync(process.execPath, [SCRIPT, "--soak-seconds", "ten", "--out", fresh], { encoding: "utf8", timeout: 30_000 });
    assert.equal(nan.status, 2);
    assert.match(nan.stderr, /--soak-seconds is not a number/);
    assert.equal(fs.existsSync(fresh), false);
    const used = path.join(root, "used");
    fs.mkdirSync(used);
    sentinel(used);
    const refused = spawnSync(process.execPath, [SCRIPT, "--only", "probe", "--out", used], { encoding: "utf8", timeout: 30_000 });
    assert.equal(refused.status, 2, refused.stderr);
    assert.match(refused.stderr, /is not empty/);
    assert.ok(intact(used));
    assert.deepEqual(fs.readdirSync(used).sort(), ["sites", "unrelated.txt"]);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
