import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { bindSimulatorScenario } from "../../__test-helpers__/simulator-scenario.js";
import {
  createStageShowScenario,
  STAGE_SHOW_COMMAND_TOPICS,
  STAGE_SHOW_DEVICE_KEYS,
  STAGE_SHOW_STIMULUS,
} from "./stage-show.js";

describe("stage show simulator", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it("applies a verified DMX scene", async () => {
    const { devices, command } = bindSimulatorScenario(createStageShowScenario());
    const result = await command(STAGE_SHOW_DEVICE_KEYS.dmx, STAGE_SHOW_COMMAND_TOPICS.dmx, {
      scene: "chorus", master: 92,
    });
    expect(result.accepted).toBe(true);
    expect(devices.getController(STAGE_SHOW_DEVICE_KEYS.dmx)?.read().scene).toBe("chorus");
  });

  it("runs bounded FX and physically stops", async () => {
    const { devices, command } = bindSimulatorScenario(createStageShowScenario());
    await command(STAGE_SHOW_DEVICE_KEYS.fx, STAGE_SHOW_COMMAND_TOPICS.fx, {
      active: true, effect: "haze", pulseMs: 1200, haze: 50,
    });
    expect(devices.getController(STAGE_SHOW_DEVICE_KEYS.fx)?.read().active).toBe(true);
    vi.advanceTimersByTime(1300);
    expect(devices.getController(STAGE_SHOW_DEVICE_KEYS.fx)?.read().active).toBe(false);
  });

  it("safety trip inhibits the physical FX loop", async () => {
    const { fire, command } = bindSimulatorScenario(createStageShowScenario());
    await fire(STAGE_SHOW_STIMULUS.trip);
    const result = await command(STAGE_SHOW_DEVICE_KEYS.fx, STAGE_SHOW_COMMAND_TOPICS.fx, {
      active: true, effect: "strobe", pulseMs: 800,
    });
    expect(result.accepted).toBe(false);
  });
});
