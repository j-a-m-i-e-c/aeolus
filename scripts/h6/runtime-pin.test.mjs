// A local build of better-sqlite3 binds to the installed Node headers.
// Keep the builder, runtime, test tools and supported development installs in step.
import assert from "node:assert/strict";
import fs from "node:fs";
import { test } from "node:test";

const read = (file) => fs.readFileSync(new URL(`../../${file}`, import.meta.url), "utf8");
const pin = read(".nvmrc").trim();

test("the tested Node 24 floor excludes the SQLite startup regression", () => {
  assert.match(pin, /^24\.\d+\.\d+$/);
  assert.ok(Number(pin.split(".")[1]) >= 24, "Validate native SQLite startup before lowering the Node floor");
  for (const file of [
    "package.json", "package-lock.json", "frontend/package.json", "frontend/package-lock.json",
    "examples/polling-connector/package.json", "scripts/connector-sdk/manifest.json",
  ]) {
    const manifest = JSON.parse(read(file));
    const root = file.endsWith("-lock.json") ? manifest.packages[""] : manifest;
    assert.equal(root.engines.node, `>=${pin} <25`, file);
  }
});

test("Node images use the same runtime as CI and development", () => {
  for (const file of [
    "Dockerfile", "frontend/Dockerfile", "scripts/bench/Dockerfile.project-api",
    "docker-compose.yml", "demo/compose/hosted-runtime.yml", "Makefile", "scripts/h6/pi-validation.mjs",
  ]) {
    // Ignore node: built-in module imports in the Pi harness.
    const lines = read(file).split("\n").filter((line) => !line.startsWith("import "));
    const images = lines.flatMap((line) => [...line.matchAll(/(?:^|[\s"'])node:([^\s"']+)/g)]);
    assert.ok(images.length, `no Node image found in ${file}`);
    for (const [, tag] of images) assert.equal(tag.split("-")[0], pin, file);
  }
});
