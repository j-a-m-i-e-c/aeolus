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
    const { devices, command } = bindSimulatorScenario(createStageShowScenario(), 5000);
    const result = await command(STAGE_SHOW_DEVICE_KEYS.dmx, STAGE_SHOW_COMMAND_TOPICS.dmx, {
      scene: "chorus", master: 92,
    });
    expect(result.accepted).toBe(true);
    expect(devices.getController(STAGE_SHOW_DEVICE_KEYS.dmx)?.read().scene).toBe("chorus");
  });

  it("runs bounded FX and physically stops", async () => {
    const { devices, command } = bindSimulatorScenario(createStageShowScenario(), 5000);
    await command(STAGE_SHOW_DEVICE_KEYS.fx, STAGE_SHOW_COMMAND_TOPICS.fx, {
      active: true, effect: "haze", pulseMs: 1200, haze: 50,
    });
    expect(devices.getController(STAGE_SHOW_DEVICE_KEYS.fx)?.read().active).toBe(true);
    vi.advanceTimersByTime(1300);
    expect(devices.getController(STAGE_SHOW_DEVICE_KEYS.fx)?.read().active).toBe(false);
  });

  it.each([[2000, 300], [500, 2000]])("settles only the replacement fade (%i ms then %i ms)", async (first, second) => {
    const { devices, command } = bindSimulatorScenario(createStageShowScenario(), 5000);
    const dmx = devices.getController(STAGE_SHOW_DEVICE_KEYS.dmx)!;
    const fade = (scene: string, transitionMs: number) =>
      command(STAGE_SHOW_DEVICE_KEYS.dmx, STAGE_SHOW_COMMAND_TOPICS.dmx, { scene, transitionMs });
    await fade("red", first);
    vi.advanceTimersByTime(200);
    await fade("gold", second);
    vi.advanceTimersByTime(second - 1);
    expect(dmx.read()).toMatchObject({ scene: "gold", fromScene: "red", transitioning: true });
    vi.advanceTimersByTime(1);
    expect(dmx.read()).toMatchObject({ scene: "gold", fromScene: "gold", transitioning: false });
    vi.advanceTimersByTime(first);
    expect(dmx.read()).toMatchObject({ scene: "gold", fromScene: "gold", transitioning: false });
  });

  it.each(["replace", "stop", "trip"])("gives a new effect its own deadline after %s", async (action) => {
    const { devices, command, fire } = bindSimulatorScenario(createStageShowScenario(), 5000);
    const fx = devices.getController(STAGE_SHOW_DEVICE_KEYS.fx)!;
    const send = (params: Record<string, unknown>) => command(STAGE_SHOW_DEVICE_KEYS.fx, STAGE_SHOW_COMMAND_TOPICS.fx, params);
    await send({ active: true, effect: "haze", pulseMs: 1200 });
    vi.advanceTimersByTime(400);
    if (action === "stop") await send({ active: false });
    if (action === "trip") {
      await fire(STAGE_SHOW_STIMULUS.trip);
      expect(fx.read().active).toBe(false);
      expect((await send({ active: true })).accepted).toBe(false);
      await fire(STAGE_SHOW_STIMULUS.resetSafety);
    }
    await send({ active: true, effect: "strobe", pulseMs: 1800 });
    vi.advanceTimersByTime(1799);
    expect(fx.read()).toMatchObject({ active: true, effect: "strobe" });
    vi.advanceTimersByTime(1);
    expect(fx.read()).toMatchObject({ active: false, effect: "none", pulseMs: 0 });
  });

  it("leaves an active pulse alone when the replacement is rejected", async () => {
    const { devices, command } = bindSimulatorScenario(createStageShowScenario(), 5000);
    const fx = devices.getController(STAGE_SHOW_DEVICE_KEYS.fx)!;
    await command(STAGE_SHOW_DEVICE_KEYS.fx, STAGE_SHOW_COMMAND_TOPICS.fx, { active: true, effect: "rain", pulseMs: 1200 });
    vi.advanceTimersByTime(400);
    const result = await command(STAGE_SHOW_DEVICE_KEYS.fx, STAGE_SHOW_COMMAND_TOPICS.fx, { active: true, effect: "bad" });
    expect(result.accepted).toBe(false);
    vi.advanceTimersByTime(799);
    expect(fx.read().active).toBe(true);
    vi.advanceTimersByTime(1);
    expect(fx.read().active).toBe(false);
  });

  it("safety trip inhibits the physical FX loop", async () => {
    const { fire, command } = bindSimulatorScenario(createStageShowScenario(), 5000);
    await fire(STAGE_SHOW_STIMULUS.trip);
    const result = await command(STAGE_SHOW_DEVICE_KEYS.fx, STAGE_SHOW_COMMAND_TOPICS.fx, {
      active: true, effect: "strobe", pulseMs: 800,
    });
    expect(result.accepted).toBe(false);
  });

  it.each([
    ["pyro", { pyroArmed: false }, /pyro/],
    ["pyro", { exclusionZoneClear: false }, /pyro/],
    ["rain", { waterFxReady: false }, /water/],
    ["haze", { fxLoopHealthy: false }, /loop/],
  ] as const)("inhibits %s on %j until safety reset", async (effect, fault, reason) => {
    const { devices, command, fire } = bindSimulatorScenario(createStageShowScenario(), 5000);
    const safety = devices.getController(STAGE_SHOW_DEVICE_KEYS.safety)!;
    const fx = devices.getController(STAGE_SHOW_DEVICE_KEYS.fx)!;
    const start = () => command(STAGE_SHOW_DEVICE_KEYS.fx, STAGE_SHOW_COMMAND_TOPICS.fx, { active: true, effect });
    const initial = fx.read();
    safety.update(fault);
    expect(await start()).toMatchObject({ accepted: false, error: expect.stringMatching(reason) });
    expect(fx.read()).toEqual(initial);
    expect(vi.getTimerCount()).toBe(0);
    await fire(STAGE_SHOW_STIMULUS.resetSafety);
    expect(await start()).toMatchObject({ accepted: true });
    expect(fx.read()).toMatchObject({ active: true, effect });
  });

  it("bounds a blackout transition and cancels pending cues and effects on reset", async () => {
    const { devices, command, fire } = bindSimulatorScenario(createStageShowScenario(), 5000);
    const dmx = devices.getController(STAGE_SHOW_DEVICE_KEYS.dmx)!;
    const fx = devices.getController(STAGE_SHOW_DEVICE_KEYS.fx)!;
    const defaults = { dmx: dmx.read(), fx: fx.read() };
    await command(STAGE_SHOW_DEVICE_KEYS.dmx, STAGE_SHOW_COMMAND_TOPICS.dmx, {
      scene: "blackout", master: 0, transitionMs: 10,
    });
    vi.advanceTimersByTime(149);
    expect(dmx.read()).toMatchObject({ scene: "blackout", on: false, master: 0, transitioning: true });
    vi.advanceTimersByTime(1);
    expect(dmx.read()).toMatchObject({ transitioning: false, fromScene: "blackout" });
    await command(STAGE_SHOW_DEVICE_KEYS.dmx, STAGE_SHOW_COMMAND_TOPICS.dmx, { transitionMs: 0 });
    expect(dmx.read()).toMatchObject({ scene: "wash", master: 72, transitionMs: 900 });
    await command(STAGE_SHOW_DEVICE_KEYS.fx, STAGE_SHOW_COMMAND_TOPICS.fx, { active: true });
    expect(fx.read()).toMatchObject({ active: true, effect: "haze", haze: 55 });
    await command(STAGE_SHOW_DEVICE_KEYS.fx, STAGE_SHOW_COMMAND_TOPICS.fx, { active: false });
    expect(fx.read()).toMatchObject({ active: false, effect: "none" });
    await fire(STAGE_SHOW_STIMULUS.reset);
    expect(vi.getTimerCount()).toBe(0);
    expect({ dmx: dmx.read(), fx: fx.read() }).toEqual(defaults);
  });
});
