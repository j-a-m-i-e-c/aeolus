// Only explicitly marked project files are compiled. Logic and handlers run in
// real isolates with in-memory SQLite, no broker and no outbound transport.
import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createTestDatabase } from "../__test-helpers__/database-factory.js";
import { compileAutomationProject, type AutomationProjectFile } from "../automations/automation-project.js";
import { AutomationStateStore } from "../automations/automation-state-store.js";
import { Sandbox, type SandboxDeps } from "../automations/sandbox.js";
import { DataStore } from "../data-store/data-store.js";
import { invokeApiHandler } from "../project-api/api-sandbox.js";
import { matchApiRoute, responseValidator } from "../project-api/manifest.js";
import { SharedStateStore } from "../shared-state/shared-state-store.js";

const native = await import("isolated-vm").then(() => true, error => {
  if (process.env.GITHUB_ACTIONS === "true") throw error;
  return false;
});

async function example(document: string, name: string, paths: string[]) {
  const lines = readFileSync(resolve(import.meta.dirname, "../..", document), "utf8").split(/\r?\n/);
  const files: AutomationProjectFile[] = [];
  for (const [i, line] of lines.entries()) {
    const marker = /^<!-- example: ([\w-]+) ([\w./-]+) -->$/.exec(line);
    if (!marker || marker[1] !== name) continue;
    const where = `${document}:${i + 1} (${name})`;
    expect(lines[i + 1], where).toMatch(/^```(?:ts|tsx|json)$/);
    const end = lines.indexOf("```", i + 2);
    expect(end, where).toBeGreaterThan(i + 2);
    files.push({ path: marker[2]!, content: lines.slice(i + 2, end).join("\n") });
  }
  expect(files.map(file => file.path).sort(), `${document} (${name})`).toEqual(paths.sort());
  return compileAutomationProject({ files });
}

function fixture(compiledJs: string, recording = false) {
  const db = createTestDatabase();
  const state = new AutomationStateStore(db);
  const shared = new SharedStateStore(db);
  const history = new DataStore(db, new EventEmitter(), { enabled: recording, maxCollections: 1 });
  onTestFinished(() => { history.dispose(); db.close(); });

  const execute = vi.fn<SandboxDeps["commandService"]["execute"]>()
    .mockResolvedValue({ success: false, error: "Simulated refusal" });
  const request = vi.fn(async () => { throw new Error("No HTTP in documentation fixtures"); });
  const sandbox = new Sandbox({
    commandService: { execute } as unknown as SandboxDeps["commandService"],
    deviceRegistry: { getAll: () => [] } as unknown as SandboxDeps["deviceRegistry"],
    networking: { request }, stateStore: state, sharedStateStore: shared, dataStore: history,
  });
  const run = (payload: Record<string, unknown> = {}) => sandbox.execute(compiledJs, {
    topic: "ui/example/sample", deviceId: "ui-example", state: payload, timestamp: Date.now(),
  }, "example");
  return { db, state, shared, history, run, execute, request };
}

describe.skipIf(!native)("runnable documentation", () => {
  it("the README stores the simulated level, ignores bad readings and sends no commands", async () => {
    const project = await example("README.md", "reading", ["logic/index.ts", "ui/index.tsx"]);
    expect(project.compiledUi).toBeTruthy();
    const { db, run, execute, request } = fixture(project.compiledJs);
    for (const level of [42, "55", -1, 101, null]) {
      expect(await run({ level })).toEqual({ success: true });
    }
    const reopened = new AutomationStateStore(db);
    reopened.loadFromDb();
    expect(reopened.getAll("example")).toEqual({ level: 42 });
    expect(execute).not.toHaveBeenCalled();
    expect(request).not.toHaveBeenCalled();
  });

  it.each(["disabled", "enabled", "full"])("keeps the current reading with history %s", async mode => {
    const project = await example("docs/reference/data-and-storage.md", "history", ["logic/index.ts"]);
    const { shared, history, run } = fixture(project.compiledJs, mode !== "disabled");
    if (mode === "full") history.write("other", { sample: 1 });
    expect(await run({ battery: 72 })).toEqual(mode === "full"
      ? { success: true, dataWriteFailed: true }
      : { success: true });
    expect(shared.get("bunker-summary", "power")).toEqual({ battery: 72 });
    const records = history.query("bunker-power-history", { limit: 1 });
    if (mode === "enabled") expect(records).toMatchObject({ total: 1, records: [{ payload: { battery: 72 } }] });
    else expect(records).toMatchObject({ total: 0 });
  });

  it("serves the tank walkthrough only for a valid, recent sample of the requested tank", async () => {
    const project = await example("docs/reference/project-apis.md", "tank-api", [
      "logic/index.ts", "ui/index.tsx", "api/routes.json", "api/handlers.ts",
    ]);
    expect(project.compiledUi).toBeTruthy();
    const api = project.api!;
    const { state, run } = fixture(project.compiledJs);
    async function get(path: string) {
      const { route, params } = matchApiRoute(api.routes, path)!;
      expect(route.id).toBe("tank-status");
      const result = await invokeApiHandler(api.bundle, route.handler, { routeId: route.id, params }, {
        get: key => state.get("example", key), getAll: () => state.getAll("example"),
      });
      if (result.ok && result.status === 200) expect(responseValidator(route)(result.body)).toBe(true);
      return result;
    }

    const unavailable = { ok: true, status: 404, body: { error: "Reading unavailable" } };
    expect(await get("/tanks/main")).toMatchObject(unavailable);
    expect(await run()).toEqual({ success: true });
    expect(await get("/tanks/main")).toMatchObject({ ok: true, status: 200, body: { levelPercent: 55, pumpRunning: false } });
    expect(await get("/tanks/other")).toMatchObject({ ok: true, status: 404, body: { error: "Tank not found" } });

    const sample = { levelPercent: 0, pumpRunning: false, observedAt: Date.now() };
    state.set("example", "mainTank", sample);
    expect(await get("/tanks/main")).toMatchObject({ ok: true, status: 200, body: { levelPercent: 0, pumpRunning: false } });
    for (const change of [
      { levelPercent: 101 }, { pumpRunning: undefined },
      { observedAt: sample.observedAt - 301_000 }, { observedAt: sample.observedAt + 60_000 },
    ]) {
      state.set("example", "mainTank", { ...sample, ...change });
      expect(await get("/tanks/main")).toMatchObject(unavailable);
    }
  });

  it("the microcontroller example fails on a refused action without resending", async () => {
    const project = await example("docs/MICROCONTROLLERS.md", "extractor", ["logic/index.ts"]);
    const { run, execute } = fixture(project.compiledJs);
    expect(await run()).toMatchObject({ success: false, error: "Simulated refusal" });
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute.mock.calls[0]![0]).toMatchObject({
      type: "device_action", target: "switch-workshop-extractor-state",
      params: { actionType: "command", payload: { on: true } },
    });
  });
});
