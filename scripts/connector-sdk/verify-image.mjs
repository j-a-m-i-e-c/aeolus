// Invoked by sdk-adapter.test.ts with the freshly packed example on stdin.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { build } from "esbuild";
import { lock, recipe, stage } from "./private-image.mjs";

const root = resolve(import.meta.dirname, "../..");
const src = join(root, "src");
const dir = mkdtempSync(join(root, ".private-test-"));
const file = "example.tgz";
const output = join(dir, "out");
const archive = readFileSync(0);
const manifest = join(dir, "connectors.lock.json");

async function bundle(entry, name) {
  const outfile = join(dir, name + ".mjs");
  await build({
    entryPoints: [entry], outfile, bundle: true, format: "esm", platform: "node",
    packages: "external", target: "node24",
    plugins: [{
      name: "builder-layout",
      setup(builder) {
        // Resolve the two siblings as they appear after Docker's move and COPY.
        builder.onResolve({ filter: /^\.\/(native-bundled|sdk-adapter)\.js$/ }, args => ({
          path: join(src, "connectors", args.path.endsWith("native-bundled.js") ? "bundled.ts" : "sdk-adapter.ts"),
        }));
      },
    }],
  });
  return import(pathToFileURL(outfile).href);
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
  const original = await bundle(join(src, "connectors/bundled.ts"), "default");
  const backend = await bundle(join(output, "bundled.ts"), "backend");
  const cli = await bundle(join(output, "bundled.ts"), "cli");
  const ids = m => m.BUNDLED_CONNECTOR_MODULES.map(mod => mod.metadata.id);
  assert.ok(!ids(original).includes("example"));
  assert.deepEqual(ids(backend), [...ids(original), "example"]);
  assert.deepEqual(ids(cli), ids(backend));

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
  const lookup = m => m.secretFieldLookup(m.BUNDLED_CONNECTOR_MODULES);
  assert.deepEqual(lookup(cli)("example"), ["token"]);
  const old = keys.generateKeyring();
  secrets.installSecretCodec(secrets.createSecretCodec(old));
  const stored = secrets.sealConnectorConfig("a", "example", config, lookup(backend));
  assert.notEqual(stored.token, config.token);
  const opened = secrets.openConnectorConfig("a", "example", stored, lookup(cli));
  assert.deepEqual(opened, config);
  const fresh = keys.generateKeyring();
  secrets.installSecretCodec(secrets.createSecretCodec(fresh));
  const rotated = secrets.sealConnectorConfig("a", "example", opened, lookup(cli));
  assert.notEqual(rotated.token, stored.token);
  assert.deepEqual(secrets.openConnectorConfig("a", "example", rotated, lookup(backend)), config);
} finally {
  rmSync(dir, { recursive: true, force: true });
}
