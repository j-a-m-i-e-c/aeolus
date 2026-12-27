// Linux/native integration proof for the authored-Logic V8 boundary.
// This is intentionally separate from the pure sandbox tests: it must actually
// instantiate isolated-vm, run the bootstrap, and cross a host callback.

import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { AutomationEngine } from "../automations/automation-engine.js";
import { CommandService, handleDeviceAction } from "../automations/command-service.js";
import { ActionRouter } from "../connectors/action-router.js";
import { ExecutionLog } from "../automations/execution-log.js";
import { Sandbox } from "../automations/sandbox.js";
import type { ActionResult, Device } from "../core/types.js";
import { CommandResultCollector } from "../automations/command-result-collector.js";

let isolatedVmAvailable = true;
try {
  await import("isolated-vm");
} catch (error) {
  // A broken native installation must fail hosted validation, even if other
  // suites also make their isolate tests optional for local development.
  if (process.env.GITHUB_ACTIONS === "true") throw error;
  isolatedVmAvailable = false;
}

const realIt = isolatedVmAvailable ? it : it.skip;

const devices: Device[] = [
  { id: "light-1", name: "Light", type: "light", capabilities: ["on/off"], state: { on: false }, integration: "test", lastSeen: 1 },
  { id: "sensor-1", name: "Sensor", type: "sensor", capabilities: [], state: { value: 1 }, integration: "test", lastSeen: 1 },
];

function makeSandbox(results: string[] = [], collector?: CommandResultCollector): Sandbox {
  const commandService = {
    execute: async (action: { target: string; params: Record<string, unknown> }): Promise<ActionResult> => {
      results.push(`${action.target}:${String(action.params.actionType)}`);
      return { success: true, lifecycleState: "DISPATCHED", commandId: `cmd-${results.length}` };
    },
  };
  return new Sandbox({
    commandService: commandService as never,
    deviceRegistry: { getAll: () => devices } as never,
    collector,
    // Deliberately omit Data Store and Automation Events: optional capabilities
    // must not make otherwise-valid Logic fail during bootstrap.
  });
}

describe("real isolated-vm automation boundary", () => {
  realIt.each([
    { secondId: null, failureKind: "invalid_params", error: "Invalid devices.actionAll() matched device list" },
    { secondId: "light-3", failureKind: "unauthorized", error: "Device 'light-3' is outside this automation's scope" },
  ])("refuses the entire bulk selection before dispatch for a $failureKind target", async ({ secondId, failureKind, error }) => {
    const lights = ["light-1", "light-2", "light-3"].map(id => ({ ...devices[0]!, id }));
    const execute = vi.fn<CommandService["execute"]>().mockResolvedValue({ success: true });
    const collector = new CommandResultCollector();
    const sandbox = new Sandbox({
      commandService: { execute } as never,
      deviceRegistry: { getAll: () => lights } as never,
      scopeResolver: {
        resolve: () => ({
          kind: "scoped", tabId: "tab-1", deviceIds: new Set(["light-1", "light-2"]), collections: new Set(),
        }),
      },
      collector,
    });

    const executionId = "bulk-selection";
    collector.open(executionId);
    const result = await collector.context.run(executionId, () => sandbox.execute(`
      automation({ actions: [async () => {
        const snapshot = devices.list();
        if (snapshot.map(d => d.id).join(",") !== "light-1,light-2") throw new Error("incorrect inventory");
        // Only the isolate's copy changes. The valid first target must stay untouched.
        snapshot[1].id = ${JSON.stringify(secondId)};
        const bulk = await devices.actionAll(() => true, "on");
        if (bulk.error !== ${JSON.stringify(error)} || bulk.total !== 0 || bulk.results.length !== 0) {
          throw new Error("expected a whole-call refusal");
        }
      }, () => { throw new Error("continued after a refused command"); }] });
    `, { topic: "manual/test", deviceId: "", state: {}, timestamp: 1 }, "rule-bulk-scope"));

    expect(result).toEqual({ success: true });
    expect(execute).not.toHaveBeenCalled();
    expect(lights.map(light => light.id)).toEqual(["light-1", "light-2", "light-3"]);
    expect(collector.close(executionId)).toEqual([{ success: false, failureKind, error }]);
  });

  realIt("exposes field origins only for devices visible to Logic", async () => {
    const deviceRegistry = { getAll: () => devices.map(device => ({
      ...device, lastReportAt: 101, reportTimeoutSeconds: 30,
      stateProvenance: { value: { origin: "connector", receivedAt: 101, sourceAt: 99 } },
    })) };
    const sandbox = new Sandbox({
      commandService: { execute: vi.fn() } as never, deviceRegistry: deviceRegistry as never,
      scopeResolver: { resolve: () => ({
        kind: "scoped", tabId: "tab-1", deviceIds: new Set(["sensor-1"]), collections: new Set(),
      }) },
    });
    const result = await sandbox.execute(`
      const sample = devices.get("sensor-1");
      const field = sample.stateProvenance.value;
      if (sample.reportTimeoutSeconds !== 30 || sample.reportingStatus !== "overdue" ||
          devices.filter(d => d.reportingStatus === "overdue").length !== 1) throw new Error("lost reporting status");
      if (devices.list().length !== 1 || devices.get("light-1")) throw new Error("wrong scope");
      if (field.origin !== "connector" || field.sourceAt !== 99 ||
          field.receivedAt !== 101 || sample.lastReportAt !== 101) throw new Error("lost origin");
    `, { topic: "manual/test", deviceId: "", state: {}, timestamp: 200 }, "read-provenance");
    expect(result).toEqual({ success: true });
  });

  realIt("hides Node globals and boots without optional db/events capabilities", async () => {
    const sandbox = makeSandbox();
    const result = await sandbox.execute(`
      if (typeof process !== "undefined" || typeof require !== "undefined") {
        throw new Error("Node globals leaked into isolate");
      }
      if (typeof db !== "undefined" || typeof events !== "undefined") {
        throw new Error("missing optional capabilities were fabricated");
      }
      automation({ actions: [async function run() { log.info("isolated"); }] });
    `, { topic: "manual/test", deviceId: "", state: {}, timestamp: Date.now() }, "rule-isolate-globals");

    expect(result).toEqual({ success: true });
  });

  realIt("crosses async device commands and keeps actionAll predicates inside the isolate", async () => {
    const calls: string[] = [];
    const sandbox = makeSandbox(calls);
    const result = await sandbox.execute(`
      automation({ actions: [async function run() {
        const one = await devices.action("light-1", "on");
        if (!one.success) throw new Error("single command failed");

        const bulk = await devices.actionAll(
          function (device) { return device.type === "light"; },
          "off"
        );
        if (bulk.error || bulk.total !== 1 || bulk.succeeded !== 1 || bulk.failed !== 0) {
          throw new Error("unexpected bulk result: " + JSON.stringify(bulk));
        }
      }] });
    `, { topic: "manual/test", deviceId: "", state: {}, timestamp: Date.now() }, "rule-isolate-command");

    expect(result).toEqual({ success: true });
    expect(calls).toEqual(["light-1:on", "light-1:off"]);
  });

  realIt.each([
    ["single", false], ["bulk", false], ["single", true], ["bulk", true],
  ] as const)("preserves a failed %s receipt with non-JSON connector data (continueOnFailure=%s)", async (kind, allowNext) => {
    const data: Record<string, unknown> = {};
    if (kind === "single") data.value = 42n;
    else data.self = data;
    const failed: ActionResult = {
      success: false, commandId: "first", error: "not observed", lifecycleState: "TIMED_OUT", data,
      failureKind: "execution", correlationId: "request-1", commandHistoryRecorded: false,
    };
    const sibling = { success: true, commandId: "second", data: { level: 12 } };
    const execute = vi.fn<CommandService["execute"]>().mockResolvedValueOnce(failed).mockResolvedValue(sibling);
    const collector = new CommandResultCollector();
    const sandbox = new Sandbox({
      commandService: { execute } as never,
      deviceRegistry: { getAll: () => devices } as never,
      collector,
    });
    collector.open("transfer");
    const result = await collector.context.run("transfer", () => sandbox.execute(`
      automation({ continueOnFailure: ${allowNext}, actions: [async () => {
        const bulk = ${kind === "bulk"};
        const result = bulk ? await devices.actionAll(() => true, "on") : await devices.action("light-1", "on");
        // The default path relies solely on automation() to stop the next action.
        // With continueOnFailure enabled, inspect the copy that Logic receives too.
        if (!${allowNext}) return;
        const first = bulk ? result.results[0] : result;
        if (first.success !== false || first.commandId !== "first" || first.error !== "not observed"
            || first.failureKind !== "execution" || first.correlationId !== "request-1"
            || first.commandHistoryRecorded !== false || first.lifecycleState !== "TIMED_OUT" || "data" in first) throw new Error("lost receipt");
        if (bulk && (result.failed !== 1 || result.succeeded !== 1 || first.deviceId !== "light-1"
            || result.results[1].data.level !== 12)) throw new Error("lost sibling result");
      }, () => devices.action("light-1", "off")] });
    `, { topic: "manual", deviceId: "", state: {}, timestamp: 1 }, "rule"));
    const receipts = collector.close("transfer");
    expect(result).toEqual({ success: true });
    expect(receipts[0]).toBe(failed);
    expect(receipts[0]?.data).toBe(data);
    expect(execute.mock.calls.map(([action]) => action.params.actionType)).toEqual([
      "on", ...(kind === "bulk" ? ["on"] : []), ...(allowNext ? ["off"] : []),
    ]);
    expect(receipts).toHaveLength(execute.mock.calls.length);
  });

  realIt.each(["BigInt", "cycle"])("stops the next action when a connector throws a %s message", async (kind) => {
    const cycle: Record<string, unknown> = {};
    cycle.self = cycle;
    const execute = vi.fn().mockRejectedValue({ message: kind === "cycle" ? cycle : 42n });
    const registry = {
      getAll: () => devices,
      getById: (id: string) => devices.find(device => device.id === id),
      getRegistration: () => 1,
    };
    const owner = { record: { connectorType: "test" }, connector: { execute } };
    const router = new ActionRouter(
      new Map([["test", owner as never]]), registry as never, { getModule: () => undefined } as never, () => {},
    );
    const commandService = new CommandService({
      connectorManager: router as never, mqttService: {} as never, logger: { error: vi.fn() } as never,
    });
    commandService.registerHandler("device_action", handleDeviceAction);
    const collector = new CommandResultCollector();
    const sandbox = new Sandbox({ commandService, deviceRegistry: registry as never, collector });
    collector.open("connector");
    const result = await collector.context.run("connector", () => sandbox.execute(`
      automation({ actions: [
        () => devices.action("light-1", "on"),
        () => devices.action("light-1", "off")
      ] });
    `, { topic: "manual", deviceId: "", state: {}, timestamp: 1 }, "rule"));
    expect(result).toEqual({ success: true });
    expect(execute.mock.calls.map(([action]) => action.type)).toEqual(["on"]);
    expect(collector.close("connector")).toEqual([{
      success: false, commandId: expect.any(String), error: "Command execution failed",
      lifecycleState: "FAILED", failureKind: "execution",
    }]);
  });

  realIt("preserves successful bulk receipts and serializes each connector payload once", async () => {
    const valid = vi.fn(() => null);
    const unreadable = vi.fn(() => { throw new Error("private connector data"); });
    const execute = vi.fn<CommandService["execute"]>()
      .mockResolvedValueOnce({ success: true, data: { toJSON: valid } })
      .mockResolvedValueOnce({ success: true, data: { toJSON: unreadable } });
    const sandbox = new Sandbox({
      commandService: { execute } as never,
      deviceRegistry: { getAll: () => devices } as never,
    });
    const result = await sandbox.execute(`
      automation({ actions: async () => {
        const bulk = await devices.actionAll(() => true, "on");
        const [first, second] = bulk.results;
        if (bulk.succeeded !== 2 || bulk.failed !== 0 || !first.success || !second.success
            || first.data !== null || "data" in second) throw new Error("bad transfer");
      } });
    `, { topic: "manual", deviceId: "", state: {}, timestamp: 1 }, "rule");
    expect(result).toEqual({ success: true });
    expect(valid).toHaveBeenCalledExactlyOnceWith("data");
    expect(unreadable).toHaveBeenCalledExactlyOnceWith("data");
    expect(execute).toHaveBeenCalledTimes(2);
  });

  realIt("keeps bulk command parameters separate from the sensor and condition used for confirmation", async () => {
    const execute = vi.fn<CommandService["execute"]>().mockResolvedValue({ success: true });
    const sandbox = new Sandbox({
      commandService: { execute } as never,
      deviceRegistry: { getAll: () => devices } as never,
    });
    const result = await sandbox.execute(`
      automation({ actions: async () => {
        await devices.actionAll(d => d.type === "light", "on", { brightness: 70 }, {
          tier: "observed", deviceId: "sensor-1",
          condition: { field: "value", op: "gte", value: 5 }
        });
      } });
    `, { topic: "manual/test", deviceId: "", state: {}, timestamp: 1 }, "rule-observe");

    expect(result).toEqual({ success: true });
    expect(execute).toHaveBeenCalledExactlyOnceWith(
      { type: "device_action", target: "light-1", params: { actionType: "on", brightness: 70 } },
      "rule-observe",
      { deviceId: "sensor-1", conditionSpec: { field: "value", op: "gte", value: 5 }, condition: expect.any(Function) },
      "observed",
    );
    const confirm = execute.mock.calls[0]![2]!;
    expect(confirm).not.toHaveProperty("timeoutMs");
    expect(confirm.condition({ value: 4 })).toBe(false);
    expect(confirm.condition({ value: 5 })).toBe(true);
  });

  realIt("rejects an invalid bulk tier before dispatch and records one failure for the whole selection", async () => {
    const calls: string[] = [];
    const collector = new CommandResultCollector();
    const sandbox = makeSandbox(calls, collector);
    const executionId = "exec-bulk-tier";
    collector.open(executionId);
    const result = await collector.context.run(executionId, () => sandbox.execute(`
      automation({ actions: async () => {
        const bulk = await devices.actionAll(() => true, "on", {}, { tier: "unknown" });
        if (bulk.error !== "Invalid completion tier 'unknown'" || bulk.total !== 0 || bulk.results.length !== 0) {
          throw new Error("unexpected tier rejection: " + JSON.stringify(bulk));
        }
      } });
    `, { topic: "manual/test", deviceId: "", state: {}, timestamp: 1 }, "rule-bulk-tier"));

    expect(result).toEqual({ success: true });
    expect(calls).toEqual([]);
    expect(collector.close(executionId)).toEqual([
      { success: false, failureKind: "invalid_params", error: "Invalid completion tier 'unknown'" },
    ]);
  });

  realIt("records actionAll predicate failures as execution failures and fails fast", async () => {
    const calls: string[] = [];
    const collector = new CommandResultCollector();
    const executionId = "exec-bulk-preflight";
    const sandbox = makeSandbox(calls, collector);
    collector.open(executionId);

    const result = await collector.context.run(executionId, () => sandbox.execute(`
      automation({ actions: [
        async function bulk() {
          const outcome = await devices.actionAll(function () {
            throw new Error("predicate exploded");
          }, "on");
          if (!outcome.error) throw new Error("bulk failure was not surfaced");
        },
        async function shouldNotRun() {
          await devices.action("light-1", "on");
        }
      ] });
    `, { topic: "manual/test", deviceId: "", state: {}, timestamp: Date.now() }, "rule-isolate-bulk-failure"));

    expect(result).toEqual({ success: true });
    expect(calls).toEqual([]);
    expect(collector.close(executionId)).toEqual([
      expect.objectContaining({ success: false, failureKind: "execution", error: "predicate exploded" }),
    ]);
  });

  realIt.each([
    ["empty diagnostic", 'throw ""', false],
    ["empty Error message", 'throw new Error("")', false],
    ["empty message and throwing conversion", 'throw { message: "", toString() { throw new Error("unreadable"); } }', true],
    ["unreadable string conversion", 'throw { toString() { throw new Error("unreadable"); } }', true],
    ["unreadable diagnostic", 'throw { get message() { throw new Error("unreadable"); } }', true],
  ] as const)("records one failure and preserves caller control flow for a predicate with an %s", async (_, source, throws) => {
    const calls: string[] = [];
    const collector = new CommandResultCollector();
    const sandbox = makeSandbox(calls, collector);
    collector.open("predicate");
    const result = await collector.context.run("predicate", () => sandbox.execute(`
      automation({ actions: async () => {
        let pending;
        try { pending = devices.actionAll(() => { ${source}; }, "on"); }
        catch (err) {
          if (!${throws} || err.message !== "unreadable") throw err;
          return;
        }
        if (${throws}) throw new Error("expected a synchronous throw");
        const bulk = await pending;
        if (bulk.error !== "Bulk command preparation failed" || bulk.total !== 0 || bulk.results.length !== 0)
          throw new Error("missing preparation failure");
      } });
    `, { topic: "manual", deviceId: "", state: {}, timestamp: 1 }, "rule"));
    expect(calls).toEqual([]);
    expect(collector.close("predicate")).toEqual([
      { success: false, failureKind: "execution", error: "Bulk command preparation failed" },
    ]);
    expect(result).toEqual({ success: true });
  });

  realIt("records a failed run when Logic catches an unreadable bulk filter error", async () => {
    const calls: string[] = [];
    const collector = new CommandResultCollector();
    const executionLog = new ExecutionLog();
    const sandbox = makeSandbox(calls, collector);
    const engine = new AutomationEngine(new EventEmitter(), { sandbox, collector, executionLog });
    const context = { topic: "manual", deviceId: "", state: {}, timestamp: 1 };
    try {
      engine.register({
        id: "bulk", topic: context.topic, action: () => {},
        compiled_js: `automation({ actions: () => {
          const reason = {};
          try {
            devices.actionAll(device => {
              if (device.id === "light-1") return true;
              throw { get message() { throw reason; } };
            }, "on", {}, { get tier() { throw new Error("unexpected option read"); } });
          } catch (err) {
            if (err === reason) return;
          }
          throw new Error("expected original error");
        } });`,
      });
      const result = await engine.fire("bulk", context);
      const error = "Bulk command preparation failed";
      expect(calls).toEqual([]);
      expect(result.commandResults).toEqual([{ success: false, failureKind: "execution", error }]);
      expect(result.success).toBe(false);
      expect(result.failureReason).toBe("Command 0 failed: " + error);
      expect(executionLog.list()).toMatchObject([{ success: false, actions: [{ success: false, error }] }]);
    } finally {
      engine.dispose();
    }
  });

  realIt.each(["null", "undefined", "42", '"private payload"'])(
    "resolves a failed run with a safe diagnostic for throw %s",
    async (literal) => {
      const result = await makeSandbox().execute(
        `throw ${literal};`, { topic: "manual", deviceId: "", state: {}, timestamp: 1 }, "rule-throw",
      );
      expect(result).toEqual({
        success: false, reason: "runtime", error: "Script threw a non-Error value",
      });
    },
  );

  realIt.each([
    ['new Error("post-dispatch failure")', "post-dispatch failure"],
    ["null", "automation() body rejected"],
    ['"rejected after dispatch"', "rejected after dispatch"],
  ])("preserves the sole command receipt when delayed Logic throws %s", async (literal, message) => {
    const collector = new CommandResultCollector();
    const receipt = { success: true, lifecycleState: "DISPATCHED", commandId: "cmd-delay" };
    let dispatches = 0;
    const sandbox = new Sandbox({
      commandService: {
        execute: async () => {
          dispatches++;
          // Let the synchronous script finish before resuming the action in V8.
          await new Promise((resolve) => setTimeout(resolve, 50));
          return receipt;
        },
      } as never,
      deviceRegistry: { getAll: () => devices } as never,
      collector,
    });
    const engine = new AutomationEngine(new EventEmitter(), { sandbox, collector });
    const context = { topic: "manual/test", deviceId: "", state: {}, timestamp: 1 };
    engine.register({
      id: "late-error", topic: context.topic, action: () => {},
      compiled_js: `automation({ actions: [async function run() {
        await devices.action("light-1", "on");
        throw ${literal};
      }] });`,
    });

    const result = await engine.fire("late-error", context);
    expect(result.success).toBe(false);
    expect(result.failureReason).toContain(message);
    expect(result.commandResults).toEqual([receipt]);
    expect(dispatches).toBe(1);
    engine.dispose();
  });

  realIt("classifies real isolate runtime errors and CPU timeouts", async () => {
    const sandbox = makeSandbox();
    const runtime = await sandbox.execute(
      `throw new Error("real isolate boom");`,
      { topic: "manual/test", deviceId: "", state: {}, timestamp: Date.now() },
      "rule-isolate-runtime",
    );
    expect(runtime).toMatchObject({ success: false, reason: "runtime", error: "real isolate boom" });

    const timeout = await sandbox.execute(
      `while (true) {}`,
      { topic: "manual/test", deviceId: "", state: {}, timestamp: Date.now() },
      "rule-isolate-timeout",
    );
    expect(timeout).toMatchObject({ success: false, reason: "timeout" });
  }, 15_000);
});
