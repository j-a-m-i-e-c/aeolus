// Real isolate, disposable SQLite, and no network or device effects.
import { EventEmitter } from "node:events";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CommandResultCollector } from "../automations/command-result-collector.js";
import { Sandbox, type SandboxDeps } from "../automations/sandbox.js";
import { DataStore } from "../data-store/data-store.js";
import logger from "../logger.js";

vi.mock("../logger.js", () => ({
  default: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

const available = await import("isolated-vm").then(() => true, () => false);
const context = { topic: "test", deviceId: "test", timestamp: 1, state: {} };
const requiredFailure = {
  success: false, reason: "runtime", error: "Required Data Store write failed", dataWriteFailed: true,
};

describe.skipIf(!available)("Logic collection outcomes", () => {
  let db: InstanceType<typeof Database>;
  let dataStore: DataStore;
  let sandbox: Sandbox;
  const notified = vi.fn();

  function createSandbox(overrides: Partial<SandboxDeps> = {}) {
    return new Sandbox({
      commandService: { execute: vi.fn() } as unknown as SandboxDeps["commandService"],
      deviceRegistry: { getAll: () => [] } as unknown as SandboxDeps["deviceRegistry"],
      dataStore,
      ...overrides,
    });
  }

  beforeEach(() => {
    vi.clearAllMocks();
    db = new Database(":memory:");
    const bus = new EventEmitter();
    bus.on("data-store:write", notified);
    dataStore = new DataStore(db, bus, { enabled: true, maxCollections: 1 });
    sandbox = createSandbox();
  });

  afterEach(() => {
    dataStore.dispose();
    db.close();
  });

  it("returns true on admission and false on refusal, then continues and reports only one warning", async () => {
    const result = await sandbox.execute(`
      if (db.write("tank", { n: 1 }, { required: true }) !== true) throw Error("expected true");
      if (db.write("excess", { n: 2 }) !== false) throw Error("expected false");
      db.write("excess", { n: 3 });
      db.write("tank", { n: 4 }, { tags: { site: "east" }, timestamp: 123 });
    `, context, "r");
    expect(result).toEqual({ success: true, dataWriteFailed: true });
    expect(notified).toHaveBeenCalledTimes(2);
    expect(notified.mock.calls[1][0].record).toMatchObject({ payload: { n: 4 }, tags: { site: "east" }, timestamp: 123 });
    expect(vi.mocked(logger.warn).mock.calls.filter(([, msg]) => String(msg).includes("db.write"))).toHaveLength(1);
    expect(await sandbox.execute('db.write("tank", { n: 5 })', context, "r")).toEqual({ success: true });
  });

  it("keeps a required write successful when its notification throws after commit", async () => {
    notified.mockImplementationOnce(() => { throw new Error("observer failed"); });
    const result = await sandbox.execute(`
      if (!db.write("tank", { litres: 420 }, { required: true })) throw Error("lost write");
    `, context, "r");
    expect(result).toEqual({ success: true });
    expect(notified).toHaveBeenCalledOnce();
    expect(dataStore.query("tank")).toMatchObject({ total: 1, records: [{ payload: { litres: 420 } }] });
    expect(logger.error).toHaveBeenCalledWith(
      expect.objectContaining({ event: "data-store:write" }), "Data Store notification failed after commit",
    );
  });

  it.each(["direct", "automation"])("stops %s Logic at a required failure without exposing database details", async mode => {
    db.exec("CREATE TEMP TRIGGER reject BEFORE INSERT ON ds_records BEGIN SELECT RAISE(ABORT, 'private storage details'); END");
    const action = 'db.write("private collection", { data: "private reading" }, { required: true });';
    const code = mode === "direct"
      ? action + 'throw Error("ran beyond required failure")'
      : `automation({ actions: [async () => { ${action} }, () => { throw Error("ran next action"); }] });`;
    expect(await sandbox.execute(code, context, "r")).toEqual(requiredFailure);
    expect(notified).not.toHaveBeenCalled();
    expect(JSON.stringify([vi.mocked(logger.warn).mock.calls, vi.mocked(logger.error).mock.calls])).not.toContain("private");
  });

  it("allows a caught failure to continue without losing the warning", async () => {
    dataStore.createCollection("tank");
    const result = await sandbox.execute(`
      try { db.write("extra", { n: 1 }, { required: true }); }
      catch (error) { db.write("tank", { message: error.message }); }
    `, context, "r");
    expect(result).toEqual({ success: true, dataWriteFailed: true });
    expect(notified).toHaveBeenCalledTimes(1);
    expect(notified.mock.calls[0][0].record.payload).toEqual({ message: requiredFailure.error });
  });

  it("keeps simultaneous scoped runs isolated and refuses deleted or out-of-scope writes", async () => {
    const box = createSandbox({ scopeResolver: {
      resolve: () => ({ kind: "scoped", tabId: "t", collections: new Set(["tank"]), deviceIds: new Set() }),
      exists: id => id !== "deleted",
    } });
    const code = 'db.write("tank", { n: 1 });';
    const results = await Promise.all([
      box.execute(code, context, "deleted"),
      box.execute(code, context, "live"),
      box.execute('db.write("denied", { n: 1 }, { required: true });', context, "live"),
    ]);
    expect(results).toEqual([{ success: true, dataWriteFailed: true }, { success: true }, requiredFailure]);
    expect(notified).toHaveBeenCalledTimes(1);
    expect(dataStore.listCollections().map(c => c.name)).toEqual(["tank"]);
  });

  it("shows only assigned collections and queries their matching records in scoped Logic", async () => {
    dataStore.updateConfig({ maxCollections: 2 });
    dataStore.write("tank", { litres: 420 }, { tags: { site: "east" }, timestamp: 1 });
    dataStore.write("tank", { litres: 580 }, { tags: { site: "west" }, timestamp: 2 });
    dataStore.write("pump", { on: true });
    const box = createSandbox({ scopeResolver: {
      resolve: () => ({ kind: "scoped", tabId: "t", collections: new Set(["tank"]), deviceIds: new Set() }),
    } });
    const result = await box.execute(`
      const visible = db.collections();
      if (visible.length !== 1 || visible[0].name !== "tank" || visible[0].recordCount !== 2) {
        throw Error("wrong collection metadata");
      }
      const east = db.query("tank", { tags: { site: "east" } });
      if (east.total !== 1 || east.records.length !== 1 || east.records[0].payload.litres !== 420) {
        throw Error("wrong filtered reading");
      }
      const hidden = db.query("pump");
      if (hidden.total !== 0 || hidden.records.length !== 0) throw Error("unexpected reading");
    `, context, "scoped");
    expect(result).toEqual({ success: true });

    expect(await sandbox.execute(`
      if (db.collections().length !== 2 || !db.query("pump").records[0].payload.on) {
        throw Error("unrestricted reading missing");
      }
    `, context, "unrestricted")).toEqual({ success: true });
  });

  it("returns empty results when history becomes unavailable during a run", async () => {
    notified.mockImplementationOnce(() => db.close());
    const result = await sandbox.execute(`
      db.write("tank", { litres: 420 }, { required: true });
      const page = db.query("tank");
      if (page.total !== 0 || page.records.length !== 0) throw Error("unavailable query returned data");
      if (db.collections().length !== 0) throw Error("unavailable list returned metadata");
    `, context, "r");
    expect(result).toEqual({ success: true });
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ ruleId: "r" }), "[sandbox] db.query failed");
    expect(logger.error).toHaveBeenCalledWith(expect.objectContaining({ ruleId: "r" }), "[sandbox] db.collections failed");
  });

  it("marks a serialization refusal without sending a partial payload", async () => {
    const result = await sandbox.execute(`
      const row = {};
      row.self = row;
      if (db.write("tank", row) !== false) throw Error("unexpected admission");
      db.write("tank", { n: 2 }, { required: true, tags: row });
    `, context, "r");
    expect(result).toEqual(requiredFailure);
    expect(notified).not.toHaveBeenCalled();
  });

  it("warns if the store becomes disabled between writes", async () => {
    notified.mockImplementationOnce(() => dataStore.disable());
    const result = await sandbox.execute(`
      db.write("tank", { n: 1 });
      if (db.write("tank", { n: 2 }) !== false) throw Error("expected false");
    `, context, "r");
    expect(result).toEqual({ success: true, dataWriteFailed: true });
    expect(notified).toHaveBeenCalledTimes(1);
  });

  it("keeps the optional db API absent when disabled at startup", async () => {
    dataStore.disable();
    expect(await sandbox.execute('if (typeof db !== "undefined") throw Error("unexpected db");', context, "r"))
      .toEqual({ success: true });
  });

  it("preserves an earlier pending command receipt when a top-level required write throws", async () => {
    dataStore.createCollection("tank");
    const collector = new CommandResultCollector();
    collector.open("execution");
    const receipt = { success: true, commandId: "one" };
    const execute = vi.fn(async () => {
      await new Promise(resolve => setTimeout(resolve, 20));
      return receipt;
    });
    const box = createSandbox({ commandService: { execute } as unknown as SandboxDeps["commandService"], collector });
    const result = await collector.context.run("execution", () => box.execute(`
      devices.action("pump", "on");
      db.write("extra", { n: 1 }, { required: true });
      devices.action("pump", "off");
    `, context, "r"));
    expect(result).toEqual(requiredFailure);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(collector.close("execution")).toEqual([receipt]);
  });
});
