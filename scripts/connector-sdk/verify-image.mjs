// Invoked by sdk-adapter.test.ts with the freshly packed example on stdin.
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import Database from "better-sqlite3";
import { build } from "esbuild";
import { lock, recipe, stage } from "./private-image.mjs";

const root = resolve(import.meta.dirname, "../..");
const src = join(root, "src");
const [mode, baseline, custom] = process.argv.slice(2);
if (process.argv.length !== 2) {
  assert.equal(process.argv.length, 5);
  assert.equal(mode, "--images");
  for (const image of [baseline, custom]) assert.match(image, /^sha256:[a-f0-9]{64}$/);
  assert.notEqual(baseline, custom);
}
const dir = mkdtempSync(join(root, ".private-test-"));
const file = "example.tgz";
const output = join(dir, "out");
const archive = readFileSync(0);
const manifest = join(dir, "connectors.lock.json");

async function compile(entry, name, privateRegistry = false) {
  const outfile = join(dir, name + ".mjs");
  await build({
    entryPoints: [entry], outfile, bundle: true, format: "esm", platform: "node",
    packages: "external", target: "node24",
    plugins: [{
      name: "builder-layout",
      setup(builder) {
        if (privateRegistry) {
          builder.onResolve({ filter: /\/connectors\/bundled\.js$/ }, () => ({
            path: join(output, "bundled.ts"),
          }));
        }
        // Resolve the two siblings as they appear after Docker's move and COPY.
        builder.onResolve({ filter: /^\.\/(native-bundled|sdk-adapter)\.js$/ }, args => ({
          path: join(src, "connectors", args.path.endsWith("native-bundled.js") ? "bundled.ts" : "sdk-adapter.ts"),
        }));
      },
    }],
  });
  return outfile;
}

async function bundle(entry, name) {
  return import(pathToFileURL(await compile(entry, name)).href);
}

function checkMissingDeviceTypes(pin) {
  const cwd = join(dir, "invalid-export");
  mkdirSync(join(cwd, "package/dist"), { recursive: true });
  writeFileSync(join(cwd, "package/package.json"), JSON.stringify({
    name: pin.name, version: pin.version, type: "module", exports: pin.entry,
    aeolus: { id: pin.id, sdk: pin.sdk },
  }));
  writeFileSync(join(cwd, "package/dist/index.js"), `
    export default {
      metadata: { id: "example", displayName: "Example", icon: "plug", description: "Fixture" },
      fields: [], validate() { return []; }, create() {}
    };
  `);
  execFileSync("tar", ["-czf", file, "package"], { cwd });
  lock(cwd, [file]);
  assert.throws(() => stage(cwd, join(cwd, "out")), error =>
    error.status === 1 && /Error: Invalid connector export/.test(String(error.stderr)));
}

async function checkRotation(backend, secrets, keys, config) {
  const entry = join(src, "cli/aeolus-secrets.ts");
  const native = baseline ?? await compile(entry, "native-cli");
  const built = custom ?? await compile(entry, "private-cli", true);
  mkdirSync(join(dir, "data"));
  mkdirSync(join(dir, "secrets"), { mode: 0o700 });
  const file = join(dir, "data", "disposable.db");
  const ring = join(dir, "secrets", "keyring.json");
  const fixtures = await bundle(join(src, "__test-helpers__/secrets-fixtures.ts"), "fixtures");
  const { db } = fixtures.buildSyntheticDatabase(file);
  try {
    db.prepare(`INSERT INTO connectors (id, connector_type, enabled, config, created_at, updated_at)
      VALUES ('a', 'example', 1, ?, 1, 1)`).run(JSON.stringify(config));
  } finally {
    db.close();
  }

  function run(cli, command, refusal) {
    const options = { cwd: dir, encoding: "utf8", timeout: mode ? 60_000 : 5000 };
    const result = mode
      ? spawnSync("docker", [
        "run", "--rm", "--network", "none", "--read-only", "--cap-drop=ALL",
        "--user", process.getuid() + ":" + process.getgid(), "--entrypoint", "node",
        "--mount", "type=bind,src=" + join(dir, "data") + ",dst=/app/data",
        "--mount", "type=bind,src=" + join(dir, "secrets") + ",dst=/app/secrets",
        cli, "dist/cli/aeolus-secrets.js", command,
        "--db", "/app/data/disposable.db", "--keyring", "/app/secrets/keyring.json",
      ], options)
      : spawnSync(process.execPath, [cli, command, "--db", file, "--keyring", ring], {
        ...options, env: { SystemRoot: process.env.SystemRoot, NODE_ENV: "test" },
      });
    if (result.error) throw result.error;
    assert.equal(result.signal, null);
    assert.ok(!(result.stdout + result.stderr).includes(config.token));
    if (refusal) {
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, refusal);
    } else {
      assert.equal(result.status, 0, result.stderr);
    }
  }

  function snapshot() {
    const db = new Database(file, { readonly: true });
    try {
      return {
        config: JSON.parse(db.prepare("SELECT config FROM connectors WHERE id = 'a'").get().config),
        connectors: db.prepare("SELECT * FROM connectors ORDER BY id").all(),
        settings: db.prepare("SELECT * FROM system_settings ORDER BY key").all(),
        keyringDigest: createHash("sha256").update(readFileSync(ring)).digest("hex"),
      };
    } finally {
      db.close();
    }
  }

  const lookup = backend.secretFieldLookup(backend.BUNDLED_CONNECTOR_MODULES);
  function reopen(stored) {
    const current = keys.loadKeyring(ring);
    const active = keys.activeKey(current).id;
    // Retired keys remain available for backups. Require the active key alone.
    secrets.installSecretCodec(secrets.createSecretCodec({
      ...current, keys: current.keys.filter(key => key.id === active),
    }));
    assert.notEqual(stored.token, config.token);
    assert.deepEqual(secrets.openConnectorConfig("a", "example", stored, lookup), config);
    return active;
  }

  run(built, "migrate");
  const before = snapshot();
  const oldId = reopen(before.config);
  // An image without the connector must refuse rotation without changing stored data.
  run(native, "rotate", /outside the recognised secret locations/);
  assert.deepEqual(snapshot(), before);
  run(built, "rotate");
  run(built, "verify");
  const after = snapshot();
  assert.notEqual(after.config.token, before.config.token);
  assert.notEqual(reopen(after.config), oldId);
}

try {
  const dockerfile = readFileSync(join(root, "Dockerfile"), "utf8");
  const privateBuild = recipe(dockerfile);
  assert.ok(privateBuild.includes("RUN --network=none node private-image.mjs stage"));
  assert.ok(privateBuild.indexOf("COPY --from=connectorstage") < privateBuild.indexOf("RUN npm run build"));
  assert.throws(() => recipe("FROM scratch"), /changed backend Dockerfile/);
  writeFileSync(join(dir, file), archive);
  lock(dir, [file]);
  const [pin] = JSON.parse(readFileSync(manifest));
  assert.throws(() => lock(dir, [file]), /EEXIST/);
  stage(dir, output);
  checkMissingDeviceTypes(pin);
  const original = await bundle(join(src, "connectors/bundled.ts"), "default");
  const backend = await bundle(join(output, "bundled.ts"), "backend");
  const ids = m => m.BUNDLED_CONNECTOR_MODULES.map(mod => mod.metadata.id);
  assert.ok(!ids(original).includes("example"));
  assert.deepEqual(ids(backend), [...ids(original), "example"]);

  const invalid = (pins, error) => {
    writeFileSync(manifest, JSON.stringify(pins));
    assert.throws(() => stage(dir, join(dir, "bad")), error);
  };
  invalid([pin, pin], /Duplicate/);
  invalid([{ ...pin, id: "hue" }], /reserved/);
  invalid([{ ...pin, sdk: "9.0.0" }], /Incompatible/);
  invalid([{ ...pin, version: "9.0.0" }], /lock mismatch/);
  invalid([{ ...pin, file: "../example.tgz" }], /local tarball/);
  writeFileSync(join(dir, file), Buffer.concat([archive, Buffer.from("modified")]));
  invalid([pin], /integrity mismatch/);

  // The previous bundle must still work after the failed upgrade.
  const config = { name: "Lamp", token: "fixture-only" };
  const instance = backend.BUNDLED_CONNECTOR_MODULES.at(-1).createConnector(config, { instanceId: "a" });
  await instance.connect();
  const devices = await instance.discoverDevices();
  assert.equal(devices.length, 2);
  for (const device of devices) assert.deepEqual(instance.getActionCatalog(device.id), []);
  await instance.disconnect();
  await instance.dispose();

  const secrets = await bundle(join(src, "secrets/secret-store.ts"), "store");
  const keys = await bundle(join(src, "secrets/keyring.ts"), "keys");
  await checkRotation(backend, secrets, keys, config);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
