import Database from "better-sqlite3";
import { EventEmitter } from "node:events";
import { expect, it, onTestFinished, vi } from "vitest";
import { DEVICE_STATE_CHANGE } from "../core/event-bus.js";
import { initSchema } from "../db/database.js";
import { AutomationEngine } from "./automation-engine.js";
import { createBuiltinConditionRegistry } from "./condition-registry.js";
import { createStoredRuleActivation } from "./stored-rule-registration.js";
import type { CommandService } from "./command-service.js";

function fixture(withRegistry = true) {
  const db = new Database(":memory:");
  const bus = new EventEmitter();
  const engine = new AutomationEngine(bus);
  onTestFinished(() => { engine.dispose(); db.close(); });
  initSchema(db);
  const insert = db.prepare(`INSERT INTO automation_rules
    (id, name, trigger_topic, condition_type, condition_value, action_type, action_target, action_params, enabled, created_at)
    VALUES (?, 'test', 'sensor/tank', ?, ?, 'log', '', '{}', 1, 1)`);
  insert.run("guarded", "water-level", "60");
  insert.run("unconditional", null, null);
  const execute = vi.fn<CommandService["execute"]>().mockResolvedValue({ success: true });
  const conditions = createBuiltinConditionRegistry();
  const install = () => conditions.registerCondition("water-level", v => ctx => Number(ctx.state.value) > Number(v));
  const activation = createStoredRuleActivation({
    db, engine, commandService: { execute }, conditionRegistry: withRegistry ? conditions : undefined,
  });
  const send = async (value: number) => {
    execute.mockClear();
    bus.emit(DEVICE_STATE_CHANGE, { topic: "sensor/tank", state: { value }, deviceId: "tank", deviceType: "sensor", timestamp: 1 });
    for (const id of ["guarded", "unconditional"]) {
      expect(await engine.waitForIdle(id, 1000)).toMatchObject({ idle: true });
    }
    return execute.mock.calls.map(([, id]) => id).sort();
  };
  return { db, engine, conditions, install, activation, execute, send };
}

it.each(["startup", "reactivation"])("isolates a missing condition provider at %s until restored and reactivated", async phase => {
  const { db, engine, conditions, install, activation, execute, send } = fixture();
  if (phase === "reactivation") {
    install();
    activation.startup();
    expect(await send(10)).toEqual(["unconditional"]);
    expect(await send(70)).toEqual(["guarded", "unconditional"]);
    conditions.unregisterCondition("water-level");
    activation.reconcile("guarded");
  } else {
    activation.startup();
  }
  expect(activation.status("guarded")).toMatchObject({
    state: "not-running", reason: "registration-failed", message: expect.stringMatching(/condition/i),
  });
  expect(engine.getRule("guarded")).toBeUndefined();
  expect(db.prepare("SELECT enabled, condition_type, condition_value FROM automation_rules WHERE id = 'guarded'").get())
    .toEqual({ enabled: 1, condition_type: "water-level", condition_value: "60" });
  expect(await send(10)).toEqual(["unconditional"]);
  install();
  expect(await send(70)).toEqual(["unconditional"]);
  execute.mockClear();
  expect(activation.reconcile("guarded")).toMatchObject({ state: "running" });
  expect(execute).not.toHaveBeenCalled();
  expect(await send(10)).toEqual(["unconditional"]);
  expect(await send(70)).toEqual(["guarded", "unconditional"]);
});

it.each(["missing registry", "missing value", "empty value", "invalid predicate", "throwing factory"])(
  "isolates a declared condition with a %s without publishing provider errors", async failure => {
    const { db, engine, conditions, install, activation, send } = fixture(failure !== "missing registry");
    install();
    if (failure === "missing value" || failure === "empty value") {
      db.prepare("UPDATE automation_rules SET condition_value = ? WHERE id = 'guarded'")
        .run(failure === "missing value" ? null : "");
    } else if (failure === "invalid predicate") {
      conditions.registerCondition("water-level", () => true as never);
    } else if (failure === "throwing factory") {
      conditions.registerCondition("water-level", () => { throw new Error("private connector settings"); });
    }
    expect(activation.startup()).toEqual({ running: 1, notRunning: 1, stopped: 0 });
    const status = activation.status("guarded");
    expect(status).toMatchObject({
      state: "not-running", reason: "registration-failed", message: expect.stringMatching(/saved condition/i),
    });
    expect(JSON.stringify(status)).not.toContain("private connector settings");
    expect(engine.getRule("guarded")).toBeUndefined();
    expect(await send(70)).toEqual(["unconditional"]);
  },
);

it("does not build conditions for disabled rules or a cleared type with a leftover value", async () => {
  const { db, conditions, activation, send } = fixture();
  db.prepare("UPDATE automation_rules SET enabled = 0 WHERE id = 'guarded'").run();
  db.prepare("UPDATE automation_rules SET condition_type = '', condition_value = '60' WHERE id = 'unconditional'").run();
  const build = vi.spyOn(conditions, "buildCondition");
  expect(activation.startup()).toEqual({ running: 1, notRunning: 0, stopped: 1 });
  expect(activation.status("guarded")).toMatchObject({ state: "stopped" });
  expect(build).not.toHaveBeenCalled();
  expect(await send(10)).toEqual(["unconditional"]);
});
