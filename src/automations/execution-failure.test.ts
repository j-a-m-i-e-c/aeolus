import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { EventEmitter } from "node:events";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { AUTOMATION_COMPLETED, AUTOMATION_EXECUTION_COMPLETE, AUTOMATION_FIRED } from "../core/event-bus.js";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import { CommandResultCollector } from "./command-result-collector.js";
import { AutomationEngine } from "./automation-engine.js";
import { ExecutionLog } from "./execution-log.js";
import type { Sandbox } from "./sandbox.js";

const trigger = { deviceId: "d", topic: "tank/level", state: { value: 4 }, timestamp: 1 };

describe("Automation execution failures", () => {
  it.each([true, false])("reports a refused Logic write separately from success=%s", async success => {
    const bus = new EventEmitter();
    const completed = vi.fn();
    bus.on(AUTOMATION_COMPLETED, completed);
    const execute = vi.fn()
      .mockResolvedValueOnce({ success, dataWriteFailed: true, ...(success ? {} : { error: "Required Data Store write failed" }) })
      .mockResolvedValueOnce({ success: true });
    const history = new ExecutionLog();
    const engine = new AutomationEngine(bus, { executionLog: history, sandbox: { execute } as unknown as Sandbox });
    engine.register({ id: "r", topic: trigger.topic, action: vi.fn(), compiled_js: "run()" });
    try {
      const result = await engine.fire("r", trigger);
      expect(result).toMatchObject({ success, dataWriteFailed: true, commandResults: [] });
      expect(result).not.toHaveProperty("historyRecorded");
      expect(completed.mock.calls[0][0].result).toBe(result);
      expect(history.list()[0].success).toBe(success);
      if (!success) expect(result.failureReason).toBe("Required Data Store write failed");
      const next = await engine.fire("r", trigger);
      expect(next).not.toHaveProperty("dataWriteFailed");
    } finally {
      engine.dispose();
    }
  });

  it.each(["form", "script"])("preserves the %s result and previous history on a rejected write", async (kind) => {
    const db = new Database(":memory:");
    runMigrations(db, migrations);
    const bus = new EventEmitter();
    const completed = vi.fn();
    const metrics = vi.fn();
    bus.on(AUTOMATION_COMPLETED, completed);
    bus.on(AUTOMATION_EXECUTION_COMPLETE, metrics);
    const history = new ExecutionLog(1, db);
    const receipt = { success: true, commandId: "command-1", lifecycleState: "dispatched" };
    const action = vi.fn().mockResolvedValue(receipt);
    const execute = vi.fn().mockResolvedValue({ success: false, error: "logic failed" });
    const engine = new AutomationEngine(bus, {
      executionLog: history, sandbox: { execute } as unknown as Sandbox, gateConfig: { maxActive: 1 },
    });
    try {
      engine.register({ id: "previous", topic: trigger.topic, action: vi.fn() });
      await engine.fire("previous", trigger);
      const before = history.list();
      expect(before).toHaveLength(1);
      completed.mockClear();
      metrics.mockClear();
      engine.register({ id: "r", topic: trigger.topic, action, ...(kind === "script" ? { compiled_js: "run()" } : {}) });
      db.pragma("query_only = ON");
      const result = await engine.fire("r", trigger);
      expect(result).toMatchObject({
        executionId: expect.any(String), historyRecorded: false, success: kind === "form",
        commandResults: kind === "form" ? [receipt] : [],
        ...(kind === "script" ? { failureReason: "logic failed" } : {}),
      });
      expect(kind === "form" ? action : execute).toHaveBeenCalledTimes(1);
      expect(completed).toHaveBeenCalledTimes(1);
      expect(completed.mock.calls[0][0].result).toBe(result);
      expect(metrics).toHaveBeenCalledTimes(1);
      expect(metrics.mock.calls[0][0].status).toBe(kind === "form" ? "success" : "error");
      expect(history.list()).toEqual(before);
      expect(history.query().map(row => row.id)).toEqual([before[0].id]);

      db.pragma("query_only = OFF");
      const next = await engine.fire("r", trigger);
      expect(next).not.toHaveProperty("historyRecorded");
      expect(history.list()[0].ruleId).toBe("r");
      expect(history.query()).toHaveLength(2);
    } finally {
      engine.dispose();
      db.close();
    }
  });

  it("survives a read-only write in a fresh Node process and leaves no phantom entry on restart", () => {
    const dir = mkdtempSync(join(tmpdir(), "aeolus-history-"));
    try {
      const file = join(dir, "history.db");
      const child = fileURLToPath(new URL("../__test-helpers__/execution-history-child.ts", import.meta.url));
      const run = spawnSync(process.execPath, ["--no-node-snapshot", "--import", "tsx", child, file], {
        encoding: "utf8", timeout: 20_000, env: { ...process.env, LOG_LEVEL: "error" },
      });
      expect(run.status, run.error?.message ?? run.stderr).toBe(0);
      expect(run.stdout + run.stderr).toContain("Automation execution history write failed");
      const reopened = new Database(file, { readonly: true });
      try {
        expect(new ExecutionLog(1, reopened).list()).toEqual([]);
      } finally {
        reopened.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it.each(["form", "script"])("settles the queued %s caller and rolls back a late write failure", async kind => {
    const db = new Database(":memory:");
    runMigrations(db, migrations);
    db.exec(`CREATE TRIGGER late_failure AFTER INSERT ON execution_history
      WHEN NEW.rule_id = 'r' BEGIN SELECT RAISE(FAIL, 'test'); END`);
    const history = new ExecutionLog(1, db);
    const bus = new EventEmitter();
    const completed = vi.fn();
    bus.on(AUTOMATION_COMPLETED, completed);
    const action = vi.fn().mockResolvedValue({ success: true });
    const engine = new AutomationEngine(bus, {
      executionLog: history, sandbox: { execute: action } as unknown as Sandbox, gateConfig: { maxActive: 1 },
    });
    try {
      engine.register({ id: "first", topic: "t", action: vi.fn() });
      engine.register({ id: "r", topic: "t", action, ...(kind === "script" ? { compiled_js: "run()" } : {}) });
      const first = engine.fire("first", trigger);
      const queued = engine.fire("r", trigger);
      expect(engine.gateStats.queueDepths.r).toBe(1);
      await first;
      const result = await queued;
      expect(result).toMatchObject({ success: true, historyRecorded: false });
      expect(action).toHaveBeenCalledTimes(1);
      expect(completed).toHaveBeenCalledTimes(2);
      expect(completed.mock.calls[1][0].result).toBe(result);
      expect(history.list().map(row => row.ruleId)).toEqual(["first"]);
      expect(history.query().map(row => row.ruleId)).toEqual(["first"]);
      expect(engine.gateStats.activeCount).toBe(0);
    } finally {
      engine.dispose();
      db.close();
    }
  });

  it("keeps a silently ignored insert out of memory", () => {
    const db = new Database(":memory:");
    try {
      runMigrations(db, migrations);
      const history = new ExecutionLog(1, db);
      db.exec("CREATE TRIGGER no_history BEFORE INSERT ON execution_history BEGIN SELECT RAISE(IGNORE); END");
      expect(() => history.push({
        id: "one", ruleId: "r", ruleName: "rule", ruleType: "form", triggerTopic: "t",
        actions: [], duration: 1, timestamp: 1, success: true,
      })).toThrow();
      expect(history.list()).toEqual([]);
      expect(history.query()).toEqual([]);
    } finally {
      db.close();
    }
  });

  it("keeps the action receipt even when a synchronous metrics or completion listener throws", async () => {
    const bus = new EventEmitter();
    const history = new ExecutionLog();
    const engine = new AutomationEngine(bus, { executionLog: history });
    const action = vi.fn().mockResolvedValue({ success: true, commandId: "one" });
    const observer = vi.fn(() => { throw new Error("private details"); });
    bus.on(AUTOMATION_EXECUTION_COMPLETE, observer);
    bus.on(AUTOMATION_COMPLETED, observer);
    engine.register({ id: "r", topic: trigger.topic, action });
    try {
      const result = await engine.fire("r", trigger);
      expect(result).toMatchObject({ success: true, commandResults: [{ success: true, commandId: "one" }] });
      expect(action).toHaveBeenCalledTimes(1);
      expect(observer).toHaveBeenCalledTimes(2);
      expect(history.list()).toHaveLength(1);
    } finally {
      engine.dispose();
    }
  });

  it("closes the command collector if a sandbox rejects after dispatch", async () => {
    const collector = new CommandResultCollector();
    const execute = vi.fn(async () => {
      collector.pushCurrent({ success: true, commandId: "one" });
      throw new Error("private details");
    });
    const engine = new AutomationEngine(new EventEmitter(), { collector, sandbox: { execute } as unknown as Sandbox });
    engine.register({ id: "r", topic: trigger.topic, action: vi.fn(), compiled_js: "run()" });
    try {
      const result = await engine.fire("r", trigger);
      expect(result).toMatchObject({
        success: false, failureReason: "Sandbox outcome unavailable", commandResults: [{ commandId: "one" }],
      });
      expect(collector.close(result.executionId)).toEqual([]);
      expect(execute).toHaveBeenCalledTimes(1);
    } finally {
      engine.dispose();
    }
  });

  it("settles a manual request even when execution unexpectedly throws", async () => {
    const bus = new EventEmitter();
    const engine = new AutomationEngine(bus);
    const action = vi.fn();
    engine.register({ id: "r", topic: trigger.topic, action });
    bus.once(AUTOMATION_FIRED, () => { throw new Error("private details"); });
    try {
      const result = await engine.fire("r", trigger);
      expect(result).toMatchObject({ success: false, failureReason: expect.stringMatching(/outcome unavailable/i) });
      expect(JSON.stringify(result)).not.toContain("private details");
      expect(action).not.toHaveBeenCalled();
      expect((await engine.fire("r", trigger)).success).toBe(true);
      expect(action).toHaveBeenCalledTimes(1);
    } finally {
      engine.dispose();
    }
  });
});
