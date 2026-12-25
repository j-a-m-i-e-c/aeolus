// Only read the lockfiles. Include packages omitted from this runner's install.
import { readFileSync } from "node:fs";

for (const lock of ["package-lock.json", "frontend/package-lock.json"]) {
  const { packages } = JSON.parse(readFileSync(new URL("../../" + lock, import.meta.url), "utf8"));
  const manifest = new URL("../../" + lock.replace("-lock.json", ".json"), import.meta.url);
  const { allowScripts } = JSON.parse(readFileSync(manifest, "utf8"));
  const expected = new Set();
  console.log(`\nDependency install scripts in ${lock}`);
  let count = 0;
  for (const [path, pkg] of Object.entries(packages)) {
    if (!pkg.hasInstallScript) continue;
    // Keep metadata on one prefixed line. Do not print remote URLs or scripts.
    const { name, version, os, cpu, optional } = pkg;
    console.log("  package " + JSON.stringify({ path, name, version, os, cpu, optional }));
    const id = (name ?? path.split("node_modules/").at(-1)) + "@" + version;
    if (!/^(@[^/]+\/)?[^@/ ]+@\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(id)) {
      throw new Error("Expected a registry package with an exact version");
    }
    expected.add(id);
    if (allowScripts?.[id] !== true) throw new Error("Unapproved dependency installer in " + lock);
    count++;
  }
  // Refuse stale and broad approvals even if the current OS omits the package.
  if (Object.keys(allowScripts ?? {}).some(id => !expected.has(id))) {
    throw new Error("Unexpected dependency installer approval for " + lock);
  }
  console.log(`Total flagged lockfile entries: ${count}`);
}
