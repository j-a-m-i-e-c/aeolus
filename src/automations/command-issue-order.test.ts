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

describe.skipIf(!nativeAvailable)("script command receipts through the real isolate", () => {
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

    const collector = new CommandResultCollector();
    const sandbox = new Sandbox({
      collector,
      commandService: { execute } as CommandService,
      deviceRegistry: { getAll: () => devices } as DeviceRegistry,
    });
    const executionLog = new ExecutionLog();
    const engine = new AutomationEngine(new EventEmitter(), { sandbox, collector, executionLog });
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
