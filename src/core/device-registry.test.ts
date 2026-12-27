// src/core/device-registry.test.ts — Unit tests for DeviceRegistry uncovered paths

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { EventEmitter } from "node:events";
import { DeviceRegistry, deserializeDevice } from "./device-registry.js";
import { initSchema } from "../db/database.js";
import logger from "../logger.js";
import { OPTIMISTIC_ECHO, type Device } from "./types.js";

vi.mock("../logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe("DeviceRegistry — unit tests", () => {
  let db: DatabaseType;
  let eventBus: EventEmitter;
  let registry: DeviceRegistry;

  beforeEach(() => {
    db = new Database(":memory:");
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    initSchema(db);
    eventBus = new EventEmitter();
    registry = new DeviceRegistry(db, eventBus);
    registry.loadFromDb();
  });

  afterEach(() => {
    registry.dispose();
    db.close();
  });

  it("keeps Remote ownership but withholds cached readings until a new poll after restart", () => {
    const remote = {
      deviceId: "aeolus-remote-site", deviceType: "sensor" as const, name: "North",
      connectorInstanceId: "site", integration: "aeolus-remote", topic: "connector/aeolus-remote/site", timestamp: Date.now(),
    };
    const data = { level: 90 };
    registry.upsert({ ...remote, state: {
      data, stale: false, lastKnown: { data }, fetchedAt: remote.timestamp, displayFields: [{ value: "90" }],
    } });
    registry.upsert({ deviceId: "local", deviceType: "sensor", topic: "local", timestamp: remote.timestamp, state: data });
    registry.dispose();
    registry = new DeviceRegistry(db, eventBus);
    registry.loadFromDb();
    expect(registry.getById("local")?.state).toEqual(data);
    expect(registry.getById(remote.deviceId)).toMatchObject({
      name: "North", connectorInstanceId: "site", lastSeen: remote.timestamp,
      state: { data: null, lastKnown: null, fetchedAt: null, stale: true, staleReason: "never-fetched" },
    });
    expect(registry.getById(remote.deviceId)?.state.displayFields).toEqual([]);
    registry.upsert({ ...remote, state: { stale: true, staleReason: "remote-unavailable" } });
    expect(registry.getById(remote.deviceId)?.state.data).toBeNull();
    registry.upsert({ ...remote, state: { data: { level: 12 }, stale: false, staleReason: null } });
    expect(registry.getById(remote.deviceId)?.state).toMatchObject({ data: { level: 12 }, stale: false });
  });

  it.each(["aeolus-remote", "hue", "kasa"])("updates the %s label in the live feed and on disk without re-registering", integration => {
    const event = {
      deviceId: "same-id", deviceType: "sensor" as const, name: "North", integration,
      connectorInstanceId: "site", topic: "connector/site", state: { value: 1 }, timestamp: 100,
    };
    registry.upsert(event);
    const registration = registry.getRegistration(event.deviceId);
    const listener = vi.fn();
    eventBus.on("ws:state-change", listener);
    registry.upsert({ ...event, name: "South", state: { value: 2 }, timestamp: 200 });
    expect(registry.getById(event.deviceId)).toMatchObject({
      name: "South", state: { value: 2 }, connectorInstanceId: "site",
    });
    expect(registry.getRegistration(event.deviceId)).toBe(registration);
    expect(listener).toHaveBeenCalledWith({
      deviceId: "same-id", name: "South", state: { value: 2 }, timestamp: 200,
      stateProvenance: { value: { origin: "connector", sourceAt: 200, receivedAt: expect.any(Number) } },
      ...(integration !== "aeolus-remote" && { lastReportAt: expect.any(Number) }),
    });
    registry.dispose();
    registry = new DeviceRegistry(db, eventBus);
    registry.loadFromDb();
    expect(registry.getById(event.deviceId)).toMatchObject({ name: "South", connectorInstanceId: "site" });
  });

  it("keeps saved MQTT names and ignores optimistic echoes for connector renames", () => {
    const event = { deviceId: "light", deviceType: "light" as const, topic: "house/light", state: {}, timestamp: 1 };
    registry.upsert({ ...event, name: "Living room" });
    registry.upsert({ ...event, name: "Derived name" });
    expect(registry.getById("light")?.name).toBe("Living room");

    const bridge = { ...event, deviceId: "hue-light", integration: "hue" };
    registry.upsert({ ...bridge, name: "Kitchen" });
    registry.upsert({ ...bridge, name: "Old label", [OPTIMISTIC_ECHO]: true });
    expect(registry.getById("hue-light")?.name).toBe("Kitchen");
  });

  it("keeps each watch’s latest observation through optimistic echoes", () => {
    const event = { deviceId: "a", deviceType: "light" as const, integration: "hue",
      topic: "connector/hue/a", state: {}, timestamp: 1 };
    registry.upsert(event);
    const first = registry.watchRegistrations();
    registry.upsert({ ...event, timestamp: 2 });
    const second = registry.watchRegistrations();
    const echo = { ...event, timestamp: 3, timestampInferred: true as const, [OPTIMISTIC_ECHO]: true as const };
    registry.upsert(echo);
    expect(first.observedAt("a")).toBe(2);
    expect(second.observedAt("a")).toBeUndefined();
    expect(registry.getById("a")?.lastSeen).toBe(3);

    registry.upsert({ ...event, timestamp: 4 });
    registry.upsert({ ...echo, timestamp: 5 });
    expect(first.observedAt("a")).toBe(4);
    expect(second.observedAt("a")).toBe(4);
    first.stop();
    second.stop();
  });

  it("isolates overlapping watches and distinguishes telemetry from registration changes", () => {
    const event = { deviceId: "a", deviceType: "light" as const, integration: "hue",
      topic: "connector/hue/a", state: {}, timestamp: Date.now(), connectorInstanceId: "first" };
    registry.upsert(event);
    const first = registry.watchRegistrations();
    expect(first.observedAt("a")).toBeUndefined();
    registry.upsert({ ...event, state: { brightness: 42 } });
    expect(first.observedAt("a")).toBe(event.timestamp);
    registry.upsert({ ...event, timestampInferred: true });
    expect(first.observedAt("a")).toBeUndefined();
    expect(first.changed("a")).toBe(false);
    registry.upsert({ ...event, connectorInstanceId: "second" });
    const second = registry.watchRegistrations();
    expect(second.observedAt("a")).toBeUndefined();
    expect(first.changed("a")).toBe(true);
    expect(second.changed("a")).toBe(false);
    first.stop();
    first.stop();
    registry.upsert({ ...event, deviceId: "b" });
    registry.upsert({ ...event, deviceId: "b", state: { brightness: 22 } });
    expect(first.observedAt("b")).toBeUndefined();
    expect(second.observedAt("b")).toBe(event.timestamp);
    registry.remove("a");
    expect(first.changed("b")).toBe(false);
    expect(second.changed("b")).toBe(true);
    expect(second.changed("a")).toBe(true);
    second.stop();
  });

  describe("remove", () => {
    it("removes an existing device and returns true", () => {
      registry.upsert({
        deviceId: "test-device",
        deviceType: "sensor",
        state: { temperature: 22 },
        topic: "home/test-device",
        timestamp: Date.now(),
      });
      expect(registry.size).toBe(1);
      const result = registry.remove("test-device");
      expect(result).toBe(true);
      expect(registry.size).toBe(0);
      expect(registry.getById("test-device")).toBeUndefined();
    });

    it("returns false for non-existent device", () => {
      const result = registry.remove("nonexistent");
      expect(result).toBe(false);
    });
  });

  describe("connector instance ownership", () => {
    it("stores connectorInstanceId from a discovery event", () => {
      registry.upsert({
        deviceId: "hue-1",
        deviceType: "light",
        state: { on: true },
        topic: "connector/hue/hue-1",
        timestamp: Date.now(),
        integration: "hue",
        connectorInstanceId: "bridge-a",
      });
      expect(registry.getById("hue-1")?.connectorInstanceId).toBe("bridge-a");
    });

    it("persists ownership across a reload", () => {
      registry.upsert({
        deviceId: "hue-1",
        deviceType: "light",
        state: { on: true },
        topic: "connector/hue/hue-1",
        timestamp: Date.now(),
        integration: "hue",
        connectorInstanceId: "bridge-a",
      });

      registry.flushPendingWrites();
      const reloaded = new DeviceRegistry(db, eventBus);
      reloaded.loadFromDb();
      expect(reloaded.getById("hue-1")?.connectorInstanceId).toBe("bridge-a");
    });

    it("preserves existing ownership when a later event omits it", () => {
      registry.upsert({
        deviceId: "hue-1",
        deviceType: "light",
        state: { on: true },
        topic: "connector/hue/hue-1",
        timestamp: Date.now(),
        integration: "hue",
        connectorInstanceId: "bridge-a",
      });
      // A subsequent state update that carries no ownership must not clear it.
      registry.upsert({
        deviceId: "hue-1",
        deviceType: "light",
        state: { on: false },
        topic: "connector/hue/hue-1",
        timestamp: Date.now(),
        integration: "hue",
      });
      expect(registry.getById("hue-1")?.connectorInstanceId).toBe("bridge-a");
    });

    it("leaves ownership undefined for MQTT devices", () => {
      registry.upsert({
        deviceId: "sensor-1",
        deviceType: "sensor",
        state: { temperature: 20 },
        topic: "home/sensor-1",
        timestamp: Date.now(),
      });
      expect(registry.getById("sensor-1")?.connectorInstanceId).toBeUndefined();
    });

    it("removes device from database", () => {
      registry.upsert({
        deviceId: "db-device",
        deviceType: "light",
        state: { on: true },
        topic: "home/db-device",
        timestamp: Date.now(),
      });
      registry.remove("db-device");
      const row = db.prepare("SELECT * FROM devices WHERE id = ?").get("db-device");
      expect(row).toBeUndefined();
    });
  });

  describe("registerDevice", () => {
    it("registers a device directly", () => {
      const device: Device = {
        id: "direct-device",
        name: "Direct Device",
        type: "light",
        capabilities: ["on/off", "brightness"],
        state: { on: true },
        integration: "hue",
        lastSeen: Date.now(),
      };
      registry.registerDevice(device);
      expect(registry.getById("direct-device")).toEqual(device);
      expect(registry.size).toBe(1);
    });

    it("persists registered device synchronously before returning", () => {
      const device: Device = {
        id: "persist-device",
        name: "Persist Device",
        type: "sensor",
        capabilities: ["temperature"],
        state: { temperature: 20 },
        integration: "mqtt",
        lastSeen: Date.now(),
      };

      registry.registerDevice(device);

      // Registration is configuration, not disposable telemetry. A successful
      // return must mean the device is already durable even if the process
      // exits before the write-behind timer could fire.
      const row = db.prepare("SELECT * FROM devices WHERE id = ?").get("persist-device");
      expect(row).toBeDefined();
    });
  });

  describe("upsert — name derivation", () => {
    it("derives name from device ID when name is not provided", () => {
      registry.upsert({
        deviceId: "sensor-living-room",
        deviceType: "sensor",
        state: { temperature: 22 },
        topic: "home/sensor-living-room",
        timestamp: Date.now(),
      });
      const device = registry.getById("sensor-living-room");
      expect(device!.name).toBe("Living Room");
    });

    it("uses raw deviceId when no segments after first", () => {
      registry.upsert({
        deviceId: "standalone",
        deviceType: "sensor",
        state: { value: 1 },
        topic: "home/standalone",
        timestamp: Date.now(),
      });
      const device = registry.getById("standalone");
      expect(device!.name).toBe("standalone");
    });

    it("uses provided name when available", () => {
      registry.upsert({
        deviceId: "sensor-1",
        deviceType: "sensor",
        state: { temperature: 22 },
        topic: "home/sensor-1",
        timestamp: Date.now(),
        name: "Custom Name",
      });
      const device = registry.getById("sensor-1");
      expect(device!.name).toBe("Custom Name");
    });
  });

  describe("upsert — capability inference", () => {
    const testCases: Array<{ type: string; expected: string[] }> = [
      { type: "light", expected: ["on/off", "brightness"] },
      { type: "switch", expected: ["on/off"] },
      { type: "sensor", expected: ["temperature"] },
      { type: "climate", expected: ["temperature", "humidity"] },
      { type: "plug", expected: ["on/off", "energy-monitoring"] },
      { type: "valve", expected: ["on/off"] },
      { type: "pump", expected: ["on/off"] },
      { type: "fan", expected: ["on/off", "speed"] },
      { type: "lock", expected: ["lock/unlock"] },
      { type: "motion", expected: ["motion-detection"] },
      { type: "unknown-type", expected: [] },
    ];

    for (const { type, expected } of testCases) {
      it(`infers capabilities for type "${type}"`, () => {
        registry.upsert({
          deviceId: `${type}-1`,
          deviceType: type,
          state: { value: 1 },
          topic: `home/${type}-1`,
          timestamp: Date.now(),
        });
        const device = registry.getById(`${type}-1`);
        expect(device!.capabilities).toEqual(expected);
      });
    }
  });

  describe("upsert — state merging on update", () => {
    it("merges state on update (preserves existing keys)", () => {
      registry.upsert({
        deviceId: "sensor-1",
        deviceType: "sensor",
        state: { temperature: 22, humidity: 50 },
        topic: "home/sensor-1",
        timestamp: Date.now(),
      });
      registry.upsert({
        deviceId: "sensor-1",
        deviceType: "sensor",
        state: { temperature: 25 },
        topic: "home/sensor-1",
        timestamp: Date.now(),
      });
      const device = registry.getById("sensor-1");
      expect(device!.state.temperature).toBe(25);
      expect(device!.state.humidity).toBe(50);
    });

    it("emits WS_STATE_CHANGE event on upsert", () => {
      const handler = vi.fn();
      eventBus.on("ws:state-change", handler);
      registry.upsert({
        deviceId: "sensor-1",
        deviceType: "sensor",
        state: { temperature: 22 },
        topic: "home/sensor-1",
        timestamp: Date.now(),
      });
      expect(handler).toHaveBeenCalledWith(expect.objectContaining({
        deviceId: "sensor-1",
        state: { temperature: 22 },
      }));
    });
  });

  describe("MQTT source topics", () => {
    it("persists the exact MQTT state topic and restores it after restart", () => {
      registry.upsert({
        deviceId: "pump-well-state",
        deviceType: "pump",
        state: { running: true },
        topic: "pump/well/state",
        timestamp: Date.now(),
      });

      registry.flushPendingWrites();
      const stored = db.prepare(
        "SELECT topic FROM devices WHERE id = ?",
      ).get("pump-well-state") as { topic: string };
      expect(stored.topic).toBe("pump/well/state");

      registry.flushPendingWrites();
      const afterRestart = new DeviceRegistry(db, eventBus);
      afterRestart.loadFromDb();
      expect(afterRestart.getByMqttTopic("pump/well/state")).toMatchObject({
        id: "pump-well-state",
        topic: "pump/well/state",
      });
    });

    it("keeps both topics when their legacy topic slugs collide", () => {
      const first = registry.upsert({
        deviceId: "a-b-c",
        deviceType: "sensor",
        state: { value: 1 },
        topic: "a/b-c",
        timestamp: Date.now(),
      });
      const second = registry.upsert({
        deviceId: "a-b-c",
        deviceType: "sensor",
        state: { value: 2 },
        topic: "a-b/c",
        timestamp: Date.now(),
      });

      expect(first.id).toBe("a-b-c");
      expect(second.id).toMatch(/^mqtt-a-b-c-[a-f0-9]{12}$/);
      expect(second.id).not.toBe(first.id);
      expect(registry.getByMqttTopic("a/b-c")?.state).toEqual({ value: 1 });
      expect(registry.getByMqttTopic("a-b/c")?.state).toEqual({ value: 2 });

      registry.upsert({
        deviceId: "a-b-c",
        deviceType: "sensor",
        state: { battery: 80 },
        topic: "a-b/c",
        timestamp: Date.now(),
      });
      expect(registry.getById(second.id)?.state).toEqual({ value: 2, battery: 80 });
      expect(registry.size).toBe(2);
    });

    it("preserves an explicit MQTT command topic", () => {
      registry.registerDevice({
        id: "pump-well",
        name: "Well Pump",
        type: "pump",
        capabilities: ["on/off"],
        state: {},
        integration: "mqtt",
        lastSeen: Date.now(),
        topic: "pump/well/state",
        commandTopic: "pump/well/command",
      });

      registry.flushPendingWrites();
      const afterRestart = new DeviceRegistry(db, eventBus);
      afterRestart.loadFromDb();
      expect(afterRestart.getByMqttTopic("pump/well/state")?.commandTopic)
        .toBe("pump/well/command");
    });
  });

  describe("MQTT command profile serialization (phase-1 Req 2.9)", () => {
    it("persists command-profile changes synchronously before returning", () => {
      registry.registerDevice({
        id: "profile-sync",
        name: "Profile Sync",
        type: "switch",
        capabilities: ["on/off"],
        state: {},
        integration: "mqtt",
        lastSeen: Date.now(),
        topic: "profile-sync/state",
        commandTopic: "profile-sync/set",
      });

      const profile = {
        qos: 1 as const,
        acknowledgement: {
          supported: true,
          responseTopic: "profile-sync/ack",
        },
      };

      registry.setMqttCommandProfile("profile-sync", profile);

      // Command profiles are operator configuration. They must already be in
      // SQLite when the setter returns, without relying on a later batch flush.
      const stored = db
        .prepare("SELECT mqtt_command_profile FROM devices WHERE id = ?")
        .get("profile-sync") as { mqtt_command_profile: string | null };
      expect(JSON.parse(stored.mqtt_command_profile!)).toEqual(profile);
    });

    it("round-trips an ack-capable profile across a reload", () => {
      registry.registerDevice({
        id: "esp32-relay",
        name: "ESP32 Relay",
        type: "switch",
        capabilities: ["on/off"],
        state: {},
        integration: "mqtt",
        lastSeen: Date.now(),
        topic: "esp32/relay/state",
        commandTopic: "esp32/relay/set",
        mqttCommandProfile: {
          qos: 1,
          acknowledgement: {
            supported: true,
            responseTopic: "aeolus/acks/esp32-relay",
            ackIndicatorField: "status",
            ackIndicatorValues: ["ok", "executed"],
          },
        },
      });

      registry.flushPendingWrites();
      const afterRestart = new DeviceRegistry(db, eventBus);
      afterRestart.loadFromDb();
      const restored = afterRestart.getById("esp32-relay");
      expect(restored?.mqttCommandProfile).toEqual({
        qos: 1,
        acknowledgement: {
          supported: true,
          responseTopic: "aeolus/acks/esp32-relay",
          ackIndicatorField: "status",
          ackIndicatorValues: ["ok", "executed"],
        },
      });
    });

    it("persists the profile column as NULL and loads an undefined profile when absent", () => {
      registry.registerDevice({
        id: "plain-mqtt",
        name: "Plain",
        type: "sensor",
        capabilities: ["temperature"],
        state: {},
        integration: "mqtt",
        lastSeen: Date.now(),
        topic: "home/plain",
      });

      registry.flushPendingWrites();
      const stored = db
        .prepare("SELECT mqtt_command_profile FROM devices WHERE id = ?")
        .get("plain-mqtt") as { mqtt_command_profile: string | null };
      expect(stored.mqtt_command_profile).toBeNull();

      registry.flushPendingWrites();
      const afterRestart = new DeviceRegistry(db, eventBus);
      afterRestart.loadFromDb();
      expect(afterRestart.getById("plain-mqtt")?.mqttCommandProfile).toBeUndefined();
    });
  });

  describe("configuration writes with pending telemetry", () => {
    const pump: Device = {
      id: "pump", name: "Pump", type: "pump", capabilities: ["on/off"], state: {},
      integration: "mqtt", lastSeen: 1, topic: "pump/state", commandTopic: "pump/set",
      mqttCommandProfile: { qos: 0 },
    };

    function queueReading() {
      registry.registerDevice(pump);
      return registry.upsert({
        deviceId: pump.id, topic: "pump/state", deviceType: "pump", state: { on: true }, timestamp: 2,
      });
    }

    function reload() {
      registry.dispose();
      registry = new DeviceRegistry(db, eventBus);
      registry.loadFromDb();
    }

    it("keeps the old profile and retries only the reading after a failed profile write", () => {
      const reading = queueReading();
      db.pragma("query_only = ON");
      expect(() => registry.setMqttCommandProfile(pump.id, { qos: 1 })).toThrow();
      expect(registry.getById(pump.id)).toEqual(reading);
      db.pragma("query_only = OFF");
      reload();
      expect(registry.getByMqttTopic("pump/state")).toEqual(reading);
    });

    it("keeps the original topic and reading if re-registration fails", () => {
      const reading = queueReading();
      db.pragma("query_only = ON");
      expect(() => registry.registerDevice({ ...pump, topic: "other/state" })).toThrow();
      expect(registry.getByMqttTopic("other/state")).toBeUndefined();
      expect(registry.getByMqttTopic("pump/state")).toEqual(reading);
      db.pragma("query_only = OFF");
      reload();
      expect(registry.getById(pump.id)).toEqual(reading);
    });

    it("preserves the topic and pending reading on failed removal, then drops both on success", () => {
      const reading = queueReading();
      db.pragma("query_only = ON");
      expect(() => registry.remove(pump.id)).toThrow();
      expect(registry.getByMqttTopic("pump/state")).toEqual(reading);
      db.pragma("query_only = OFF");
      reload();
      expect(registry.getById(pump.id)).toEqual(reading);
      queueReading();
      expect(registry.remove(pump.id)).toBe(true);
      expect(registry.getByMqttTopic("pump/state")).toBeUndefined();
      reload();
      expect(registry.getById(pump.id)).toBeUndefined();
    });

    it("commits the current reading with the profile without flushing other devices or replaying an old profile", () => {
      const reading = queueReading();
      registry.upsert({
        deviceId: "other", topic: "other/state", deviceType: "pump", state: {}, timestamp: 3,
      });
      registry.setMqttCommandProfile(pump.id, { qos: 1 });
      const snapshot = new DeviceRegistry(db, eventBus);
      snapshot.loadFromDb();
      const updated = { ...reading, mqttCommandProfile: { qos: 1 } };
      expect(snapshot.getById(pump.id)).toEqual(updated);
      expect(snapshot.getById("other")).toBeUndefined();
      snapshot.dispose();
      reload();
      expect(registry.getById(pump.id)).toEqual(updated);
      expect(registry.getById("other")).toBeDefined();
    });

    it("keeps failed telemetry batches retryable without replaying an older profile", () => {
      queueReading();
      registry.upsert({
        deviceId: "other", topic: "other/state", deviceType: "pump", state: {}, timestamp: 3,
      });
      db.exec(`
        CREATE TEMP TRIGGER block_other BEFORE INSERT ON devices WHEN NEW.id = 'other'
        BEGIN SELECT RAISE(ABORT, 'simulated telemetry failure'); END;
      `);
      registry.flushPendingWrites();
      expect(db.prepare("SELECT last_seen FROM devices WHERE id = 'pump'").pluck().get()).toBe(1);
      registry.setMqttCommandProfile(pump.id, undefined);
      expect(db.prepare("SELECT mqtt_command_profile FROM devices WHERE id = 'pump'").pluck().get()).toBeNull();
      db.exec("DROP TRIGGER block_other");
      reload();
      expect(registry.getById("other")).toBeDefined();
      expect(registry.getById(pump.id)?.lastSeen).toBe(2);
      expect(registry.getById(pump.id)?.mqttCommandProfile).toBeUndefined();
    });

    it("rolls back the row if SQLite reports a failure after applying the delete", () => {
      registry.registerDevice(pump);
      db.exec(`
        CREATE TEMP TRIGGER fail_delete AFTER DELETE ON devices
        BEGIN SELECT RAISE(FAIL, 'simulated delete failure'); END;
      `);
      expect(() => registry.remove(pump.id)).toThrow("simulated delete failure");
      reload();
      expect(registry.getByMqttTopic("pump/state")).toEqual(pump);
    });

    it("does not publish ignored updates or deletes when the stored row still exists", () => {
      registry.registerDevice(pump);
      db.exec(`
        CREATE TEMP TRIGGER skip_profile BEFORE UPDATE ON devices BEGIN SELECT RAISE(IGNORE); END;
        CREATE TEMP TRIGGER skip_delete BEFORE DELETE ON devices BEGIN SELECT RAISE(IGNORE); END;
      `);
      expect(() => registry.setMqttCommandProfile(pump.id, undefined)).toThrow();
      expect(() => registry.remove(pump.id)).toThrow();
      expect(registry.getByMqttTopic("pump/state")).toEqual(pump);
    });
  });

  describe("write behind persistence", () => {
    it("persists only the newest dirty snapshot when telemetry changes before a flush", () => {
      registry.upsert({ deviceId: "sensor-fast", deviceType: "sensor", state: { value: 1 }, topic: "bench/sensor-fast/state", timestamp: 1 });
      registry.upsert({ deviceId: "sensor-fast", deviceType: "sensor", state: { value: 2 }, topic: "bench/sensor-fast/state", timestamp: 2 });
      registry.upsert({ deviceId: "sensor-fast", deviceType: "sensor", state: { value: 3 }, topic: "bench/sensor-fast/state", timestamp: 3 });

      expect(db.prepare("SELECT id FROM devices WHERE id = ?").get("sensor-fast")).toBeUndefined();
      registry.flushPendingWrites();

      const row = db.prepare("SELECT state, last_seen FROM devices WHERE id = ?").get("sensor-fast") as { state: string; last_seen: number };
      expect(JSON.parse(row.state)).toEqual({ value: 3 });
      expect(row.last_seen).toBe(3);
    });

    describe("scheduled telemetry writes", () => {
      const update = (value: number) => registry.upsert({
        deviceId: "tank", deviceType: "sensor", state: { value }, topic: "tank/state", timestamp: value,
      });
      const persisted = () => db.prepare("SELECT last_seen FROM devices WHERE id = 'tank'").pluck().get();

      beforeEach(() => {
        vi.useFakeTimers();
        vi.clearAllMocks();
      });

      afterEach(() => {
        registry.dispose();
        vi.useRealTimers();
      });

      it("retries a rolled-back batch once with the latest reading, then accepts new writes", () => {
        db.exec(`
          CREATE TEMP TRIGGER reject_reading BEFORE INSERT ON devices WHEN NEW.id = 'tank'
          BEGIN SELECT RAISE(ABORT, 'storage busy'); END;
        `);
        registry.upsert({
          deviceId: "other", deviceType: "sensor", state: { value: 7 }, topic: "other/state", timestamp: 7,
        });
        const other = () => db.prepare("SELECT last_seen FROM devices WHERE id = 'other'").pluck().get();
        update(1);
        vi.advanceTimersByTime(99);
        expect(persisted()).toBeUndefined();
        expect(logger.error).not.toHaveBeenCalled();
        vi.advanceTimersByTime(1);
        expect(logger.error).toHaveBeenCalledWith(
          expect.objectContaining({ count: 2, error: "storage busy" }), "Failed to persist device batch",
        );
        expect(persisted()).toBeUndefined();
        expect(other()).toBeUndefined();
        db.exec("DROP TRIGGER reject_reading");
        vi.advanceTimersByTime(50);
        update(2);
        vi.advanceTimersByTime(49);
        expect(persisted()).toBeUndefined();
        vi.advanceTimersByTime(1);
        expect(persisted()).toBe(2);
        expect(other()).toBe(7);
        expect(vi.getTimerCount()).toBe(0);
        update(3);
        vi.advanceTimersByTime(100);
        expect(persisted()).toBe(3);
      });

      it("drops a late batch when SQLite is already closed without logging or scheduling retries", () => {
        update(1);
        expect(vi.getTimerCount()).toBe(1);
        db.close();
        vi.advanceTimersByTime(100);
        expect(vi.getTimerCount()).toBe(0);
        expect(logger.error).not.toHaveBeenCalled();
      });

      it("flushes pending telemetry during disposal and cancels its timer", () => {
        update(1);
        expect(persisted()).toBeUndefined();
        registry.dispose();
        expect(persisted()).toBe(1);
        expect(vi.getTimerCount()).toBe(0);
      });

      it("does not retry a failed final flush or accept new configuration after disposal", () => {
        update(1);
        db.pragma("query_only = ON");
        registry.dispose();
        expect(logger.error).toHaveBeenCalledTimes(1);
        expect(vi.getTimerCount()).toBe(0);
        db.pragma("query_only = OFF");
        expect(() => registry.setMqttCommandProfile("tank", { qos: 1 })).toThrow("disposed");
        vi.advanceTimersByTime(100);
        expect(persisted()).toBeUndefined();
      });
    });
  });

  describe("loadFromDb", () => {
    it("loads persisted devices on startup", () => {
      // Insert a device directly into the database
      db.prepare(
        "INSERT INTO devices (id, name, type, capabilities, state, integration, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)"
      ).run("preloaded", "Preloaded", "sensor", '["temperature"]', '{"temp":20}', "mqtt", Date.now());

      const newRegistry = new DeviceRegistry(db, eventBus);
      newRegistry.loadFromDb();
      expect(newRegistry.size).toBe(1);
      expect(newRegistry.getById("preloaded")).toBeDefined();
      expect(newRegistry.getById("preloaded")!.name).toBe("Preloaded");
    });

    it("skips malformed rows", () => {
      // Insert a malformed row
      db.prepare(
        "INSERT INTO devices (id, name, type, capabilities, state, integration, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)"
      ).run("bad", "Bad", "sensor", "not-json[[[", '{}', "mqtt", Date.now());

      const newRegistry = new DeviceRegistry(db, eventBus);
      newRegistry.loadFromDb();
      expect(newRegistry.size).toBe(0);
    });
  });

  describe("deserializeDevice", () => {
    it("returns null for null input", () => {
      expect(deserializeDevice(null as any)).toBeNull();
    });

    it("returns null when id is not a string", () => {
      expect(deserializeDevice({ id: 123, name: "test" } as any)).toBeNull();
    });

    it("returns null when name is not a string", () => {
      expect(deserializeDevice({ id: "test", name: 123 } as any)).toBeNull();
    });

    it("defaults integration to mqtt when missing", () => {
      const result = deserializeDevice({
        id: "test",
        name: "Test",
        type: "sensor",
        capabilities: "[]",
        state: "{}",
        integration: "",
        last_seen: Date.now(),
      });
      expect(result!.integration).toBe("mqtt");
    });
  });
});
