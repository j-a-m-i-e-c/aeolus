import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

const sdk = JSON.parse(readFileSync(new URL("./manifest.json", import.meta.url))).version;
const entry = "./dist/index.js";
const maxBytes = 8 * 1024 * 1024;

// Read exactly two members to memory. Never unpack paths, install packages or run hooks.
function member(archive, name) {
  return execFileSync("tar", ["-xOzf", "-", "package/" + name], {
    input: archive, maxBuffer: maxBytes,
  });
}

function inspect(dir, file, expected) {
  if (typeof file !== "string" || !/^[a-zA-Z0-9][a-zA-Z0-9._-]*\.tgz$/.test(file)) {
    throw new Error("Expected a local tarball filename");
  }
  const path = join(dir, file);
  const stat = lstatSync(path);
  if (!stat.isFile() || stat.size > maxBytes) throw new Error("Invalid archive");
  const archive = readFileSync(path);
  const integrity = "sha512-" + createHash("sha512").update(archive).digest("base64");
  if (expected && expected.sdk !== sdk) throw new Error("Incompatible SDK version");
  if (expected && integrity !== expected.integrity) throw new Error("Archive integrity mismatch");
  const pkg = JSON.parse(member(archive, "package.json").toString());
  const id = pkg.aeolus?.id;
  if (typeof id !== "string" || !/^[a-z][a-z0-9-]{0,63}$/.test(id)) throw new Error("Invalid type ID");
  if (pkg.aeolus.sdk !== sdk) throw new Error("Incompatible SDK version");
  if (pkg.type !== "module" || pkg.exports !== entry ||
      typeof pkg.name !== "string" || !pkg.name.trim() ||
      typeof pkg.version !== "string" || !/^\d+\.\d+\.\d+$/.test(pkg.version) ||
      [pkg.dependencies, pkg.peerDependencies, pkg.optionalDependencies].some(d => d && Object.keys(d).length)) {
    throw new Error("Expected a versioned self-contained ESM package");
  }
  const pin = { id, name: pkg.name, version: pkg.version, sdk, entry, file, integrity };
  if (expected && !isDeepStrictEqual(expected, pin)) throw new Error("Connector lock mismatch");
  return { pin, source: member(archive, entry.slice(2)) };
}

function validateIds(pins) {
  const ids = new Set(["hue", "kasa", "aeolus-remote", "mqtt"]);
  for (const { id } of pins) {
    if (ids.has(id)) throw new Error("Duplicate or reserved connector ID");
    ids.add(id);
  }
}

export function lock(dir, files) {
  if (!files.length) throw new Error("Supply at least one connector archive");
  const pins = files.map(file => inspect(dir, file).pin);
  validateIds(pins);
  writeFileSync(join(dir, "connectors.lock.json"), JSON.stringify(pins, null, 2) + "\n", { flag: "wx" });
}

export function stage(dir, output) {
  const pins = JSON.parse(readFileSync(join(dir, "connectors.lock.json"), "utf8"));
  if (!Array.isArray(pins) || !pins.length) throw new Error("Empty or invalid connector lock");
  validateIds(pins);
  const modules = pins.map(pin => inspect(dir, pin.file, pin));
  mkdirSync(output);
  const imports = [];
  const registrations = [];
  for (const [i, { pin, source }] of modules.entries()) {
    const file = "private-" + i + ".mjs";
    writeFileSync(join(output, file), source);
    imports.push('import c' + i + ' from "./' + file + '";');
    registrations.push('add(c' + i + ', ' + JSON.stringify(pin.id) + ');');
  }
  // Evaluate only after every pin matches, in the network-disabled build stage.
  // A private connector is trusted executable code, including in the offline CLI.
  for (const [i, { pin }] of modules.entries()) {
    execFileSync(process.execPath, ["--input-type=module", "-e", `
      import definition from "./private-${i}.mjs";
      if (definition?.metadata?.id !== ${JSON.stringify(pin.id)} ||
          !Array.isArray(definition.metadata.supportedDeviceTypes) ||
          !definition.metadata.supportedDeviceTypes.every(type => typeof type === "string") ||
          !Array.isArray(definition.fields) ||
          typeof definition.validate !== "function" || typeof definition.create !== "function") {
        throw new Error("Invalid connector export or type ID mismatch");
      }
    `], { cwd: output, timeout: 10_000, stdio: "pipe" });
  }
  writeFileSync(join(output, "bundled.ts"), [
    'import { BUNDLED_CONNECTOR_MODULES as native } from "./native-bundled.js";',
    'export { secretFieldLookup } from "./native-bundled.js";',
    'import { adaptPollingConnector } from "./sdk-adapter.js";',
    ...imports,
    'const modules = [...native];',
    'function add(definition, id) {',
    '  if (definition.metadata.id !== id || modules.some(m => m.metadata.id === id)) {',
    '    throw new Error("Invalid private connector ID");',
    '  }',
    '  modules.push(adaptPollingConnector(definition));',
    '}',
    ...registrations,
    'export const BUNDLED_CONNECTOR_MODULES = modules;',
    "",
  ].join("\n"));
}

export function recipe(base) {
  const anchor = "COPY src/ ./src/";
  const from = base.match(/^FROM (\S+) AS builder\r?$/m);
  if (!from || base.split(anchor).length !== 2) throw new Error("Review changed backend Dockerfile");
  return [
    "FROM " + from[1] + " AS connectorstage",
    "WORKDIR /kit",
    "COPY scripts/connector-sdk/private-image.mjs scripts/connector-sdk/manifest.json ./",
    "COPY --from=connectorinput --chown=node:node /connectors.lock.json /*.tgz /input/",
    "USER node",
    "RUN --network=none node private-image.mjs stage /input /tmp/out",
    base.replace(anchor, [
      anchor,
      "RUN mv src/connectors/bundled.ts src/connectors/native-bundled.ts",
      "COPY --from=connectorstage /tmp/out/ ./src/connectors/",
    ].join("\n")),
  ].join("\n");
}

if (import.meta.main) {
  const [, , command, dir, ...files] = process.argv;
  if (command === "lock") lock(dir, files);
  else if (command === "stage") stage(dir, files[0]);
  else if (command === "dockerfile") {
    process.stdout.write(recipe(readFileSync(new URL("../../Dockerfile", import.meta.url), "utf8")));
  } else throw new Error("Expected lock, stage or dockerfile");
}
