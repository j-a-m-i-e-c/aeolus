// Only read the lockfiles. Include packages omitted from this runner's install.
import { readFileSync } from "node:fs";

for (const lock of ["package-lock.json", "frontend/package-lock.json"]) {
  const { packages } = JSON.parse(readFileSync(new URL("../../" + lock, import.meta.url), "utf8"));
  console.log(`\nDependency install scripts in ${lock}`);
  let count = 0;
  for (const [path, pkg] of Object.entries(packages)) {
    if (!pkg.hasInstallScript) continue;
    // Keep metadata on one prefixed line. Do not print remote URLs or scripts.
    const { name, version, os, cpu, optional } = pkg;
    console.log("  package " + JSON.stringify({ path, name, version, os, cpu, optional }));
    count++;
  }
  console.log(`Total flagged lockfile entries: ${count}`);
}
