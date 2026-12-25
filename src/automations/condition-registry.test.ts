import { describe, it, expect, beforeEach } from "vitest";
import { ConditionRegistry, createBuiltinConditionRegistry, type ConditionFactory } from "./condition-registry.js";
import type { EventContext } from "../core/types.js";

describe("ConditionRegistry", () => {
  let registry: ConditionRegistry;

  beforeEach(() => {
    registry = new ConditionRegistry();
  });

  describe("registerCondition / buildCondition", () => {
    it("registers a condition factory and builds a predicate from it", () => {
      const factory: ConditionFactory = (expected) => (context) => context.state.mode === expected;
      registry.registerCondition("mode", factory);

      const predicate = registry.buildCondition("mode", "dry");
      expect(predicate!({ topic: "soil", deviceId: "probe", state: { mode: "dry" }, timestamp: 1 })).toBe(true);
    });

    it("overwrites an existing factory when re-registering the same type", () => {
      const factoryA: ConditionFactory = () => () => true;
      const factoryB: ConditionFactory = () => () => false;

      registry.registerCondition("custom", factoryA);
      registry.registerCondition("custom", factoryB);

      const predicate = registry.buildCondition("custom", "anything");
      const context: EventContext = {
        topic: "sensors/temp1",
        deviceId: "temp1",
        state: { value: 10 },
        timestamp: Date.now(),
      };

      expect(predicate!(context)).toBe(false);
    });
  });

  describe("built-in conditions", () => {
    beforeEach(() => {
      registry = createBuiltinConditionRegistry();
    });

    it.each([
      { reading: 24, above: false, below: true },
      { reading: 25, above: false, below: false },
      { reading: 26, above: true, below: false },
      { reading: "9", above: false, below: true },
      { reading: "100", above: true, below: false },
      { reading: "unavailable", above: false, below: false },
    ])("compares $reading numerically against a strict threshold of 25", ({ reading, above, below }) => {
      const context = { topic: "sensors/temp1", deviceId: "temp1", state: { value: reading }, timestamp: 1 };
      expect(registry.buildCondition("value_above", "25")!(context)).toBe(above);
      expect(registry.buildCondition("value_below", "25")!(context)).toBe(below);
    });

    it.each([
      { reading: "on", expected: "on", matches: true },
      { reading: "off", expected: "on", matches: false },
      { reading: 0, expected: "0", matches: true },
      { reading: 1, expected: "01", matches: false },
    ])("compares $reading with the exact text $expected", ({ reading, expected, matches }) => {
      const context = { topic: "lights/lamp", deviceId: "lamp", state: { value: reading }, timestamp: 1 };
      expect(registry.buildCondition("equals", expected)!(context)).toBe(matches);
    });
  });

  describe("buildCondition edge cases", () => {
    it("returns undefined when type is null", () => {
      const predicate = registry.buildCondition(null, "10");
      expect(predicate).toBeUndefined();
    });

    it("returns undefined when value is null", () => {
      const predicate = createBuiltinConditionRegistry().buildCondition("value_above", null);
      expect(predicate).toBeUndefined();
    });

    it("returns undefined for an unregistered condition type", () => {
      const predicate = registry.buildCondition("unknown_type", "10");
      expect(predicate).toBeUndefined();
    });
  });

  describe("unregisterCondition", () => {
    it("removes a registered condition so buildCondition returns undefined", () => {
      registry.registerCondition("custom", () => () => true);
      registry.unregisterCondition("custom");

      const predicate = registry.buildCondition("custom", "val");
      expect(predicate).toBeUndefined();
    });

    it("is a no-op when unregistering a non-existent type", () => {
      // Should not throw
      expect(() => registry.unregisterCondition("nonexistent")).not.toThrow();
    });
  });
});
