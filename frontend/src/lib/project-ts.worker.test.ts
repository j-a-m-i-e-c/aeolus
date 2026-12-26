import { afterAll, beforeAll, expect, it, vi } from "vitest";
import type { TypeScriptWorker } from "monaco-editor/languages/features/typescript/ts.worker.js";

// Capture the factory at Monaco's transport boundary. Its worker base, bundled
// TypeScript service and the project's snapshot/version adapters all run here.
type Worker = TypeScriptWorker & {
  getSemanticDiagnostics(file: string): Promise<unknown[]>;
  updateExtraLibs(extraLibs: ReturnType<TypeScriptWorker["getExtraLibs"]>): Promise<void>;
};
type Factory = (context: unknown, options: unknown) => Worker;
let make: Factory;
vi.mock("monaco-editor/languages/features/typescript/ts.worker.js", async importOriginal => ({
  ...await importOriginal<typeof import("monaco-editor/languages/features/typescript/ts.worker.js")>(),
  initialize: (factory: Factory) => { make = factory; },
}));

const previous = self.onmessage;
beforeAll(async () => {
  // The browser-only worker detects Node and otherwise tries to load native modules.
  vi.stubGlobal("process", { ...process, browser: true });
  try { await import("./project-ts.worker"); }
  finally { vi.unstubAllGlobals(); }
  self.onmessage!(new MessageEvent("message"));
});
afterAll(() => { self.onmessage = previous; });

const alpha = "file:///aeolus-project/alpha/logic/main.ts";
const beta = "file:///aeolus-project/beta/logic/main.ts";
const source = "export const litres: number = context.litres;\n";
function createWorker(files: string[]) {
  const models = files.map(uri => ({ uri, version: 4, getValue: () => source }));
  return make({ getMirrorModels: () => models }, {
    compilerOptions: { noLib: true, types: [], strict: true },
    extraLibs: {},
  });
}

it("refreshes diagnostics only for the project with a changed declaration, preserving authored offsets", async () => {
  const worker = createWorker([alpha, beta]);
  const declaration = (type: string, version: number) => ({
    content: "\nexport {};\ndeclare const context: { litres: " + type + " };\n",
    version,
  });
  const update = (type: string, version: number) => worker.updateExtraLibs({
    "file:///aeolus-event-types/alpha/events.d.ts": declaration(type, version),
    "file:///aeolus-event-types/beta/events.d.ts": declaration("number", 1),
  });

  await update("number", 1);
  expect(await worker.getSemanticDiagnostics(alpha)).toEqual([]);
  expect(await worker.getSemanticDiagnostics(beta)).toEqual([]);
  const initial = worker.getScriptVersion(alpha);
  await update("string", 2);
  expect(worker.getScriptVersion(alpha)).not.toBe(initial);
  expect(await worker.getSemanticDiagnostics(alpha)).toMatchObject([{ code: 2322, start: source.indexOf("litres") }]);
  expect(await worker.getSemanticDiagnostics(beta)).toEqual([]);
  await update("number", 3);
  expect(await worker.getSemanticDiagnostics(alpha)).toEqual([]);
});

it("leaves the UI entry, unrelated projects and missing sources unchanged", async () => {
  const ui = "file:///aeolus-project/alpha/ui/index.tsx";
  const custom = "file:///aeolus-project/alpha/custom.ts";
  const worker = createWorker([ui, custom, beta]);
  await worker.updateExtraLibs({
    "file:///aeolus-event-types/alpha/events.d.ts": { content: "// " + custom + "\nexport {};\n", version: 1 },
  });
  for (const file of [ui, custom, beta]) {
    const snapshot = worker.getScriptSnapshot(file)!;
    expect(snapshot.getText(0, snapshot.getLength())).toBe(source);
    expect(worker.getScriptVersion(file)).toBe("4");
  }
  expect(worker.getScriptSnapshot(alpha)).toBeUndefined();
});
