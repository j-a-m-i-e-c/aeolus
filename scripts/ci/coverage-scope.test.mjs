import { strict as assert } from "node:assert";
import { resolve } from "node:path";
import test from "node:test";
import { checkDirectives, checkScope } from "./coverage-scope.mjs";

test("inline hints cannot hide a missed path while the module stays in the report", () => {
  for (const hint of [
    "/* v8 ignore next */", "/** istanbul ignore if */", "// node:coverage ignore else",
    "/* c8 ignore file */", "/* v8  ignore start */", "/* v8 ignore stop */",
    "/* istanbul ignore next 3 */", "/* v8 ignore next -- @preserve */",
    "const example = 'v8 ignore start';",
  ]) {
    assert.throws(() => checkDirectives("src/pump.ts", "start();\n" + hint + "\nstop();"), /src\/pump\.ts:2\b/);
  }
  checkDirectives("src/pump.ts", "// v8 ignores comments\n// ignore next reading\npump.stop();");
});

function entry(path, covered, total) {
  const absolute = resolve(import.meta.dirname, "../..", path);
  const count = { covered, total };
  return { [absolute]: { lines: count, statements: count, functions: count, branches: count } };
}

test("a high overall score cannot hide an omitted entry point, scenario or helper with runtime code", () => {
  const report = { ...entry("src/main.ts", 100, 100), total: {} };
  for (const name of ["src/index.ts", "src/simulator/scenarios/pump.ts", "src/__integration__/runtime.ts"]) {
    assert.throws(() => checkScope("backend", ["src/main.ts", name], report), error => error.message.includes(name));
  }
});

test("runtime JavaScript and alternate TS extensions cannot silently bypass coverage", () => {
  for (const [side, root] of [["backend", "src"], ["frontend", "frontend/src"]]) {
    const main = root + "/main.ts";
    const files = [main, root + "/a.test.js", root + "/a.test.mts", root + "/types.d.cts", root + "/asset.css"];
    const report = entry(main, 10, 10);
    assert.equal(checkScope(side, files, report)[0].files, 1);
    for (const extension of ["js", "jsx", "mjs", "cjs", "mts", "cts"]) {
      const path = root + "/runtime." + extension;
      assert.throws(() => checkScope(side, [...files, path], report), error => error.message.includes(path));
    }
  }
});

test("dashboard defaults and iframe hosts must appear even when they have no hits", () => {
  const files = [
    "frontend/src/types/defaults.ts", "frontend/src/sandbox/Host.tsx",
    "frontend/src/test-setup.ts", "frontend/src/a.test.tsx", "frontend/src/lib/worker.d.ts",
  ];
  const report = entry(files[0], 1, 1);
  assert.throws(() => checkScope("frontend", files, report), /Host\.tsx/);
  const [dashboard] = checkScope("frontend", files, { ...report, ...entry(files[1], 0, 2) });
  assert.equal(dashboard.files, 2);
  assert.equal(dashboard.lines, "33.33%");
});

test("the simulator remains visible separately and contributes to the weighted backend result", () => {
  const files = [
    "src/index.ts", "src/simulator/runtime.ts", "src/simulator/only-types.ts",
    "src/__integration__/simulator-harness.ts", "src/__test-helpers__/db.ts",
    "src/index.test.ts", "src/connectors/_template/index.ts",
  ];
  const rows = checkScope("backend", files, {
    ...entry(files[0], 90, 90), ...entry(files[1], 5, 10), ...entry(files[2], 0, 0),
  });
  assert.deepEqual(rows.map(row => [row.files, row.branches]), [[3, "95%"], [2, "50%"]]);
});

test("rejects empty inventories and malformed counters", () => {
  assert.throws(() => checkScope("backend", ["src/a.test.ts"], {}), /No tracked/);
  assert.throws(() => checkScope("backend", ["src/a.ts"], entry("src/a.ts", 3, 2)), /Invalid lines/);
});

test("rejects test files accidentally added to the runtime denominator", () => {
  const files = ["src/index.ts", "src/index.test.ts"];
  const summary = { ...entry(files[0], 0, 1), ...entry(files[1], 100, 100) };
  assert.throws(() => checkScope("backend", files, summary), /Unexpected files.*\nsrc\/index\.test\.ts/);
});
