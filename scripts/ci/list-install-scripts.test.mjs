import assert from "node:assert/strict";
import test from "node:test";
import { checkInstallScripts } from "./list-install-scripts.mjs";

const path = "node_modules/better-sqlite3";
const packages = { [path]: { version: "13.2.0" } };
const policy = { "better-sqlite3@13.2.0": false };
const check = (entries, decisions) => checkInstallScripts("package-lock.json", entries, decisions);

test("the SQLite prebuild requires an exact denial even without an installer flag", () => {
  check(packages, policy);
  for (const decisions of [{}, { "better-sqlite3@13.2.0": true }, { "better-sqlite3": false }]) {
    assert.throws(() => check(packages, decisions), /SQLite prebuild/);
  }
  assert.throws(() => check({}, policy), /SQLite prebuild/);
  assert.throws(() => check({ [path]: { version: "13.2.1" } }, policy), /SQLite prebuild/);
  assert.throws(() => check({ [path]: { ...packages[path], hasInstallScript: true } }, policy), /SQLite prebuild/);
});

test("the denial cannot cover other packages, optional hooks or stale permissions", () => {
  const nested = { ...packages, "node_modules/helper/node_modules/tool": {
    version: "1.2.3", hasInstallScript: true, optional: true, os: ["darwin"],
  } };
  check(nested, { ...policy, "tool@1.2.3": true });
  assert.throws(() => check(nested, policy), /Unapproved/);
  assert.throws(() => check(packages, { ...policy, "tool@1.2.3": true }), /Unexpected/);
  assert.throws(() => checkInstallScripts("frontend/package-lock.json", {}, policy), /Unexpected/);
});
