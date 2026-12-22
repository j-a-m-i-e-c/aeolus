import { existsSync, realpathSync } from "node:fs";
import { basename, dirname, join } from "node:path";

// Run the JS entry point directly. Windows npm.cmd needs a shell, and
// a shell would also interpret spaces and metacharacters in project paths.
export function resolveNpmCli(node = process.execPath, launcher = process.env.npm_execpath) {
  const bin = dirname(node);
  const candidates = [
    ...(launcher ? [join(dirname(launcher), "npm-cli.js")] : []),
    join(bin, "node_modules/npm/bin/npm-cli.js"),
    join(bin, "../lib/node_modules/npm/bin/npm-cli.js"),
    join(bin, "npm"),
  ];
  for (const file of candidates) {
    if (!existsSync(file)) continue;
    const target = realpathSync(file);
    if (basename(target) === "npm-cli.js") return target;
  }
  throw new Error("Cannot locate npm-cli.js. Use Node 24 with bundled npm.");
}
