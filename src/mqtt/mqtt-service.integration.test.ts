// Exercise production MQTT ingestion through the event bus and SQLite registry.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import { createTestDatabase } from "../__test-helpers__/database-factory.js";
import { connectTestMqtt, type TestMqtt } from "../__test-helpers__/mock-mqtt.js";
import { DEVICE_STATE_CHANGE, MQTT_RAW_MESSAGE } from "../core/event-bus.js";
import { DeviceRegistry } from "../core/device-registry.js";
import type { NormalizedEvent } from "../core/types.js";

describe("MQTT Service Integration", () => {
  let db: ReturnType<typeof createTestDatabase>;
  let eventBus: EventEmitter;
  let registry: DeviceRegistry;
  let mqtt: TestMqtt;

  beforeEach(async () => {
    db = createTestDatabase();
    eventBus = new EventEmitter();
    registry = new DeviceRegistry(db, eventBus);
    eventBus.on(DEVICE_STATE_CHANGE, (event: NormalizedEvent) => registry.upsert(event));
    mqtt = await connectTestMqtt(eventBus, registry);
  });

  afterEach(async () => {
    await mqtt.disconnect();
    registry.dispose();
    db.close();
  });

  it.each([
    "valve/irrigation/command", "heartbeat", "pump/well/set", "light/bedroom/CMD",
    "sensor/tank/availability", "aeolus/acks/valve", "aeolus/events/tank/level",
  ])("inspects %s without discovering a device by default", (topic) => {
    const raw = vi.fn();
    const state = vi.fn();
    eventBus.on(MQTT_RAW_MESSAGE, raw);
    eventBus.on(DEVICE_STATE_CHANGE, state);

    mqtt.simulateMessage(topic, '{"open":true}');

    expect(raw).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ topic, payload: '{"open":true}' }));
    expect(state).not.toHaveBeenCalled();
    expect(registry.getAll()).toHaveLength(0);
  });

  it("discovers command and heartbeat topics if suffix exclusions are disabled", async () => {
    await mqtt.disconnect();
    mqtt = await connectTestMqtt(eventBus, registry, []);
    mqtt.simulateMessage("valve/irrigation/command", '{"open":true}');
    mqtt.simulateMessage("heartbeat", "online");

    expect(registry.getById("valve-irrigation-command")).toMatchObject({ type: "valve", state: { open: true } });
    expect(registry.getById("heartbeat")).toMatchObject({ type: "heartbeat", state: { value: "online" } });
  });

  it.each([
    ["thermostat/living", "thermostat-living", "thermostat", { temperature: 72 }, []],
    ["irrigation/zone1", "irrigation-zone1", "irrigation", { active: true }, []],
    ["light/kitchen", "light-kitchen", "light", { brightness: 80 }, ["on/off", "brightness"]],
    ["pump/well/status", "pump-well-status", "pump", { running: true }, ["on/off"]],
  ])("discovers %s and persists its state and capabilities", (topic, deviceId, deviceType, state, capabilities) => {
    const event = vi.fn();
    eventBus.on(DEVICE_STATE_CHANGE, event);
    mqtt.simulateMessage(topic, JSON.stringify(state));

    expect(event).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ topic, deviceId, deviceType, state }));
    registry.flushPendingWrites();
    const restored = new DeviceRegistry(db, new EventEmitter());
    restored.loadFromDb();
    expect(restored.getById(deviceId)).toMatchObject({ topic, type: deviceType, state, capabilities });
  });

  it("merges subsequent state for one topic without overwriting a colliding device ID", () => {
    const ids: string[] = [];
    eventBus.on(DEVICE_STATE_CHANGE, (event: NormalizedEvent) => ids.push(event.deviceId));
    mqtt.simulateMessage("thermostat/living", '{"temperature":72}');
    mqtt.simulateMessage("thermostat-living", '{"temperature":68}');
    mqtt.simulateMessage("thermostat/living", '{"humidity":45}');

    const living = registry.getByMqttTopic("thermostat/living");
    const other = registry.getByMqttTopic("thermostat-living");
    expect(living?.state).toEqual({ temperature: 72, humidity: 45 });
    expect(other?.state).toEqual({ temperature: 68 });
    expect(other?.id).not.toBe(living?.id);
    expect(ids).toEqual([living?.id, other?.id, living?.id]);
  });
});
