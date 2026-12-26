import { EventEmitter } from "node:events";
import { describe, expect, it } from "vitest";
import type { DeviceRegistry } from "../core/device-registry.js";
import type { ActionResult, Device } from "../core/types.js";
import { AutomationEngine } from "./automation-engine.js";
import { CommandResultCollector } from "./command-result-collector.js";
import type { CommandService } from "./command-service.js";
import { ExecutionLog } from "./execution-log.js";
import { Sandbox } from "./sandbox.js";

const nativeAvailable = await import("isolated-vm").then(() => true, () => false);
const devices: Device[] = ["A", "B"].map(id => ({
  id, name: id, type: "light", capabilities: ["on/off"], state: {}, integration: "test", lastSeen: 1,
}));

function makeEngine(execute: CommandService["execute"]) {
  const collector = new CommandResultCollector();
  const sandbox = new Sandbox({
    collector,
    commandService: { execute } as CommandService,
    deviceRegistry: { getAll: () => devices } as DeviceRegistry,
  });
  const executionLog = new ExecutionLog();
  const engine = new AutomationEngine(new EventEmitter(), { sandbox, collector, executionLog });
  return { engine, executionLog };
}

describe.skipIf(!nativeAvailable)("script command receipts through the real isolate", () => {
  const unreadable = Object.defineProperty(new Error(), "message", {
    get() { throw new Error("private diagnostic"); },
  });
  it.each([
    ["null", null, 'devices.action("A", "on")'],
    ["undefined", undefined, 'devices.action("A", "on")'],
    ["an unreadable message", unreadable, 'devices.action("A", "on")'],
    ["an unreadable bulk error", unreadable, 'devices.actionAll(d => d.id === "A", "on")'],
  ] as const)("keeps a failure receipt when Logic catches a command rejection with %s", async (_, reason, command) => {
    const issued: string[] = [];
    const { engine, executionLog } = makeEngine(async ({ target }) => {
      issued.push(target);
      throw reason;
    });
    try {
      engine.register({
        id: "rule", topic: "", triggerType: "none", action: () => {},
        compiled_js: `automation({ actions: async () => {
          try { await ${command}; }
          catch { return; }
          await devices.action("B", "on");
        } });`,
      });
      const result = await engine.fire("rule", { topic: "", deviceId: "", state: {}, timestamp: 1 });
      expect(issued).toEqual(["A"]);
      expect(result.success).toBe(false);
      expect(result.commandResults).toEqual([
        { success: false, failureKind: "execution", error: "Command execution failed" },
      ]);
      expect(executionLog.list()[0]).toMatchObject({
        success: false, actions: [{ success: false, error: "Command execution failed" }],
      });
    } finally {
      engine.dispose();
    }
  });

  it.each([false, true])("records a rejected dispatch once and recovers on the next run (continueOnFailure=%s)", async continueOnFailure => {
    const issued: string[] = [];
    const execute: CommandService["execute"] = async ({ target }) => {
      issued.push(target);
      if (issued.length === 1) throw new Error("adapter offline");
      return { success: true, commandId: target };
    };
    const { engine, executionLog } = makeEngine(execute);
    const context = { topic: "", deviceId: "", state: {}, timestamp: 1 };
    try {
      engine.register({
        id: "rule", topic: "", triggerType: "none", action: () => {},
        compiled_js: `automation({ continueOnFailure: ${continueOnFailure}, actions: [
          async () => { await devices.action("A", "on"); },
          async () => { await devices.action("B", "on"); }
        ] });`,
      });
      const failed = await engine.fire("rule", context);
      const firstTargets = continueOnFailure ? ["A", "B"] : ["A"];
      expect(issued).toEqual(firstTargets);
      expect(failed.success).toBe(false);
      expect(failed.failureReason).toContain("adapter offline");
      expect(failed.commandResults).toEqual([
        { success: false, failureKind: "execution", error: expect.stringContaining("adapter offline") },
        ...(continueOnFailure ? [{ success: true, commandId: "B" }] : []),
      ]);

      const next = await engine.fire("rule", context);
      expect(next.executionId).not.toBe(failed.executionId);
      expect(issued).toEqual([...firstTargets, "A", "B"]);
      expect(next.success).toBe(true);
      expect(next.commandResults).toEqual([{ success: true, commandId: "A" }, { success: true, commandId: "B" }]);
      expect(executionLog.list()).toMatchObject([
        { success: true, actions: [{ success: true }, { success: true }] },
        { success: false, failureReason: failed.failureReason },
      ]);
    } finally {
      engine.dispose();
    }
  });

  it.each([
    ["parallel actions", 'Promise.all([devices.action("A", "on"), devices.action("B", "on")])'],
    ["actionAll", 'devices.actionAll(() => true, "on")'],
  ])("keeps issue order and the failing index when B finishes first in %s", async (_, body) => {
    const issued: string[] = [];
    const first: ActionResult = { commandId: "A", success: true };
    const second: ActionResult = { commandId: "B", success: false, error: "B failed" };
    let releaseFirst!: () => void;
    const held = new Promise<void>(resolve => { releaseFirst = resolve; });
    const execute: CommandService["execute"] = async ({ target }) => {
      issued.push(target);
      if (target === "A") {
        await held;
        return first;
      }
      // Let B's receipt reach the host before A settles, without a timing assumption.
      setImmediate(releaseFirst);
      return second;
    };

    const { engine, executionLog } = makeEngine(execute);
    try {
      engine.register({
        id: "rule", topic: "", triggerType: "none", action: () => {},
        compiled_js: `automation({ actions: async () => { await ${body}; } });`,
      });
      const result = await engine.fire("rule", { topic: "", deviceId: "", state: {}, timestamp: 1 });
      expect(issued).toEqual(["A", "B"]);
      expect(result.commandResults).toEqual([first, second]);
      expect(executionLog.list()[0].actions).toMatchObject([{ success: true }, { success: false, error: "B failed" }]);
      expect(result.success).toBe(false);
      expect(result.failureReason).toBe("Command 1 failed: B failed");
    } finally {
      releaseFirst();
      engine.dispose();
    }
  });
});
