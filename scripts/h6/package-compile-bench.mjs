// scripts/h6/package-compile-bench.mjs — F1: how long verifying and compiling a project
// package takes, and how much memory it needs, run INSIDE the backend image so it uses
// the image's own build of the package codec, esbuild and Node:
//
//   docker run --rm --network none -v "$PWD/scripts/h6:/h6:ro" -v "$PWD/src:/bench-src:ro" \
//     -w /app --entrypoint node <image> /h6/package-compile-bench.mjs
//   options: --iterations <n> (default 5)
//
// The image's dist is one bundle, so the codec and compiler cannot be imported from it
// on their own. The script bundles them from the mounted source with the image's own
// esbuild, loading every dependency from the image's own node_modules, so the code
// measured is the code the image runs, on the image's Node and architecture.
//
// scripts/h6/pi-validation.mjs runs it as one of its steps. Each scenario runs in a fresh
// Node process, as a first (cold) run and then warm repeats, and does exactly what
// inspect, import and install do with a package: decode and verify it (checksums,
// schema, credential shapes), then compile it (Logic, UI and Project API, in esbuild,
// which resolves and transforms source but never runs it). The concurrent scenario runs
// two compiles at once, the most the server allows (MAX_CONCURRENT_COMPILE_CHECKS).
//
// Memory: the child's peak RSS (getrusage), and the peak of all processes in the
// container sampled from /proc every 10 ms, which includes the esbuild service process
// the Node RSS does not. Prints one JSON object on its last line.
import { spawn } from "node:child_process";
import fs from "node:fs";
import { createRequire } from "node:module";
import os from "node:os";

const APP = process.env.AEOLUS_APP_DIR ?? "/app";
const SOURCE = process.env.AEOLUS_BENCH_SOURCE ?? "/bench-src";
const WORK = `${os.tmpdir()}/aeolus-h6-bench`;
const MODULES = `${WORK}/modules.mjs`;
const SELF = new URL(import.meta.url).pathname;
const argValue = (name, fallback) => { const at = process.argv.indexOf(name); return at > -1 ? process.argv[at + 1] : fallback; };
const ITERATIONS = Math.max(1, Number(argValue("--iterations", "5")) || 5);
const MiB = 1024 * 1024;

// ─── Representative packages ─────────────────────────────────────────────────

const ROUTES = JSON.stringify({
  version: 1,
  routes: [{ id: "level", method: "GET", path: "/level", handler: "level", response: { type: "object", properties: { level: { type: "number" } }, required: ["level"], additionalProperties: false } }],
}, null, 2);

/** A Logic module of roughly `bytes` of ordinary TypeScript. */
function libraryModule(index, bytes) {
  const lines = [`// lib/m${index}.ts`, "export interface Reading { at: number; value: number }"];
  let n = 0;
  while (lines.join("\n").length < bytes) {
    lines.push(
      `export function smooth${n}(readings: Reading[], window = ${3 + (n % 5)}): number[] {`,
      "  const out: number[] = [];",
      "  for (let i = 0; i < readings.length; i += 1) {",
      "    const slice = readings.slice(Math.max(0, i - window + 1), i + 1);",
      "    out.push(slice.reduce((sum, r) => sum + r.value, 0) / slice.length);",
      "  }",
      `  return out.map((v) => Math.round(v * ${10 + n}) / ${10 + n});`,
      "}",
    );
    n += 1;
  }
  return { path: `lib/m${index}.ts`, content: `${lines.join("\n")}\n` };
}

function uiComponent(index, bytes) {
  const rows = [];
  let n = 0;
  while (rows.join("\n").length < bytes) {
    rows.push(`      <div key="r${n}" className="row"><span>Reading ${n}</span><strong>{(props.values[${n % 8}] ?? 0).toFixed(1)}</strong></div>`);
    n += 1;
  }
  return {
    path: `ui/Panel${index}.tsx`,
    content: `export function Panel${index}(props: { values: number[] }) {\n  return (\n    <section>\n${rows.join("\n")}\n    </section>\n  );\n}\n`,
  };
}

function project(libCount, libBytes, uiCount, uiBytes) {
  const libs = Array.from({ length: libCount }, (_, i) => libraryModule(i, libBytes));
  const panels = Array.from({ length: uiCount }, (_, i) => uiComponent(i, uiBytes));
  const logic = [
    ...libs.map((_, i) => `import { smooth0 as s${i} } from "../lib/m${i}";`),
    "export default async function run() {",
    "  const pump = roles.device(\"pump\");",
    "  const readings = [{ at: 1, value: 2 }, { at: 2, value: 4 }];",
    `  const total = [${libs.map((_, i) => `s${i}(readings)[0]`).join(", ") || "0"}].reduce((a, b) => a + b, 0);`,
    "  state.set(\"total\", total);",
    "  if (pump && total > 100) await devices.action(pump, \"on\");",
    "}",
  ].join("\n");
  const files = [{ path: "logic/index.ts", content: `${logic}\n` }, ...libs, { path: "api/routes.json", content: ROUTES }, { path: "api/handlers.ts", content: "export function level() { return { level: Number(state.get(\"total\") ?? 0) }; }\n" }];
  let uiEntry = null;
  if (uiCount > 0) {
    uiEntry = "ui/index.tsx";
    files.push(...panels, {
      path: uiEntry,
      content: `${panels.map((_, i) => `import { Panel${i} } from "./Panel${i}";`).join("\n")}\nexport default function App() {\n  const values = [1, 2, 3, 4, 5, 6, 7, 8];\n  return <main>${panels.map((_, i) => `<Panel${i} values={values} />`).join("")}</main>;\n}\n`,
    });
  }
  return { files, logicEntry: "logic/index.ts", uiEntry };
}

const SCENARIOS = {
  // The project the E2E walkthrough moves between installations.
  small: () => project(0, 0, 0, 0),
  // A realistic site project: a few Logic modules, a UI of a few panels, an API.
  typical: () => project(8, 3 * 1024, 4, 3 * 1024),
  // Close to the project limits (64 files, 512 KiB of source, 128 KiB per file).
  "near-limit": () => project(44, 7 * 1024, 16, 7 * 1024),
};

const stats = (values) => {
  const sorted = [...values].sort((a, b) => a - b);
  const pick = (q) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))];
  return { min: round(sorted[0]), median: round(pick(0.5)), max: round(sorted.at(-1)) };
};
const round = (value) => Math.round(value * 10) / 10;
const elapsed = (started) => Number(process.hrtime.bigint() - started) / 1e6;

// ─── Child: one scenario in a fresh process ──────────────────────────────────

/** Bundle the codec and compiler once, as the production build does, beside a link to the image's node_modules. */
async function prepareModules() {
  const esbuild = createRequire(`${APP}/package.json`)("esbuild");
  fs.rmSync(WORK, { recursive: true, force: true });
  fs.mkdirSync(WORK, { recursive: true });
  fs.symlinkSync(`${APP}/node_modules`, `${WORK}/node_modules`, "dir");
  await esbuild.build({
    stdin: {
      contents: `export { encodeProjectPackage, decodeProjectPackage } from "${SOURCE}/project-package/package-codec.ts";\nexport { compileAutomationProject } from "${SOURCE}/automations/automation-project.ts";\n`,
      resolveDir: SOURCE,
      loader: "ts",
    },
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    outfile: MODULES,
    nodePaths: [`${APP}/node_modules`],
    // Dependencies load from the image's node_modules, as the same packages; only source is bundled.
    packages: "external",
    logLevel: "silent",
  });
}

async function child(name) {
  const modules = await import(MODULES);
  const codec = modules;
  const compiler = modules;
  if (name === "baseline") {
    // The modules loaded and esbuild started, compiling nothing: what every scenario starts from.
    const esbuild = createRequire(`${APP}/package.json`)("esbuild");
    await esbuild.transform("export {}", { loader: "ts" });
    return { name, childMaxRssMiB: round((process.resourceUsage().maxRSS * 1024) / MiB) };
  }
  const concurrent = name === "concurrent-2";
  const source = SCENARIOS[concurrent ? "near-limit" : name]();
  const text = codec.encodeProjectPackage({
    package: { id: `bench.${concurrent ? "near-limit" : name}`, name: "Compile benchmark", version: "1.0.0" },
    project: source,
    trigger: { type: "none" },
    requirements: { roles: [{ name: "pump", deviceType: "pump", capabilities: ["on/off"] }], connectors: [] },
  });
  const decodeMs = [];
  const compileMs = [];
  for (let i = 0; i < ITERATIONS; i += 1) {
    let started = process.hrtime.bigint();
    const decoded = codec.decodeProjectPackage(text);
    decodeMs.push(elapsed(started));
    if (!decoded.ok) throw new Error(`the package did not verify: ${JSON.stringify(decoded.problems).slice(0, 300)}`);
    const input = { files: decoded.document.project.files.map(({ path, content }) => ({ path, content })), logicEntry: decoded.document.project.logicEntry, uiEntry: decoded.document.project.uiEntry };
    started = process.hrtime.bigint();
    if (concurrent) await Promise.all([compiler.compileAutomationProject(input), compiler.compileAutomationProject(input)]);
    else await compiler.compileAutomationProject(input);
    compileMs.push(elapsed(started));
  }
  return {
    name,
    files: source.files.length,
    sourceKiB: round(source.files.reduce((sum, f) => sum + Buffer.byteLength(f.content), 0) / 1024),
    packageKiB: round(Buffer.byteLength(text) / 1024),
    hasUi: source.uiEntry !== null,
    iterations: ITERATIONS,
    decodeMs: { cold: round(decodeMs[0]), ...stats(decodeMs.slice(1).length ? decodeMs.slice(1) : decodeMs) },
    compileMs: { cold: round(compileMs[0]), ...stats(compileMs.slice(1).length ? compileMs.slice(1) : compileMs) },
    childMaxRssMiB: round((process.resourceUsage().maxRSS * 1024) / MiB),
  };
}

// ─── Parent: run each scenario, sampling the container's memory ──────────────

function processRss() {
  // Every process in the container but this one: the scenario's Node and its esbuild.
  let total = 0;
  let esbuild = 0;
  for (const entry of fs.readdirSync("/proc")) {
    if (!/^\d+$/.test(entry) || Number(entry) === process.pid) continue;
    try {
      const status = fs.readFileSync(`/proc/${entry}/status`, "utf8");
      const kib = Number(/VmRSS:\s+(\d+)/.exec(status)?.[1] ?? 0);
      total += kib;
      if (/^Name:\s+esbuild/m.test(status)) esbuild += kib;
    } catch { /* the process ended */ }
  }
  return { total: total * 1024, esbuild: esbuild * 1024 };
}

function runChild(name) {
  return new Promise((resolve, reject) => {
    const sampling = fs.existsSync("/proc/self/status");
    let peak = 0;
    let esbuildPeak = 0;
    const timer = sampling ? setInterval(() => {
      const now = processRss();
      peak = Math.max(peak, now.total);
      esbuildPeak = Math.max(esbuildPeak, now.esbuild);
    }, 10) : null;
    const started = Date.now();
    const proc = spawn(process.execPath, ["--no-node-snapshot", SELF, "--child", name, "--iterations", String(ITERATIONS)], { cwd: APP, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    proc.stdout.on("data", (chunk) => { out += chunk; });
    proc.stderr.on("data", (chunk) => { err += chunk; });
    proc.on("close", (code) => {
      if (timer) clearInterval(timer);
      const line = out.trim().split("\n").at(-1) ?? "";
      try {
        const result = JSON.parse(line);
        if (code !== 0) throw new Error(result.error ?? `exit ${code}`);
        resolve({
          ...result,
          wallSeconds: round((Date.now() - started) / 1000),
          peakContainerRssMiB: sampling ? round(peak / MiB) : null,
          esbuildPeakRssMiB: sampling ? round(esbuildPeak / MiB) : null,
        });
      } catch (error) {
        reject(new Error(`${name}: ${error instanceof Error ? error.message : error} ${(out + err).slice(-600)}`));
      }
    });
  });
}

function cgroupPeakMiB() {
  for (const file of ["/sys/fs/cgroup/memory.peak", "/sys/fs/cgroup/memory/memory.max_usage_in_bytes"]) {
    try { return round(Number(fs.readFileSync(file, "utf8").trim()) / MiB); } catch { /* not this cgroup version */ }
  }
  return null;
}

if (process.argv.includes("--child")) {
  child(argValue("--child", "small"))
    .then((result) => { process.stdout.write(`${JSON.stringify(result)}\n`); process.exit(0); })
    .catch((error) => { process.stdout.write(`${JSON.stringify({ error: error instanceof Error ? error.stack : String(error) })}\n`); process.exit(1); });
} else {
  const results = [];
  let failed = null;
  try {
    await prepareModules();
  } catch (error) {
    failed = `bundling the codec and compiler from ${SOURCE} failed: ${error instanceof Error ? error.message : error}`;
    console.error(failed);
  }
  for (const name of failed ? [] :  ["baseline", "small", "typical", "near-limit", "concurrent-2"]) {
    try {
      const result = await runChild(name);
      results.push(result);
      console.error(name === "baseline"
        ? `${name}: child ${result.childMaxRssMiB} MiB, container peak ${result.peakContainerRssMiB} MiB`
        : `${name}: ${result.files} files, ${result.sourceKiB} KiB; compile cold ${result.compileMs.cold} ms, warm median ${result.compileMs.median} ms (max ${result.compileMs.max}); decode median ${result.decodeMs.median} ms; peak RSS node ${result.childMaxRssMiB} MiB, container ${result.peakContainerRssMiB} MiB, esbuild ${result.esbuildPeakRssMiB} MiB`);
    } catch (error) {
      failed = error instanceof Error ? error.message : String(error);
      console.error(failed);
      break;
    }
  }
  process.stdout.write(`${JSON.stringify({
    arch: process.arch, node: process.versions.node, cpus: os.cpus().length, cpuModel: os.cpus()[0]?.model ?? "unknown",
    totalMemMiB: round(os.totalmem() / MiB), iterations: ITERATIONS, cgroupPeakMiB: cgroupPeakMiB(), ok: failed === null, error: failed, scenarios: results,
  })}\n`);
  fs.rmSync(WORK, { recursive: true, force: true });
  process.exit(failed === null ? 0 : 1);
}
