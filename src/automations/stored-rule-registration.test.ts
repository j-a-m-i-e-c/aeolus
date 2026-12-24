import { EventEmitter } from "node:events";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { registerUiRule } from "../api/routes/automation.routes.js";
import type { DeviceRegistry } from "../core/device-registry.js";
import type { ActionResult } from "../core/types.js";
import { AutomationEngine } from "./automation-engine.js";
import type { CommandService } from "./command-service.js";
import { ConditionRegistry } from "./condition-registry.js";
import type { EventContracts } from "./event-contracts.js";

const row: Parameters<typeof registerUiRule>[3] = {
  id: "pump-control", name: "Pump control", enabled: 1, created_at: 1, revision: 8,
  rule_type: "form", trigger_topic: "sensor/tank", trigger_type: null, cron_expression: null,
  condition_type: "above", condition_value: "70",
  action_type: "device_action", action_target: "pump", action_params: '{"actionType":"toggle"}',
  script_source: null, compiled_js: null, structured_metadata: null, ui_source: null, compiled_ui: null,
  authored_unrestricted: 0, owner_tab_id: "greenhouse",
};

function fixture() {
  const engine = new AutomationEngine(new EventEmitter());
  onTestFinished(() => engine.dispose());
  const conditions = new ConditionRegistry();
  conditions.registerCondition("above", value => context => Number(context.state.level) > Number(value));
  const execute = vi.fn<CommandService["execute"]>();
  const commands: Pick<CommandService, "execute"> = { execute };
  const register = (stored: typeof row, generation?: number, extras?: Parameters<typeof registerUiRule>[6]) =>
    registerUiRule(engine, {} as DeviceRegistry, commands as CommandService, stored, conditions, generation, extras);
  return { register, engine, execute };
}

describe("stored automation registration", () => {
  it("builds a form condition and returns the command receipt without imposing a confirmation tier", async () => {
    const { register, engine, execute } = fixture();
    const receipt: ActionResult = { success: false, commandId: "command-1", lifecycleState: "FAILED", error: "offline" };
    execute.mockResolvedValue(receipt);
    register(row);
    const rule = engine.getRule(row.id)!;
    expect(rule).toMatchObject({ topic: "sensor/tank", triggerType: "mqtt" });
    const event = { topic: rule.topic, deviceId: "tank", state: { level: 71 }, timestamp: 10 };
    expect(rule.condition?.({ ...event, state: { level: 70 } })).toBe(false);
    expect(rule.condition?.(event)).toBe(true);
    expect(execute).not.toHaveBeenCalled();
    expect(await rule.action(event)).toEqual(receipt);
    expect(execute).toHaveBeenCalledExactlyOnceWith({
      type: "device_action", target: "pump", params: { actionType: "toggle" },
    }, row.id);
  });

  it("keeps the verified script, contracts and activation identity together across re-registration", () => {
    const { register, engine, execute } = fixture();
    const script = {
      ...row, rule_type: "script" as const, trigger_type: "none", trigger_topic: "",
      compiled_js: "compiled source", script_source: "authored source", action_params: "",
    };
    const contracts: EventContracts = { strict: true, publishes: new Map(), subscribes: [] };
    register(script, 5, { activationId: 23, eventContracts: contracts });
    const first = engine.getRule(row.id)!;
    expect(first).toMatchObject({
      compiled_js: script.compiled_js, topic: "", triggerType: "none", deploymentGeneration: 5, activationId: 23,
    });
    expect(first.eventContracts).toBe(contracts);

    register(script, 5, { activationId: 24, eventContracts: contracts });
    expect(engine.getRule(row.id)).toMatchObject({ deploymentGeneration: 5, activationId: 24 });
    expect(first.activationId).toBe(23);
    expect(execute).not.toHaveBeenCalled();
  });

  it("rejects malformed form parameters during registration before anything can run", () => {
    const { register, engine, execute } = fixture();
    expect(() => register({ ...row, action_params: "{" })).toThrow(SyntaxError);
    expect(engine.getRule(row.id)).toBeUndefined();
    expect(execute).not.toHaveBeenCalled();
  });
});
