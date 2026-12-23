import { execFileSync } from "node:child_process";
import { copyFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { createRequire } from "node:module";
import { resolveNpmCli } from "./npm-cli.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const tsc = createRequire(import.meta.url).resolve("typescript/bin/tsc");

// Keep the distribution separate from the host build and its dependency graph.
export function packSdk(destination) {
  const stage = mkdtempSync(join(tmpdir(), "aeolus-sdk-"));
  try {
    for (const name of ["index.ts", "testing.ts"]) {
      copyFileSync(join(root, "src/connector-sdk", name), join(stage, name));
    }
    copyFileSync(join(root, "scripts/connector-sdk/manifest.json"), join(stage, "package.json"));
    writeFileSync(join(stage, "tsconfig.json"), JSON.stringify({
      compilerOptions: {
        module: "NodeNext", target: "ES2023", strict: true, types: [],
        declaration: true, outDir: "dist", noEmitOnError: true,
      },
      files: ["index.ts", "testing.ts"],
    }));
    execFileSync(process.execPath, [tsc, "--project", "."], { cwd: stage, stdio: "inherit" });
    const output = execFileSync(process.execPath, [resolveNpmCli(),
      "pack", "--offline", "--ignore-scripts", "--json", "--pack-destination", resolve(destination),
    ], { cwd: stage, encoding: "utf8" });
    const [archive] = JSON.parse(output);
    return resolve(destination, archive.filename);
  } finally {
    rmSync(stage, { recursive: true, force: true });
  }
}

if (import.meta.main) console.log(packSdk(process.argv[2] ?? process.cwd()));
