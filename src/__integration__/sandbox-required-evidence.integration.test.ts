import { EventEmitter } from "node:events";
import Database from "better-sqlite3";
import { describe, expect, it } from "vitest";
import { AutomationEngine } from "../automations/automation-engine.js";
import { AutomationStateStore } from "../automations/automation-state-store.js";
import { CommandHistoryStore } from "../automations/command-history-store.js";
import { CommandResultCollector } from "../automations/command-result-collector.js";
import { CommandService } from "../automations/command-service.js";
import { ExecutionLog } from "../automations/execution-log.js";
import { PendingCommandTracker } from "../automations/pending-command-tracker.js";
import { Sandbox } from "../automations/sandbox.js";
import { DeviceRegistry } from "../core/device-registry.js";
import { initSchema } from "../db/database.js";
import logger from "../logger.js";

let nativeAvailable = true;
try {
  await import("isolated-vm");
} catch (error) {
  if (process.env.GITHUB_ACTIONS === "true") throw error;
  nativeAvailable = false;
}

const observation = { deviceId: "flow", condition: { field: "litres", op: "gt", value: 0 } };
const clear = { deviceId: "flow", condition: { all: [
  { field: "blocked", op: "eq", value: false },
  { field: "faults", op: "eq", value: 0 },
] } };
const invalid = { deviceId: "flow", condition: { field: "litres", op: ">", value: 0 } };

// Only the transport is synthetic. Exercise actual Logic receipts, run outcome
// and durable command history independently, including failures before dispatch.
async function run(call: string) {
  const db = new Database(":memory:");
  initSchema(db);
  db.exec("INSERT INTO automation_rules (id, name, trigger_topic, created_at) VALUES ('rule', 'Rule', '', 1)");
  const bus = new EventEmitter();
  const deviceRegistry = new DeviceRegistry(db, bus);
  for (const id of ["motor", "pump", "flow"]) {
    deviceRegistry.registerDevice({
      id, name: id, type: id === "flow" ? "sensor" : "switch", capabilities: [],
      state: {}, integration: "mqtt", lastSeen: 1,
    });
  }
  const stateStore = new AutomationStateStore(db);
  const commandHistoryStore = new CommandHistoryStore(db);
  const pendingCommandTracker = new PendingCommandTracker();
  const commandService = new CommandService({
    deviceRegistry, pendingCommandTracker, commandHistoryStore, logger,
    mqttService: {} as never,
    connectorManager: { getAcknowledgementCapability: (id: string) => ({ supported: id === "pump" }) } as never,
  });
  const dispatched: string[] = [];
  commandService.registerHandler("device_action", async ({ target, correlation }) => {
    dispatched.push(target);
    if (correlation) pendingCommandTracker.route({ correlationId: correlation.correlationId, success: true });
    pendingCommandTracker.observeState("flow", { litres: 7, blocked: false, faults: 0 });
  });
  const collector = new CommandResultCollector();
  const sandbox = new Sandbox({ commandService, deviceRegistry, stateStore, commandHistoryStore, collector });
  const executionLog = new ExecutionLog();
  const engine = new AutomationEngine(bus, { sandbox, collector, executionLog });
  try {
    engine.register({
      id: "rule", topic: "", action: () => {},
      compiled_js: `automation({ actions: async () => { state.set("receipt", await ${call}); } });`,
    });
    const execution = await engine.fire("rule", { topic: "manual", deviceId: "", state: {}, timestamp: 1 });
    expect(executionLog.list()).toMatchObject([{ success: execution.success }]);
    return { execution, dispatched, receipt: stateStore.get("rule", "receipt"), history: commandHistoryStore.list() };
  } finally {
    engine.dispose();
    deviceRegistry.dispose();
    db.close();
  }
}

describe.skipIf(!nativeAvailable)("required evidence across the Logic boundary", () => {
  it.each([
    { options: { tier: "observed", deviceId: "flow" }, failureKind: "invalid_params" },
    { options: { tier: "observed", ...invalid }, failureKind: "invalid_params" },
    { options: invalid, failureKind: "invalid_params" },
    { options: { condition: null }, failureKind: "invalid_params" },
    { options: "{ condition: () => true }", failureKind: "invalid_params" },
    { options: { tier: "acknowledged" }, failureKind: "unsupported" },
    { options: { tier: "acknowledged", ...observation }, failureKind: "unsupported" },
  ])("refuses $options before issuing a command", async ({ options, failureKind }) => {
    const source = typeof options === "string" ? options : JSON.stringify(options);
    const { execution, dispatched, receipt, history } = await run(`devices.action("motor", "on", {}, ${source})`);
    expect(dispatched).toEqual([]);
    expect(history).toEqual([]);
    expect(receipt).toMatchObject({ success: false, lifecycleState: "FAILED", failureKind, error: expect.any(String) });
    expect(receipt).not.toHaveProperty("commandId");
    expect(execution.success).toBe(false);
    expect(execution.commandResults).toEqual([receipt]);
  });

  it.each([
    { id: "motor", options: { ...observation, tier: "observed" }, tier: "observed", state: "OBSERVED" },
    { id: "motor", options: clear, tier: "observed", state: "OBSERVED" },
    { id: "motor", options: {}, tier: "dispatch", state: "DISPATCHED" },
    { id: "pump", options: {}, tier: "acknowledged", state: "ACKNOWLEDGED" },
    { id: "pump", options: { tier: "dispatch" }, tier: "dispatch", state: "DISPATCHED" },
  ])("records $state for $id with $options", async ({ id, options, tier, state }) => {
    const { execution, dispatched, receipt, history } = await run(`devices.action("${id}", "on", {}, ${JSON.stringify(options)})`);
    expect(dispatched).toEqual([id]);
    expect(history).toMatchObject([{ effectiveTier: tier, commandId: expect.any(String) }]);
    expect(history[0].requestedTier).toBe("tier" in options ? options.tier : undefined);
    expect(receipt).toMatchObject({ success: true, lifecycleState: state, commandId: history[0].commandId });
    expect(execution.success).toBe(true);
  });

  it.each(["true", "false"])("rejects malformed bulk conditions even when the predicate returns %s", async matches => {
    const { execution, dispatched, receipt, history } = await run(`devices.actionAll(() => ${matches}, "on", {}, ${JSON.stringify(invalid)})`);
    expect(dispatched).toEqual([]);
    expect(history).toEqual([]);
    expect(receipt).toEqual({ total: 0, succeeded: 0, failed: 0, results: [], error: expect.any(String) });
    expect(execution.success).toBe(false);
    expect(execution.commandResults).toMatchObject([{ success: false, failureKind: "invalid_params" }]);
    expect(execution.commandResults[0]).not.toHaveProperty("commandId");
  });

  it("dispatches only acknowledgement-capable targets and fails the mixed run", async () => {
    const { execution, dispatched, receipt, history } = await run(
      'devices.actionAll(d => d.type === "switch", "on", {}, { tier: "acknowledged" })',
    );
    expect(dispatched).toEqual(["pump"]);
    expect(history).toMatchObject([{ targetDeviceId: "pump", effectiveTier: "acknowledged" }]);
    expect(receipt).toMatchObject({
      total: 2, succeeded: 1, failed: 1,
      results: [
        { deviceId: "motor", success: false, failureKind: "unsupported", error: expect.any(String) },
        { deviceId: "pump", success: true, lifecycleState: "ACKNOWLEDGED", commandId: history[0].commandId },
      ],
    });
    expect(receipt).not.toHaveProperty("results.0.commandId");
    expect(execution.success).toBe(false);
    expect(execution.commandResults).toMatchObject([{ success: false }, { success: true }]);
  });
});
