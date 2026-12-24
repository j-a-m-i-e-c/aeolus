// src/automations/automation-engine.cron-origin.test.ts — F3-E2-C3: a scheduled run is a
// host-attested trigger. node-cron is replaced so the test can fire the schedule itself.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { EventEmitter } from "node:events";
import { AUTOMATION_RULE_REGISTERED } from "../core/event-bus.js";

const fires: Array<() => void> = [];
vi.mock("node-cron", () => ({
  default: {
    schedule: (_expression: string, onFire: () => void) => { fires.push(onFire); return { stop: () => undefined, destroy: () => undefined }; },
    validate: () => true,
  },
}));

const { AutomationEngine } = await import("./automation-engine.js");
const { currentExecutionContext } = await import("./execution-context.js");

describe("a cron trigger", () => {
  beforeEach(() => { fires.length = 0; });

  it("runs with host provenance on the cron path", async () => {
    const engine = new AutomationEngine(new EventEmitter());
    const origins: unknown[] = [];
    engine.register({ id: "nightly", topic: "", triggerType: "cron", cronExpression: "0 2 * * *", action: () => { origins.push(currentExecutionContext()?.triggerOrigin); } });
    expect(fires).toHaveLength(1);
    fires[0]!();
    await new Promise((r) => setTimeout(r, 10));
    expect(origins).toEqual([{ provenance: "host", path: "cron" }]);
    engine.dispose();
  });

  it("rejects a stale callback and cannot restart cron after disposal", () => {
    const engine = new AutomationEngine(new EventEmitter());
    const action = vi.fn();
    const cron = { id: "timer", topic: "", triggerType: "cron" as const, cronExpression: "0 2 * * *", action };
    engine.register(cron);
    const stale = fires.at(-1)!;
    expect(engine.hasCronTimer(cron.id)).toBe(true);
    engine.dispose();
    stale();
    engine.register({ ...cron, id: "late" });
    expect(engine.hasCronTimer("late")).toBe(false);
    expect(engine.getRule("late")).toBeUndefined();
    expect(action).not.toHaveBeenCalled();
  });

  it.each(["removed", "changed to manual"])("ignores an already scheduled tick after a rule is %s", async mode => {
    const engine = new AutomationEngine(new EventEmitter());
    const action = vi.fn();
    const rule = { id: "timer", topic: "", triggerType: "cron" as const, cronExpression: "* * * * *", action };
    try {
      engine.register(rule);
      const stale = fires.at(-1)!;
      if (mode === "removed") engine.unregister(rule.id);
      else engine.register({ ...rule, triggerType: "none" });
      stale();
      await new Promise<void>(resolve => setImmediate(resolve));
      expect(action).not.toHaveBeenCalled();
      expect(engine.hasCronTimer(rule.id)).toBe(false);
    } finally {
      engine.dispose();
    }
  });

  it("does not create a stale timer when a registration listener removes its rule", () => {
    const bus = new EventEmitter();
    const engine = new AutomationEngine(bus);
    bus.once(AUTOMATION_RULE_REGISTERED, () => engine.unregister("timer"));
    engine.register({ id: "timer", topic: "", triggerType: "cron", cronExpression: "0 2 * * *", action: vi.fn() });
    expect(engine.hasCronTimer("timer")).toBe(false);
    engine.dispose();
  });

  it("cannot start a timer when a registration listener disposes the engine", () => {
    const bus = new EventEmitter();
    const engine = new AutomationEngine(bus);
    bus.once(AUTOMATION_RULE_REGISTERED, () => engine.dispose());
    engine.register({ id: "timer", topic: "", triggerType: "cron", cronExpression: "0 2 * * *", action: vi.fn() });
    expect(engine.hasCronTimer("timer")).toBe(false);
  });
});
