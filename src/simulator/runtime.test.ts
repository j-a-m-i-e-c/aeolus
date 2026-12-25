import { EventEmitter } from "node:events";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { IClientPublishOptions } from "mqtt";
import { AUTOMATION_EVENT_SCHEMA } from "../automations/automation-event-service.js";
import { loadSimulatorConfig } from "./config.js";
import { createSimulatorLogger } from "./logger.js";
import { SimulatorRuntime } from "./runtime.js";
import { AGRICULTURE_COMMAND_TOPICS as farm } from "./scenarios/agriculture.js";
import { ESCAPE_ROOM_COMMAND_TOPICS as room } from "./scenarios/escape-room.js";
import { RESEARCH_VESSEL_COMMAND_TOPICS as vessel } from "./scenarios/research-vessel.js";
import { STAGE_SHOW_COMMAND_TOPICS as stage } from "./scenarios/stage-show.js";
import { UNDERGROUND_MINING_COMMAND_TOPICS as mine } from "./scenarios/underground-mining.js";
import { WILDLIFE_COMMAND_TOPICS as wildlife } from "./scenarios/wildlife.js";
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

  async pump(id: string) {
    this.emit("message", PUMP_COMMAND_TOPIC, Buffer.from('{"on":true}'), {
      properties: { correlationData: Buffer.from(id), responseTopic: "aeolus/acks/pump" },
    });
    // Drain the command queue without advancing to the delayed flow reading.
    await vi.advanceTimersByTimeAsync(0);
  }
}

function setup(scenarios: string, env: NodeJS.ProcessEnv = {}) {
  const connections: BrokerConnection[] = [];
  connect.mockImplementation(() => {
    const client = new BrokerConnection();
    connections.push(client);
    queueMicrotask(() => client.emit("connect"));
    return client;
  });
  const runtime = new SimulatorRuntime(loadSimulatorConfig({
    AEOLUS_SIMULATOR_ENABLED: "true",
    AEOLUS_SIMULATOR_SCENARIOS: scenarios,
    ...env,
  }), createSimulatorLogger("silent"));
  return { runtime, connections };
}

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
