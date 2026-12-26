import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IClientPublishOptions } from "mqtt";
import { AUTOMATION_EVENT_SCHEMA } from "../automations/automation-event-service.js";
import { loadSimulatorConfig } from "./config.js";
import { main } from "./index.js";
import { createSimulatorLogger } from "./logger.js";
import { SimulatorRuntime } from "./runtime.js";
import { AGRICULTURE_COMMAND_TOPICS as farm, AGRICULTURE_STATE_TOPICS as farmState, AGRICULTURE_STIMULUS as farmEvents } from "./scenarios/agriculture.js";
import { ESCAPE_ROOM_COMMAND_TOPICS as room, ESCAPE_ROOM_DEVICE_KEYS as roomKeys } from "./scenarios/escape-room.js";
import { RESEARCH_VESSEL_COMMAND_TOPICS as vessel } from "./scenarios/research-vessel.js";
import { STAGE_SHOW_COMMAND_TOPICS as stage, STAGE_SHOW_DEVICE_KEYS as stageKeys, STAGE_SHOW_STIMULUS as stageEvents } from "./scenarios/stage-show.js";
import { UNDERGROUND_MINING_COMMAND_TOPICS as mine } from "./scenarios/underground-mining.js";
import { WILDLIFE_COMMAND_TOPICS as wildlife, WILDLIFE_DEVICE_KEYS as wildlifeKeys, WILDLIFE_STIMULUS as wildlifeEvents } from "./scenarios/wildlife.js";
import { BUNKER_COMMAND_TOPICS as bunker, BUNKER_DEVICE_KEYS as bunkerKeys } from "./scenarios/off-grid-bunker.js";
import { PUMP_COMMAND_TOPIC, STATE_TOPICS, STIMULUS } from "./scenarios/reference-water.js";

// Substitute only the broker connection. The simulator owns routing, deadlines,
// reconnection and the state of every device throughout these tests.
const connect = vi.hoisted(() => vi.fn());
vi.mock("mqtt", () => ({ default: { connect } }));

class BrokerConnection extends EventEmitter {
  readonly subscriptions: string[] = [];
  readonly messages: Array<{ topic: string; body: unknown; options: IClientPublishOptions }> = [];
  ended = false;

  subscribe(topic: string, done: () => void) {
    this.subscriptions.push(topic);
    done();
  }

  publish(topic: string, payload: string, options: IClientPublishOptions, done: () => void) {
    this.messages.push({ topic, body: JSON.parse(payload) as unknown, options });
    done();
  }

  end(_force: boolean, _options: unknown, done: () => void) {
    this.ended = true;
    done();
  }

  async dispatch(topic: string, params: Record<string, unknown>) {
    this.emit("message", topic, Buffer.from(JSON.stringify(params)));
    await vi.advanceTimersByTimeAsync(0);
  }

  async stimulus(name: string) {
    await this.dispatch(`aeolus/events/test/${name}`, {
      schema: AUTOMATION_EVENT_SCHEMA, name, payload: {},
      meta: { eventId: name, timestamp: 1, source: { kind: "automation" }, traceId: name, depth: 0 },
    });
  }

  async pump(id: string) {
    this.emit("message", PUMP_COMMAND_TOPIC, Buffer.from('{"on":true}'), {
      properties: { correlationData: Buffer.from(id), responseTopic: "aeolus/acks/pump" },
    });
    // Drain the command queue without advancing to the delayed flow reading.
    await vi.advanceTimersByTimeAsync(0);
  }
}

function fakeBroker() {
  const connections: BrokerConnection[] = [];
  connect.mockImplementation(() => {
    const client = new BrokerConnection();
    connections.push(client);
    queueMicrotask(() => client.emit("connect"));
    return client;
  });
  return connections;
}

function setup(scenarios: string, env: NodeJS.ProcessEnv = {}) {
  const connections = fakeBroker();
  const runtime = new SimulatorRuntime(loadSimulatorConfig({
    AEOLUS_SIMULATOR_ENABLED: "true",
    AEOLUS_SIMULATOR_SCENARIOS: scenarios,
    ...env,
  }), createSimulatorLogger("silent"));
  return { runtime, connections };
}

it("runs the disabled check through a linked release directory and stays inert on import", () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "aeolus-launch-"));
  try {
    const link = path.join(tmp, "linked release");
    fs.symlinkSync(import.meta.dirname, link, "junction");
    const entry = path.join(link, "index.ts");
    const env: NodeJS.ProcessEnv = { ...process.env, AEOLUS_SIMULATOR_LOG_LEVEL: "info" };
    delete env.AEOLUS_SIMULATOR_ENABLED;
    const launch = (...args: string[]) => spawnSync(process.execPath, ["--import", "tsx", ...args], {
      cwd: path.resolve(import.meta.dirname, "../.."),
      env,
      encoding: "utf8", timeout: 15_000,
    });

    const direct = launch(entry);
    expect(direct.status).toBe(0);
    expect(direct.stdout).toContain("Aeolus simulator is disabled");
    const imported = launch("--input-type=module", "-e",
      "import { pathToFileURL } from 'node:url'; await import(pathToFileURL(process.argv[1]).href)",
      fs.realpathSync(entry));
    expect(imported.status).toBe(0);
    expect(imported.stdout).toBe("");
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
}, 40_000);

describe("Simulator process", () => {
  // Never attach handlers to the test runner or signal the real process.
  function bootEnvironment(env: NodeJS.ProcessEnv) {
    const signals = new EventEmitter();
    const exit = vi.fn();
    vi.stubGlobal("process", Object.create(process, {
      env: { value: { AEOLUS_SIMULATOR_LOG_LEVEL: "silent", ...env } },
      on: { value: signals.on.bind(signals) },
      exit: { value: exit },
    }));
    return { signals, exit, connections: fakeBroker() };
  }

  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { vi.unstubAllGlobals(); connect.mockReset(); vi.useRealTimers(); });

  it("stays offline and returns cleanly unless explicitly enabled", async () => {
    const { signals, exit } = bootEnvironment({});
    await main();
    expect(connect).not.toHaveBeenCalled();
    expect(signals.eventNames()).toEqual([]);
    expect(exit).not.toHaveBeenCalled();
  });

  it("starts the showcase by default and shuts it down once on overlapping signals", async () => {
    const { signals, exit, connections } = bootEnvironment({ AEOLUS_SIMULATOR_ENABLED: "true" });
    await main();
    const wire = connections[0];
    expect(wire.subscriptions).toEqual(expect.arrayContaining([farm.pump, room.exit, stage.dmx]));
    expect(wire.subscriptions).not.toContain(PUMP_COMMAND_TOPIC);
    expect(wire.ended).toBe(false);

    signals.emit("SIGTERM");
    signals.emit("SIGINT");
    await vi.advanceTimersByTimeAsync(0);
    expect(wire.ended).toBe(true);
    expect(exit).toHaveBeenCalledExactlyOnceWith(0);
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("SimulatorRuntime", () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => { connect.mockReset(); vi.useRealTimers(); });

  it("refuses an unknown scenario before connecting", async () => {
    const { runtime } = setup("unknown-scene");
    try {
      await expect(runtime.start()).rejects.toThrow('Unknown simulator scenario "unknown-scene"');
      expect(connect).not.toHaveBeenCalled();
    } finally { await runtime.stop(); }
  });

  it("does not subscribe or schedule refreshes without devices or stimuli", async () => {
    const { runtime, connections } = setup("", { MQTT_USERNAME: "sim", MQTT_PASSWORD: "fixture" });
    try {
      await runtime.start();
      expect(connect).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({
        username: "sim", password: "fixture", protocolVersion: 5,
      }));
      expect(connections[0].subscriptions).toEqual([]);
      expect(vi.getTimerCount()).toBe(0);
    } finally { await runtime.stop(); }
  });

  it("keeps an exhausted stage pulse off while a fade owns the last timer", async () => {
    const { runtime, connections } = setup("stage-show", { AEOLUS_SIMULATOR_MAX_PENDING_TIMERS: "1" });
    try {
      await runtime.start();
      const wire = connections[0];
      const dmx = runtime.getRegistry().getController(stageKeys.dmx)!;
      const fx = runtime.getRegistry().getController(stageKeys.fx)!;
      await wire.dispatch(stage.dmx, { scene: "gold", transitionMs: 1000 });
      await wire.dispatch(stage.fx, { active: true, effect: "rain", pulseMs: 800 });
      expect(fx.read()).toMatchObject({ active: false, effect: "none", lastEffect: "rain" });
      expect(dmx.read().transitioning).toBe(true);
      await vi.advanceTimersByTimeAsync(1000);
      await wire.dispatch(stage.fx, { active: true, effect: "rain", pulseMs: 800 });
      expect(fx.read().active).toBe(true);
      await vi.advanceTimersByTimeAsync(800);
      expect(fx.read().active).toBe(false);
    } finally { await runtime.stop(); }
  });

  it("does not restart a finished effect when its acknowledgement was delayed", async () => {
    const { runtime, connections } = setup("stage-show");
    try {
      await runtime.start();
      const wire = connections[0];
      const fx = runtime.getRegistry().getController(stageKeys.fx)!;
      runtime.getFaults().arm(stageKeys.fx, { ackDelayMs: 1200 });
      await wire.dispatch(stage.fx, {
        active: true, effect: "strobe", pulseMs: 800, correlationId: "fx", responseTopic: "aeolus/acks/stage",
      });
      expect(fx.read().active).toBe(true);
      await vi.advanceTimersByTimeAsync(800);
      expect(fx.read().active).toBe(false);
      await vi.advanceTimersByTimeAsync(400);
      expect(wire.messages.at(-1)).toMatchObject({ topic: "aeolus/acks/stage", body: { success: true } });
      expect(fx.read().active).toBe(false);
    } finally { await runtime.stop(); }
  });

  it.each([
    ["stage-show", stage.fx, { active: true, effect: "strobe" }, stageEvents.trip, { active: true, effect: "rain" }],
    ["stage-show", stage.fx, { active: false }, stageEvents.trip, { active: true, effect: "rain" }],
    ["stage-show", stage.dmx, { scene: "gold" }, stageEvents.reset, { scene: "red" }],
    ["wildlife", wildlife.deterrent, { active: true }, wildlifeEvents.reset, { active: true, target: "fox" }],
    ["wildlife", wildlife.denFan, { active: true }, wildlifeEvents.nestReset, { active: true, commandRpm: 1111 }],
    ["wildlife", wildlife.denFan, { active: false }, wildlifeEvents.reset, { active: true, commandRpm: 1111 }],
  ] as const)("discards a delayed mismatch on %s %s for %j after %s", async (scenario, topic, params, reset, mismatch) => {
    const { runtime, connections } = setup(scenario);
    try {
      await runtime.start();
      const wire = connections[0];
      const device = runtime.getRegistry().getByCommandTopic(topic)!;
      runtime.getFaults().arm(device.definition.key, { stateDelayMs: 600, mismatchNextState: mismatch });
      await wire.dispatch(topic, params);
      await vi.advanceTimersByTimeAsync(400);
      await wire.stimulus(reset);
      const restored = device.controller.read();
      wire.messages.length = 0;
      await vi.advanceTimersByTimeAsync(200);
      expect(device.controller.read()).toEqual(restored);
      expect(wire.messages.filter(m => m.topic === device.definition.stateTopic)).toEqual([]);
    } finally { await runtime.stop(); }
  });

  it("acknowledges the den fan command after a nest reset without restoring its mismatched reading", async () => {
    const { runtime, connections } = setup("wildlife");
    try {
      await runtime.start();
      const wire = connections[0];
      const fan = runtime.getRegistry().getController(wildlifeKeys.denFan)!;
      const initial = fan.read();
      runtime.getFaults().arm(wildlifeKeys.denFan, { ackDelayMs: 700, mismatchNextState: { active: true, commandRpm: 1111 } });
      await wire.dispatch(wildlife.denFan, { active: true, correlationId: "fan", responseTopic: "aeolus/acks/fan" });
      await vi.advanceTimersByTimeAsync(200);
      expect(fan.read().active).toBe(true);
      await wire.stimulus(wildlifeEvents.nestReset);
      wire.messages.length = 0;
      await vi.advanceTimersByTimeAsync(500);
      expect(wire.messages).toMatchObject([{ topic: "aeolus/acks/fan", body: { success: true, correlationId: "fan" } }]);
      expect(fan.read()).toEqual(initial);
    } finally { await runtime.stop(); }
  });

  it.each([true, false])("retires a delayed den fan mismatch on replacement with active=%s", async active => {
    const { runtime, connections } = setup("wildlife");
    try {
      await runtime.start();
      const wire = connections[0];
      const fan = runtime.getRegistry().getController(wildlifeKeys.denFan)!;
      runtime.getFaults().arm(wildlifeKeys.denFan, {
        stateDelayMs: 1600, mismatchNextState: { active: !active, commandRpm: 1111 },
      });
      await wire.dispatch(wildlife.denFan, { active: !active });
      await vi.advanceTimersByTimeAsync(200);
      await wire.dispatch(wildlife.denFan, { active, rpm: 1600 });
      await vi.advanceTimersByTimeAsync(1400);
      const rpm = active ? 1600 : 0;
      expect(fan.read()).toMatchObject({ active, commandRpm: rpm, measuredRpm: rpm });
    } finally { await runtime.stop(); }
  });

  it("keeps the current den fan mismatch after spin-up and a rejected replacement", async () => {
    const { runtime, connections } = setup("wildlife");
    try {
      await runtime.start();
      const wire = connections[0];
      const fan = runtime.getRegistry().getController(wildlifeKeys.denFan)!;
      runtime.getFaults().arm(wildlifeKeys.denFan, { stateDelayMs: 1600, mismatchNextState: { measuredRpm: 1111 } });
      await wire.dispatch(wildlife.denFan, { active: true });
      await wire.dispatch(wildlife.denFan, { active: true, rpm: 4000 });
      await vi.advanceTimersByTimeAsync(1599);
      expect(fan.read().measuredRpm).toBe(1800);
      await vi.advanceTimersByTimeAsync(1);
      expect(fan.read()).toMatchObject({ active: true, commandRpm: 1800, measuredRpm: 1111 });
    } finally { await runtime.stop(); }
  });

  it("keeps a safety trip in force when an earlier FX acknowledgement releases a mismatched report", async () => {
    const { runtime, connections } = setup("stage-show");
    try {
      await runtime.start();
      const wire = connections[0];
      const fx = runtime.getRegistry().getController(stageKeys.fx)!;
      runtime.getFaults().arm(stageKeys.fx, { ackDelayMs: 1500, mismatchNextState: { active: true, effect: "rain" } });
      await wire.dispatch(stage.fx, {
        active: true, effect: "strobe", pulseMs: 6000, correlationId: "first", responseTopic: "aeolus/acks/stage",
      });
      await vi.advanceTimersByTimeAsync(400);
      expect(fx.read().active).toBe(true);
      await wire.stimulus(stageEvents.trip);
      expect(fx.read().active).toBe(false);
      await vi.advanceTimersByTimeAsync(1100);
      expect(wire.messages.at(-1)).toMatchObject({ topic: "aeolus/acks/stage", body: { success: true } });
      expect(fx.read()).toMatchObject({ active: false, effect: "none" });
    } finally { await runtime.stop(); }
  });

  it("isolates a replacement effect and duplicate delivery under a shared four-timer limit", async () => {
    const { runtime, connections } = setup("stage-show,wildlife", {
      AEOLUS_SIMULATOR_MAX_PENDING_TIMERS: "4", AEOLUS_SIMULATOR_MAX_DELAY_MS: "127",
    });
    try {
      await runtime.start();
      const wire = connections[0];
      const fx = runtime.getRegistry().getController(stageKeys.fx)!;
      const fan = runtime.getRegistry().getController(wildlifeKeys.deterrent)!;
      const first = {
        active: true, effect: "rain", pulseMs: 1800, correlationId: "first", responseTopic: "aeolus/acks/stage",
      };
      await wire.dispatch(stage.fx, first);
      await wire.dispatch(stage.dmx, { scene: "gold", transitionMs: 2401 });
      await wire.dispatch(wildlife.deterrent, { active: true, pulseMs: 3200 });
      await vi.advanceTimersByTimeAsync(400);
      await wire.dispatch(stage.fx, { ...first, effect: "strobe", pulseMs: 2300, correlationId: "second" });
      await wire.dispatch(stage.fx, first);
      await vi.advanceTimersByTimeAsync(2299);
      expect(fx.read()).toMatchObject({ active: true, effect: "strobe", hitsToday: 8 });
      await vi.advanceTimersByTimeAsync(1);
      expect(fx.read()).toMatchObject({ active: false, effect: "none" });
      expect(fan.read().active).toBe(true);
      await vi.advanceTimersByTimeAsync(500);
      expect(fan.read().active).toBe(false);
    } finally { await runtime.stop(); }
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rebuilds lost cue and effects readings on the next stage commands", async () => {
    const { runtime, connections } = setup("stage-show");
    try {
      await runtime.start();
      const wire = connections[0];
      const dmx = runtime.getRegistry().getController(stageKeys.dmx)!;
      const fx = runtime.getRegistry().getController(stageKeys.fx)!;
      // Model a controller reset that loses the last cue, haze level and daily counter.
      runtime.getFaults().arm(stageKeys.dmx, { mismatchNextState: { scene: null, cueNumber: null } });
      runtime.getFaults().arm(stageKeys.fx, { mismatchNextState: { haze: null, hitsToday: null } });
      await wire.dispatch(stage.dmx, { scene: "red" });
      await wire.dispatch(stage.fx, { active: false });
      await vi.advanceTimersByTimeAsync(1000);
      expect(dmx.read()).toMatchObject({ scene: null, cueNumber: null });
      expect(fx.read()).toMatchObject({ haze: null, hitsToday: null });

      await wire.dispatch(stage.dmx, { scene: "gold", transitionMs: 500 });
      await wire.dispatch(stage.fx, { active: true, effect: "strobe", pulseMs: 800 });
      expect(dmx.read()).toMatchObject({ scene: "gold", fromScene: "wash", cueNumber: 1, transitioning: true });
      expect(fx.read()).toMatchObject({ active: true, effect: "strobe", hitsToday: 1, haze: 28 });
      await vi.advanceTimersByTimeAsync(500);
      expect(dmx.read()).toMatchObject({ transitioning: false, fromScene: "gold" });
      expect(fx.read().active).toBe(true);
      await vi.advanceTimersByTimeAsync(300);
      expect(fx.read()).toMatchObject({ active: false, hitsToday: 1 });
    } finally { await runtime.stop(); }
  });

  it("recovers the intercom channel and hint counts after interrupted room feedback", async () => {
    const { runtime, connections } = setup("escape-room");
    try {
      await runtime.start();
      const wire = connections[0];
      const intercom = runtime.getRegistry().getController(roomKeys.intercom)!;
      const display = runtime.getRegistry().getController(roomKeys.hint)!;
      runtime.getFaults().arm(roomKeys.intercom, { mismatchNextState: { room: null, transmissionsToday: null } });
      runtime.getFaults().arm(roomKeys.hint, { mismatchNextState: { hintsSent: null } });
      await wire.dispatch(room.intercom, { tx: true, room: "Vault" });
      await wire.dispatch(room.hint, { message: "Check the clock" });
      expect(intercom.read()).toMatchObject({ room: null, transmissionsToday: null });
      expect(display.read().hintsSent).toBeNull();

      await wire.dispatch(room.intercom, { tx: true });
      expect(intercom.read()).toMatchObject({ tx: true, room: "Library", transmissionsToday: 1 });
      await wire.dispatch(room.intercom, { tx: false });
      await wire.dispatch(room.hint, { message: "Read the map" });
      expect(intercom.read()).toMatchObject({ tx: false, room: "Library", transmissionsToday: 1 });
      expect(display.read()).toMatchObject({ room: "Library", message: "Read the map", hintsSent: 1 });
    } finally { await runtime.stop(); }
  });

  it("does not charge for unavailable generator output and resumes metering after recovery", async () => {
    const { runtime, connections } = setup("off-grid-bunker");
    try {
      await runtime.start();
      const wire = connections[0];
      const generator = runtime.getRegistry().getController(bunkerKeys.generator)!;
      const bus = runtime.getRegistry().getController(bunkerKeys.power)!;
      const baseline = bus.read().netW as number;
      // Lose the wattmeter after the 1.4 s ramp, before the first 2 s fuel tick.
      runtime.getFaults().arm(bunkerKeys.generator, { mismatchNextState: { outputW: null }, stateDelayMs: 1500 });
      await wire.dispatch(bunker.generator, { on: true });
      await vi.advanceTimersByTimeAsync(8000);
      expect(generator.read()).toMatchObject({ on: true, fuel: 62, outputW: null });

      runtime.getFaults().clear(bunkerKeys.generator);
      await wire.dispatch(bunker.generator, { on: true });
      expect(bus.read().netW).toBe(baseline);
      await vi.advanceTimersByTimeAsync(1400);
      expect(generator.read().outputW).toBe(2200);
      expect(bus.read().netW).toBe(baseline + 2200);
      await vi.advanceTimersByTimeAsync(8000);
      expect(generator.read().fuel).toBeLessThan(62);
    } finally { await runtime.stop(); }
  });

  it.each([
    [wildlifeKeys.deterrent, wildlife.deterrent, "activationsToday", 1],
    [wildlifeKeys.denFan, wildlife.denFan, "runsToday", 5],
  ] as const)("can stop and restart %s after losing the tachometer and run counter", async (key, topic, counter, runs) => {
    const { runtime, connections } = setup("wildlife");
    try {
      await runtime.start();
      const wire = connections[0];
      const fan = runtime.getRegistry().getController(key)!;
      runtime.getFaults().arm(key, { mismatchNextState: { measuredRpm: null, [counter]: null } });
      await wire.dispatch(topic, { active: true });
      expect(fan.read()).toMatchObject({ active: true, measuredRpm: null, [counter]: null });
      await wire.dispatch(topic, { active: false });
      await vi.advanceTimersByTimeAsync(1000);
      expect(fan.read()).toMatchObject({ active: false, measuredRpm: 0, commandRpm: 0 });

      await wire.dispatch(topic, { active: true, rpm: 1600 });
      expect(fan.read()).toMatchObject({ active: true, commandRpm: 1600, measuredRpm: 0, [counter]: runs });
      await vi.advanceTimersByTimeAsync(1200);
      expect(fan.read().measuredRpm).toBe(1600);
    } finally { await runtime.stop(); }
  });

  it.each([
    ["agriculture", farm.pump, { on: "false" }, /boolean on/],
    ["agriculture", farm.shedFill, { on: false }, /on=true/],
    ["agriculture", farm.houseFill, { on: 1 }, /on=true/],
    ["agriculture", farm.recall, { active: false }, /active=true/],
    ["agriculture", farm.troughRefill, { active: "true" }, /active=true/],
    ["agriculture", farm.chargerBank, {}, /boolean on/],
    ["escape-room", room.exit, { locked: 0 }, /boolean locked/],
    ["escape-room", room.hint, {}, /message/],
    ["escape-room", room.fx, { scene: "missing" }, /scene/],
    ["escape-room", room.intercom, { tx: 1 }, /boolean tx/],
    ["underground-mining", mine.ventilation, {}, /mode/],
    ["underground-mining", mine.muster, { active: 1 }, /boolean active/],
    ["underground-mining", mine.sumpPump, { on: "true" }, /boolean on/],
    ["stage-show", stage.dmx, { scene: "typo" }, /scene/],
    ["stage-show", stage.dmx, { master: "bad" }, /master/],
    ["stage-show", stage.fx, { effect: "strobe" }, /boolean active/],
    ["stage-show", stage.fx, { active: true, effect: "missing" }, /effect/],
    ["research-vessel", vessel.ctdWinch, {}, /mode/],
    ["research-vessel", vessel.rovVehicle, {}, /mode/],
    ["research-vessel", vessel.tsgPump, { on: "true" }, /boolean on/],
    ["wildlife", wildlife.denFan, { active: "false" }, /boolean active/],
  ] as const)("%s returns only a negative ACK on %s for %j", async (scenario, topic, params, reason) => {
    const { runtime, connections } = setup(scenario);
    try {
      await runtime.start();
      const wire = connections[0];
      wire.messages.length = 0;
      wire.emit("message", topic, Buffer.from(JSON.stringify({
        ...params, correlationId: "invalid", responseTopic: "aeolus/acks/rejected",
      })));
      // No success state may leak out, even from a delayed transition.
      await vi.advanceTimersByTimeAsync(8000);
      expect(wire.messages).toMatchObject([{
        topic: "aeolus/acks/rejected",
        body: { correlationId: "invalid", success: false, error: expect.stringMatching(reason) },
      }]);
    } finally { await runtime.stop(); }
  });

  it("rejects exactly one command after a declared event, then acknowledges before flow is observed", async () => {
    const { runtime, connections } = setup("reference-water");
    try {
      await runtime.start();
      const wire = connections[0];
      wire.messages.length = 0;
      const event = Buffer.from(JSON.stringify({
        schema: AUTOMATION_EVENT_SCHEMA, name: STIMULUS.rejectNextPump, payload: {},
        meta: { eventId: "evt-1", timestamp: 1, source: { kind: "automation" }, traceId: "evt-1", depth: 0 },
      }));
      wire.emit("message", "unrelated/topic", event);
      await vi.advanceTimersByTimeAsync(0);
      expect(runtime.getFaults().peek("transfer-pump")).toBeUndefined();
      wire.emit("message", "aeolus/events/test/" + STIMULUS.rejectNextPump, event);
      await wire.pump("first");
      expect(wire.messages).toMatchObject([{
        topic: "aeolus/acks/pump",
        body: { correlationId: "first", success: false, error: expect.stringMatching(/interlock/i) },
      }]);

      wire.messages.length = 0;
      await wire.pump("second");
      expect(wire.messages).toContainEqual(expect.objectContaining({
        topic: "aeolus/acks/pump", body: { correlationId: "second", success: true },
        options: expect.objectContaining({ retain: false, properties: { correlationData: Buffer.from("second") } }),
      }));
      expect(runtime.getRegistry().getController("transfer-pump")?.read()).toEqual({ on: true, running: true });
      vi.advanceTimersByTime(49);
      expect(wire.messages.some(m => m.topic === STATE_TOPICS.flow)).toBe(false);
      vi.advanceTimersByTime(1);
      expect(wire.messages.at(-1)).toMatchObject({ topic: STATE_TOPICS.flow, body: { litresPerMinute: 120 } });
    } finally { await runtime.stop(); }
  });

  it("keeps only one timer when the flow observation consumes the last delay slot", async () => {
    const { runtime, connections } = setup("reference-water", { AEOLUS_SIMULATOR_MAX_PENDING_TIMERS: "1" });
    try {
      await runtime.start();
      const wire = connections[0];
      wire.messages.length = 0;
      runtime.getFaults().arm("transfer-pump", { ackDelayMs: 300, stateDelayMs: 600 });
      await wire.pump("bounded");
      expect(vi.getTimerCount()).toBe(1);
      expect(wire.messages).toContainEqual(expect.objectContaining({
        topic: "aeolus/acks/pump", body: { correlationId: "bounded", success: true },
      }));
      expect(wire.messages).toContainEqual(expect.objectContaining({
        topic: STATE_TOPICS.pump, body: { on: true, running: true },
      }));
      vi.advanceTimersByTime(50);
      expect(wire.messages.at(-1)).toMatchObject({ topic: STATE_TOPICS.flow, body: { litresPerMinute: 120 } });
      expect(vi.getTimerCount()).toBe(0);
    } finally { await runtime.stop(); }
  });

  it.each([
    ["ackDelayMs", "cutoff"],
    ["stateDelayMs", "cutoff"],
    ["ackDelayMs", farmEvents.boundaryBreach],
    ["stateDelayMs", farmEvents.moveHerd],
    ["ackDelayMs", farmEvents.livestockReset],
  ] as const)("ignores a late recall report with %s after %s", async (delay, end) => {
    const { runtime, connections } = setup("agriculture");
    try {
      await runtime.start();
      const wire = connections[0];
      const recall = runtime.getRegistry().getByCommandTopic(farm.recall)!;
      const delayMs = end === "cutoff" ? 4000 : 1000;
      runtime.getFaults().arm(recall.definition.key, {
        [delay]: delayMs,
        ...(delay === "stateDelayMs" ? { mismatchNextState: { active: true, stale: true } } : {}),
      });
      wire.messages.length = 0;
      await wire.dispatch(farm.recall, { active: true, correlationId: "r", responseTopic: "aeolus/acks/recall" });
      await vi.advanceTimersByTimeAsync(500);
      if (end !== "cutoff") await wire.stimulus(end);
      await vi.advanceTimersByTimeAsync(delayMs - 500);
      expect(wire.messages.filter(m => m.topic === "aeolus/acks/recall")).toMatchObject([
        { body: { correlationId: "r", success: true } },
      ]);
      expect(recall.controller.read()).toEqual({ active: false });
      for (const report of wire.messages.filter(m => m.topic === farmState.recall)) {
        expect(report.body).toEqual({ active: false });
      }
    } finally { await runtime.stop(); }
  });

  it("reconnects with the actual water balance after two valve fills and a pump batch while offline", async () => {
    const { runtime, connections } = setup("agriculture", { AEOLUS_SIMULATOR_BASE_RETRY_DELAY_MS: "3000" });
    try {
      await runtime.start();
      const wire = connections[0];
      await wire.dispatch(farm.houseFill, { on: true });
      await wire.dispatch(farm.shedFill, { on: true });
      await wire.dispatch(farm.pump, { on: true, litres: 500 });
      wire.emit("close");
      wire.messages.length = 0;
      await vi.advanceTimersByTimeAsync(3000);
      expect(wire.messages).toEqual([]);
      const readings = Object.fromEntries(connections[1].messages.map(m => [m.topic, m.body]));
      expect(readings).toMatchObject({
        [farmState.house]: { litres: 3000 },
        [farmState.shed]: { litres: 6400 },
        [farmState.dam]: { litres: 48700 },
        [farmState.header]: { litres: 2670 },
        [farmState.flow]: { totalLitres: 18920, batchActive: false },
        [farmState.houseFill]: { on: false },
        [farmState.shedFill]: { on: false },
        [farmState.pump]: { on: false, running: false },
      });
    } finally { await runtime.stop(); }
  });

  it("does not leave the pump or its load running on a second start into a full header", async () => {
    const { runtime, connections } = setup("agriculture");
    try {
      await runtime.start();
      const wire = connections[0];
      const pump = runtime.getRegistry().getByCommandTopic(farm.pump)!.controller;
      await wire.dispatch(farm.pump, { on: true, litres: 3000 });
      await vi.advanceTimersByTimeAsync(3400);
      expect(pump.read()).toMatchObject({ on: true, running: true });
      await wire.dispatch(farm.pump, {
        on: true, correlationId: "second", responseTopic: "aeolus/acks/farm",
      });
      await vi.advanceTimersByTimeAsync(5000);
      const readings = Object.fromEntries(wire.messages.map(m => [m.topic, m.body]));
      expect(readings).toMatchObject({
        "aeolus/acks/farm": { success: true, correlationId: "second" },
        [farmState.header]: { litres: 5000 },
        [farmState.dam]: { litres: 47450 },
        [farmState.flow]: { totalLitres: 20170, batchActive: false, litresPerMinute: 0 },
        [farmState.pump]: { on: false, running: false },
        [farmState.battery]: { pumpKw: 0, loadKw: 0.72 },
      });
    } finally { await runtime.stop(); }
  });

  it("keeps a stopped pump off on reconnect when the full-header response was suppressed", async () => {
    const { runtime, connections } = setup("agriculture", { AEOLUS_SIMULATOR_BASE_RETRY_DELAY_MS: "1000" });
    try {
      await runtime.start();
      const wire = connections[0];
      const pump = runtime.getRegistry().getByCommandTopic(farm.pump)!;
      await wire.dispatch(farm.pump, { on: true, litres: 3000 });
      // The last delivery has occurred but the automatic cutoff is still pending.
      await vi.advanceTimersByTimeAsync(3400);
      expect(pump.controller.read().running).toBe(true);
      wire.messages.length = 0;
      runtime.getFaults().arm(pump.definition.key, { suppressNextState: true });
      await wire.dispatch(farm.pump, { on: true, correlationId: "again", responseTopic: "aeolus/acks/farm" });
      await vi.advanceTimersByTimeAsync(1000);
      expect(wire.messages.find(m => m.topic === "aeolus/acks/farm")?.body).toMatchObject({ success: true });
      expect(wire.messages.some(m => m.topic === farmState.pump)).toBe(false);
      wire.emit("close");
      await vi.advanceTimersByTimeAsync(1000);
      const readings = Object.fromEntries(connections[1].messages.map(m => [m.topic, m.body]));
      expect(readings).toMatchObject({
        [farmState.pump]: { on: false, running: false },
        [farmState.flow]: { batchActive: false },
        [farmState.battery]: { pumpKw: 0 },
      });
    } finally { await runtime.stop(); }
  });

  it.each(["ackDelayMs", "stateDelayMs"])("invalidates normal and mismatched reports after a water reset with %s", async (delay) => {
    const { runtime, connections } = setup("agriculture,stage-show,wildlife");
    try {
      await runtime.start();
      const wire = connections[0];
      const topics = [farm.houseFill, farm.shedFill, farm.pump];
      for (const topic of topics) {
        const device = runtime.getRegistry().getByCommandTopic(topic)!;
        runtime.getFaults().arm(device.definition.key, {
          [delay]: 600,
          ...(topic === farm.pump ? { mismatchNextState: { on: true, running: false } } : {}),
        });
        await wire.dispatch(topic, { on: true, correlationId: topic, responseTopic: "aeolus/acks/farm" });
      }
      await wire.dispatch(stage.fx, { active: true, effect: "rain", pulseMs: 2600 });
      await wire.dispatch(wildlife.deterrent, { active: true, pulseMs: 3200 });
      await vi.advanceTimersByTimeAsync(400);
      await wire.stimulus(farmEvents.waterReset);
      // The old reports would arrive before the original cutoff for every device.
      await vi.advanceTimersByTimeAsync(200);
      for (const topic of topics) {
        expect(runtime.getRegistry().getByCommandTopic(topic)!.controller.read().on).toBe(false);
      }
      expect(wire.messages.filter(m => m.topic === "aeolus/acks/farm")).toHaveLength(3);
      expect(runtime.getRegistry().getController(stageKeys.fx)!.read().active).toBe(true);
      expect(runtime.getRegistry().getController(wildlifeKeys.deterrent)!.read().active).toBe(true);
    } finally { await runtime.stop(); }
  });

  it("publishes a current pump mismatch once and retains the delay for the next real report", async () => {
    const { runtime, connections } = setup("agriculture");
    try {
      await runtime.start();
      const wire = connections[0];
      const pump = runtime.getRegistry().getByCommandTopic(farm.pump)!;
      const reports = () => wire.messages.filter(m => m.topic === farmState.pump).map(m => m.body);
      wire.messages.length = 0;
      runtime.getFaults().arm(pump.definition.key, { mismatchNextState: { on: true, running: false }, stateDelayMs: 100 });
      await wire.dispatch(farm.pump, { on: true });
      await vi.advanceTimersByTimeAsync(99);
      expect(reports()).toEqual([]);
      await vi.advanceTimersByTimeAsync(1);
      expect(reports()).toEqual([{ on: true, running: false }]);
      await wire.dispatch(farm.pump, { on: true });
      await vi.advanceTimersByTimeAsync(99);
      expect(reports()).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      expect(reports()).toEqual([{ on: true, running: false }, { on: true, running: true }]);
    } finally { await runtime.stop(); }
  });

  it("sends the valve ACK before the delayed ON and still closes at 1200 ms", async () => {
    const { runtime, connections } = setup("agriculture");
    try {
      await runtime.start();
      const wire = connections[0];
      wire.messages.length = 0;
      const valve = runtime.getRegistry().getByCommandTopic(farm.houseFill)!;
      runtime.getFaults().arm(valve.definition.key, { ackDelayMs: 200, stateDelayMs: 300 });
      await wire.dispatch(farm.houseFill, { on: true, correlationId: "valve", responseTopic: "aeolus/acks/valve" });
      expect(wire.messages).toEqual([]);
      await vi.advanceTimersByTimeAsync(200);
      expect(wire.messages).toMatchObject([{ topic: "aeolus/acks/valve", body: { success: true } }]);
      await vi.advanceTimersByTimeAsync(299);
      expect(valve.controller.read().on).toBe(false);
      await vi.advanceTimersByTimeAsync(1);
      expect(wire.messages.at(-1)).toMatchObject({ topic: farmState.houseFill, body: { on: true } });
      await vi.advanceTimersByTimeAsync(700);
      expect(wire.messages.at(-1)).toMatchObject({ topic: farmState.houseFill, body: { on: false } });
    } finally { await runtime.stop(); }
  });

  it("suppresses a valve ON report independently of the physical delivery", async () => {
    const { runtime, connections } = setup("agriculture");
    try {
      await runtime.start();
      const wire = connections[0];
      wire.messages.length = 0;
      const valve = runtime.getRegistry().getByCommandTopic(farm.shedFill)!;
      runtime.getFaults().arm(valve.definition.key, { suppressNextState: true });
      await wire.dispatch(farm.shedFill, { on: true, correlationId: "valve", responseTopic: "aeolus/acks/valve" });
      await vi.advanceTimersByTimeAsync(1200);
      expect(wire.messages[0]).toMatchObject({ topic: "aeolus/acks/valve", body: { success: true } });
      expect(wire.messages.some(m => m.topic === farmState.shedFill)).toBe(false);
      expect(wire.messages.find(m => m.topic === farmState.shed)).toMatchObject({ body: { litres: 6400 } });
    } finally { await runtime.stop(); }
  });

  it.each(["ackDelayMs", "stateDelayMs"])("ignores stale ON reports after the physical cutoff with %s", async (delay) => {
    const { runtime, connections } = setup("agriculture");
    try {
      await runtime.start();
      const wire = connections[0];
      const pump = runtime.getRegistry().getByCommandTopic(farm.pump)!;
      const valve = runtime.getRegistry().getByCommandTopic(farm.houseFill)!;
      runtime.getFaults().arm(pump.definition.key, { [delay]: 3000 });
      runtime.getFaults().arm(valve.definition.key, { [delay]: 3000 });
      await wire.dispatch(farm.pump, { on: true, litres: 500, correlationId: "p", responseTopic: "aeolus/acks/p" });
      await wire.dispatch(farm.houseFill, { on: true, correlationId: "v", responseTopic: "aeolus/acks/v" });
      await vi.advanceTimersByTimeAsync(3000);
      const readings = Object.fromEntries(wire.messages.map(m => [m.topic, m.body]));
      expect(readings).toMatchObject({
        "aeolus/acks/p": { success: true, correlationId: "p" },
        "aeolus/acks/v": { success: true, correlationId: "v" },
        [farmState.house]: { litres: 3000 },
        [farmState.header]: { litres: 3310 },
        [farmState.flow]: { totalLitres: 18920, batchActive: false, litresPerMinute: 0 },
        [farmState.pump]: { on: false, running: false },
        [farmState.houseFill]: { on: false },
        [farmState.battery]: { pumpKw: 0, loadKw: 0.72 },
      });
    } finally { await runtime.stop(); }
  });

  it("restores the changed readings on reconnect and cancels refresh and retry on stop", async () => {
    const { runtime, connections } = setup("reference-water", {
      AEOLUS_SIMULATOR_STATE_REFRESH_MS: "500",
      AEOLUS_SIMULATOR_BASE_RETRY_DELAY_MS: "750",
    });
    const subscriptions = [PUMP_COMMAND_TOPIC, "aeolus/events/#"];
    try {
      await runtime.start();
      const first = connections[0];
      expect(first.subscriptions).toEqual(subscriptions);
      expect(first.messages).toHaveLength(4);
      await first.pump("move");
      first.emit("close");
      first.messages.length = 0;
      await vi.advanceTimersByTimeAsync(749);
      // Flow and a refresh were due while disconnected. No buffered replay.
      expect(first.messages).toEqual([]);
      expect(connections).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1);
      const second = connections[1];
      expect(second.subscriptions).toEqual(subscriptions);
      expect(second.messages).toHaveLength(4);
      expect(second.messages.every(m => m.options.retain === true)).toBe(true);
      expect(Object.fromEntries(second.messages.map(m => [m.topic, m.body]))).toEqual({
        [STATE_TOPICS.sourceTank]: { levelPct: 70, litres: 42000 },
        [STATE_TOPICS.headerTank]: { levelPct: 100, litres: 5000 },
        [STATE_TOPICS.pump]: { on: true, running: true },
        [STATE_TOPICS.flow]: { litresPerMinute: 120 },
      });
      const snapshot = second.messages.splice(0);
      vi.advanceTimersByTime(249);
      expect(second.messages).toEqual([]);
      vi.advanceTimersByTime(1);
      expect(second.messages).toEqual(snapshot);
      second.emit("close");
    } finally { await runtime.stop(); }
    expect(connections[1].ended).toBe(true);
    await vi.advanceTimersByTimeAsync(2000);
    expect(connections).toHaveLength(2);
    expect(vi.getTimerCount()).toBe(0);
  });
});
