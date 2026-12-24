import { EventEmitter } from "node:events";
import { describe, expect, it, vi } from "vitest";
import { AUTOMATION_EVENT, DEVICE_STATE_CHANGE, SHARED_STATE_CHANGE } from "../core/event-bus.js";
import { AutomationEngine } from "./automation-engine.js";
import logger from "../logger.js";
import { ConditionRegistry } from "./condition-registry.js";

vi.mock("../logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const topic = "tank/level";
const events = [
  [DEVICE_STATE_CHANGE, {
    deviceId: "tank-1", deviceType: "sensor", topic, timestamp: 1000, state: { value: 5 },
  }],
  [AUTOMATION_EVENT, {
    topic,
    envelope: {
      schema: "aeolus.automation-event.v1", name: topic, payload: { value: 5 },
      meta: { eventId: "evt-1", timestamp: 1000, depth: 1, source: { kind: "automation", id: "sender" } },
    },
  }],
  [SHARED_STATE_CHANGE, {
    bucket: "tank", key: "level", value: 5, deleted: false, timestamp: 1000,
    source: { kind: "automation", id: "sender" },
  }],
] as const;

describe.each(events)("a failed condition on %s", (event, payload) => {
  it.each([
    ["Error", new Error("unavailable")],
    ["null", null],
    ["undefined", undefined],
    ["unreadable error", Object.defineProperty(new Error(), "message", { get() { throw Error("unreadable"); } })],
  ] as const)("isolates a thrown %s without retrying or stopping dispatch", async (kind, failure) => {
    vi.mocked(logger.error).mockClear();
    const bus = new EventEmitter();
    const engine = new AutomationEngine(bus);
    const registry = new ConditionRegistry();
    const predicate = vi.fn(() => { throw failure; });
    registry.registerCondition("connector-check", () => predicate);
    const condition = registry.buildCondition("connector-check", "5");
    const triggerType = event === SHARED_STATE_CHANGE ? "shared-state" : "mqtt";
    const skipped = vi.fn();
    const eligible = vi.fn();
    const listener = vi.fn();
    try {
      engine.register({ topic, triggerType, id: "broken", condition, action: skipped });
      engine.register({ topic, triggerType, id: "healthy", action: eligible });
      bus.on(event, listener);
      expect(() => bus.emit(event, payload)).not.toThrow();
      await expect(engine.waitForIdle("healthy", 1000)).resolves.toMatchObject({ idle: true });
      expect(predicate).toHaveBeenCalledOnce();
      expect(logger.error).toHaveBeenCalledExactlyOnceWith({
        ruleId: "broken",
        ...(event === SHARED_STATE_CHANGE ? { path: topic } : { topic }),
        error: kind === "Error" ? "unavailable" : "Condition failed",
      }, expect.stringContaining("Rule condition threw error"));
      expect(skipped).not.toHaveBeenCalled();
      expect(eligible).toHaveBeenCalledOnce();
      expect(listener).toHaveBeenCalledExactlyOnceWith(payload);
    } finally {
      engine.dispose();
    }
  });
});
