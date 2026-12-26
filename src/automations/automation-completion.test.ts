// Exercise the real isolate, host callbacks, engine and history. Advance the
// completion timer only once the host has installed it. Native V8 stays real.
import { EventEmitter } from "node:events";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DeviceRegistry } from "../core/device-registry.js";
import { AUTOMATION_COMPLETED, AUTOMATION_EXECUTION_COMPLETE } from "../core/event-bus.js";
import type { ActionResult } from "../core/types.js";
import type { DataStore } from "../data-store/data-store.js";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import { AutomationEngine } from "./automation-engine.js";
import { CommandResultCollector } from "./command-result-collector.js";
import type { CommandService } from "./command-service.js";
import { ExecutionLog } from "./execution-log.js";
import logger from "../logger.js";
import { ACTION_DRAIN_BUDGET_MS, Sandbox } from "./sandbox.js";

const nativeAvailable = await import("isolated-vm").then(() => true, () => false);
const context = { topic: "", deviceId: "", state: {}, timestamp: 1 };

function start(compiled_js: string, executionLog = new ExecutionLog()) {
  const bus = new EventEmitter();
  const completed = vi.fn();
  const metrics = vi.fn();
  bus.on(AUTOMATION_COMPLETED, completed);
  bus.on(AUTOMATION_EXECUTION_COMPLETE, metrics);
  const collector = new CommandResultCollector();
  let release!: (receipt: ActionResult) => void;
  const held = new Promise<ActionResult>(resolve => { release = resolve; });
  const listCollections = vi.fn(() => []);
  const execute = vi.fn<CommandService["execute"]>(async ({ target }) => {
    if (target === "held") return held;
    if (target === "broken") throw Object.defineProperty(new Error(), "message", {
      get() { throw new Error("private diagnostic"); },
    });
    if (target === "bad") return { success: false, commandId: target, error: "refused" };
    return { success: true, commandId: target };
  });
  const sandbox = new Sandbox({
    collector,
    dataStore: {
      isEnabled: () => true,
      listCollections,
      write: () => { throw new Error("store full"); },
    } as unknown as DataStore,
    commandService: { execute } as unknown as CommandService,
    deviceRegistry: { getAll: () => [{ id: "held" }, { id: "broken" }] } as unknown as DeviceRegistry,
  });
  const engine = new AutomationEngine(bus, { sandbox, collector, executionLog });
  engine.register({ id: "r", topic: "", triggerType: "none", compiled_js, action: () => {} });
  const run = engine.fire("r", context);
  return { engine, collector, executionLog, run, release, execute, completed, metrics, listCollections };
}

describe.skipIf(!nativeAvailable)("automation completion deadline", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date", "performance"] });
  });
  afterEach(() => { vi.useRealTimers(); });

  it.each([
    ["a body without commands", "automation({actions: async () => { await new Promise(() => {}); }});", 0],
    ["an awaited command", 'automation({actions: async () => { await devices.action("held","on"); }});', 1],
    ["an imperative command", 'devices.action("held","on");', 1],
  ] as const)("reports an incomplete run for %s", async (_, source, calls) => {
    const f = start(source);
    try {
      await vi.waitFor(() => {
        expect(f.execute).toHaveBeenCalledTimes(calls);
        expect(vi.getTimerCount()).toBeGreaterThan(0);
      });
      await vi.advanceTimersByTimeAsync(ACTION_DRAIN_BUDGET_MS);
      const result = await f.run;
      expect(result.success).toBe(false);
      expect(result.failureReason).toMatch(/completion timed out/i);
      expect(result.commandResults).toEqual([]);
      expect(f.executionLog.list()).toMatchObject([{ success: false, failureReason: result.failureReason, actions: [] }]);
      expect(f.completed.mock.calls[0][0].result).toBe(result);
      expect(f.metrics.mock.calls[0][0].status).toBe("error");
      f.release({ success: false, commandId: "late", error: "late failure" });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(f.collector.close(result.executionId)).toEqual([]);
      expect(f.execute).toHaveBeenCalledTimes(calls);
      expect(f.completed).toHaveBeenCalledTimes(1);
      expect(f.executionLog.list()).toHaveLength(1);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      f.engine.dispose();
    }
  });

  it.each(["before", "after"])("keeps bulk rejection immediate when the other receipt arrives %s the deadline", async when => {
    const db = new Database(":memory:");
    runMigrations(db, migrations, { skipCheckpoint: true });
    const f = start(`automation({actions: async () => {
      try { await devices.actionAll(() => true, "on"); }
      catch { db.collections(); return; }
      await devices.action("unexpected", "on");
    }});`, new ExecutionLog(20, db));
    const held = { success: true, commandId: "held" };
    const failed = { success: false, failureKind: "execution", error: "Command execution failed" };
    try {
      // A read from the catch block proves Logic continued while the first device was pending.
      await vi.waitFor(() => {
        expect(f.listCollections).toHaveBeenCalledOnce();
        expect(vi.getTimerCount()).toBeGreaterThan(0);
      });
      await vi.advanceTimersByTimeAsync(ACTION_DRAIN_BUDGET_MS / 2);
      expect(f.completed).not.toHaveBeenCalled();
      expect(f.executionLog.list()).toHaveLength(0);
      if (when === "before") f.release(held);
      else await vi.advanceTimersByTimeAsync(ACTION_DRAIN_BUDGET_MS / 2);

      const result = await f.run;
      expect(result.success).toBe(false);
      expect(result.commandResults).toEqual(when === "before" ? [held, failed] : [failed]);
      if (when === "before") expect(result.failureReason).toBe("Command 1 failed: Command execution failed");
      else expect(result.failureReason).toMatch(/completion timed out/i);
      const persisted = new ExecutionLog(20, db).list();
      const refusal = { success: false, error: failed.error };
      expect(persisted).toMatchObject([{
        success: false, actions: when === "before" ? [{ success: true }, refusal] : [refusal],
      }]);
      if (when === "after") {
        f.release(held);
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(new ExecutionLog(20, db).list()).toEqual(persisted);
      }
      expect(vi.getTimerCount()).toBe(0);
      expect(f.completed).toHaveBeenCalledOnce();
      expect(f.execute.mock.calls.map(([action]) => action.target)).toEqual(["held", "broken"]);
    } finally {
      f.release(held);
      f.engine.dispose();
      db.close();
    }
  });

  it.each(["before", "after"])("keeps a top-level error when the receipt arrives %s the deadline", async when => {
    const logError = vi.spyOn(logger, "error").mockImplementation(() => {});
    const f = start(`
      devices.action("held", "on");
      log.error("unexpected device state");
      throw new Error("stopped after issue");
    `);
    const receipt = { success: true, commandId: "held" };
    try {
      // The synchronous log crosses the host boundary while the command is still pending.
      await vi.waitFor(() => {
        expect(logError).toHaveBeenCalledWith({ ruleId: "r" }, "[script] unexpected device state");
        expect(f.execute).toHaveBeenCalledOnce();
        expect(f.completed.mock.calls.length + vi.getTimerCount()).toBeGreaterThan(0);
      }, { interval: 0 }); // Poll the real isolate without moving the fake host clock.
      await vi.advanceTimersByTimeAsync(ACTION_DRAIN_BUDGET_MS - 1);
      expect(f.completed).not.toHaveBeenCalled();
      if (when === "before") f.release(receipt);
      else await vi.advanceTimersByTimeAsync(1);
      const result = await f.run;
      expect(result.success).toBe(false);
      expect(result.failureReason).toContain("stopped after issue");
      expect(result.commandResults).toEqual(when === "before" ? [receipt] : []);
      if (when === "after") {
        expect(result.failureReason).toMatch(/completion timed out/i);
        f.release(receipt);
        await new Promise<void>(resolve => setImmediate(resolve));
        expect(result.commandResults).toEqual([]);
      } else expect(result.failureReason).not.toMatch(/completion timed out/i);
      expect(f.executionLog.list()).toMatchObject([{ success: false, failureReason: result.failureReason }]);
      expect(f.execute).toHaveBeenCalledOnce();
      expect(f.completed).toHaveBeenCalledOnce();
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      logError.mockRestore();
      f.release(receipt);
      f.engine.dispose();
    }
  });

  it("keeps a top-level required write failure if an issued command never settles", async () => {
    const f = start('devices.action("held","on"); db.write("level", {}, { required: true });');
    try {
      await vi.waitFor(() => {
        expect(f.execute).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBeGreaterThan(0);
      });
      await vi.advanceTimersByTimeAsync(ACTION_DRAIN_BUDGET_MS);
      const result = await f.run;
      expect(result).toMatchObject({ success: false, dataWriteFailed: true, commandResults: [] });
      expect(result.failureReason).toContain("Required Data Store write failed");
      expect(result.failureReason).toMatch(/completion timed out/i);
      expect(f.execute).toHaveBeenCalledTimes(1);
    } finally {
      f.release({ success: true, commandId: "held" });
      f.engine.dispose();
    }
  });

  it("retains settled receipts when an earlier command is still outstanding", async () => {
    const db = new Database(":memory:");
    runMigrations(db, migrations, { skipCheckpoint: true });
    const f = start(`automation({actions: async () => {
      await Promise.all([devices.action("held","on"), devices.action("ok","on"), devices.action("bad","on")]);
    }});`, new ExecutionLog(20, db));
    try {
      await vi.waitFor(() => {
        expect(f.execute).toHaveBeenCalledTimes(3);
        expect(vi.getTimerCount()).toBeGreaterThan(0);
      });
      await vi.advanceTimersByTimeAsync(ACTION_DRAIN_BUDGET_MS);
      const result = await f.run;
      expect(result.success).toBe(false);
      expect(result.failureReason).toMatch(/completion timed out/i);
      expect(result.failureReason).toContain("refused");
      expect(result.failureReason).not.toMatch(/command \d/i);
      expect(result.commandResults.map(r => r.commandId)).toEqual(["ok", "bad"]);
      const persisted = new ExecutionLog(20, db).list();
      expect(persisted).toMatchObject([{
        success: false,
        failureReason: result.failureReason,
        actions: [{ success: true }, { success: false, error: "refused" }],
      }]);
      f.release({ success: true, commandId: "held" });
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(new ExecutionLog(20, db).list()).toEqual(persisted);
      expect(f.execute).toHaveBeenCalledTimes(3);
      expect(result.commandResults).toHaveLength(2);
      expect(f.collector.close(result.executionId)).toEqual([]);
    } finally {
      f.engine.dispose();
      db.close();
    }
  });
});
