// Compare the actual Vitest report with tracked sources independently of its globs.
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { relative, resolve, sep } from "node:path";

const root = resolve(import.meta.dirname, "../..");
const scopes = {
  backend: { source: "src/", report: "src/coverage/coverage-summary.json" },
  frontend: { source: "frontend/src/", report: "frontend/coverage/coverage-summary.json" },
};

function measured(path) {
  if (!/\.tsx?$/.test(path) || /\.(test\.tsx?|d\.ts)$/.test(path)) return false;
  return !path.startsWith("src/__test-helpers__/")
    && path !== "src/__integration__/simulator-harness.ts"
    && path !== "src/connectors/_template/connector.ts"
    && path !== "src/connectors/_template/index.ts"
    && path !== "frontend/src/test-setup.ts";
}

export function checkScope(side, tracked, summary) {
  const { source } = scopes[side];
  const expected = tracked.filter(path => path.startsWith(source) && measured(path));
  if (!expected.length) throw new Error("No tracked source files for " + side);
  const files = new Map(Object.entries(summary)
    .filter(([path]) => path !== "total")
    .map(([path, counts]) => [relative(root, path).split(sep).join("/"), counts]));
  const missing = expected.filter(path => !files.has(path));
  if (missing.length) throw new Error("Missing from " + side + " coverage:\n" + missing.join("\n"));

  const expectedFiles = new Set(expected);
  const extras = [...files.keys()].filter(path => !expectedFiles.has(path));
  if (extras.length) throw new Error("Unexpected files in " + side + " coverage:\n" + extras.join("\n"));

  const rows = [];
  const add = (name, paths) => {
    const row = { scope: name, files: paths.length };
    for (const metric of ["lines", "branches", "functions", "statements"]) {
      let covered = 0, total = 0;
      for (const path of paths) {
        const count = files.get(path)?.[metric];
        if (!Number.isSafeInteger(count?.covered) || !Number.isSafeInteger(count?.total)
          || count.covered < 0 || count.covered > count.total) {
          throw new Error("Invalid " + metric + " counts for " + path);
        }
        covered += count.covered;
        total += count.total;
      }
      row[metric] = total ? Math.floor(covered * 10000 / total) / 100 + "%" : "n/a";
    }
    rows.push(row);
  };
  add(side, expected);
  if (side === "backend") {
    add("simulator (included above)", expected.filter(path => path.startsWith("src/simulator/")));
  }
  return rows;
}

if (import.meta.main) {
  const side = process.argv[2];
  if (!Object.hasOwn(scopes, side)) throw new Error("Expected backend or frontend");
  const { source, report } = scopes[side];
  const tracked = execFileSync("git", ["ls-files", "-z", "--", source], { cwd: root, encoding: "utf8" }).split("\0");
  const summary = JSON.parse(readFileSync(resolve(root, report), "utf8"));
  console.table(checkScope(side, tracked, summary));
}
