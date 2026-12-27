import { EventEmitter } from "node:events";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createTestDatabase } from "../__test-helpers__/database-factory.js";
import { DeviceRegistry } from "./device-registry.js";
import { reportingSnapshot } from "./device-reporting.js";
import { DEVICE_STATE_CHANGE, WS_DEVICE_REPORTING_CHANGED, WS_STATE_CHANGE } from "./event-bus.js";
import { OPTIMISTIC_ECHO, RETAINED_REPLAY } from "./types.js";

function setup() {
  vi.useFakeTimers();
  vi.setSystemTime(10_000);
  const db = createTestDatabase();
  const bus = new EventEmitter();
  let registry = new DeviceRegistry(db, bus);
  const restart = () => {
    registry.dispose();
    registry = new DeviceRegistry(db, bus);
    registry.loadFromDb();
    return registry;
  };
  onTestFinished(() => {
    registry.dispose();
    db.close();
    vi.useRealTimers();
  });
  const snapshot = () => reportingSnapshot(registry.getById("tank")!, Date.now());
  return { db, registry, bus, restart, snapshot };
}

const tank = { deviceId: "tank", deviceType: "sensor", topic: "sensors/tank", state: { level: 75 } };

describe("device reporting timeout", () => {
  it("ages from the last live report through silence, restart, replay and recovery", () => {
    const { registry, bus, restart, snapshot } = setup();
    const replay = { ...tank, [RETAINED_REPLAY]: true as const };
    registry.upsert({ ...replay, timestamp: Date.now() });
    expect(snapshot()).not.toHaveProperty("reportingStatus");
    expect(snapshot()).not.toHaveProperty("reportTimeoutSeconds");
    registry.setReportingTimeout("tank", 60);
    expect(snapshot()).toMatchObject({ reportingStatus: "no-report" });
    vi.advanceTimersByTime(90_000);
    expect(snapshot()).toMatchObject({ reportingStatus: "no-report" });
    registry.upsert({ ...tank, timestamp: Date.now() });
    vi.advanceTimersByTime(59_999);
    expect(snapshot()).toMatchObject({ reportingStatus: "reporting", lastReportAt: 100_000 });
    const next = restart();
    const emitted = vi.spyOn(bus, "emit");
    vi.advanceTimersByTime(1);
    expect(snapshot()).toMatchObject({
      reportingStatus: "overdue", lastReportAt: 100_000, reportTimeoutSeconds: 60, state: { level: 75 },
    });
    expect(emitted).not.toHaveBeenCalled();
    expect(next.getById("tank")).not.toHaveProperty("reportingStatus");
    next.upsert({ ...replay, timestamp: Date.now() });
    next.upsert({ ...tank, state: { fan: true }, timestamp: Date.now(), [OPTIMISTIC_ECHO]: true });
    expect(snapshot()).toMatchObject({ reportingStatus: "overdue", lastReportAt: 100_000, state: { level: 75 } });
    next.upsert({ ...tank, timestamp: Date.now() });
    expect(snapshot()).toMatchObject({ reportingStatus: "reporting", lastReportAt: 160_000 });
    emitted.mockRestore();
  });

  it("persists the setting with pending telemetry without fabricating a new reading", () => {
    const { registry, bus, restart, snapshot } = setup();
    const reading = registry.upsert({ ...tank, timestamp: Date.now() });
    const change = vi.fn();
    const state = vi.fn();
    bus.on(WS_DEVICE_REPORTING_CHANGED, change);
    bus.on(WS_STATE_CHANGE, state);
    bus.on(DEVICE_STATE_CHANGE, state);
    vi.advanceTimersByTime(50);
    expect(registry.setReportingTimeout("tank", 5)).toEqual({ ...reading, reportTimeoutSeconds: 5 });
    registry.setReportingTimeout("tank", 5);
    expect(change).toHaveBeenCalledExactlyOnceWith({ deviceId: "tank", reportTimeoutSeconds: 5 });
    const next = restart();
    vi.advanceTimersByTime(5000);
    expect(snapshot()).toMatchObject({ reportingStatus: "overdue", lastReportAt: reading.lastReportAt });
    next.setReportingTimeout("tank", null);
    expect(change).toHaveBeenLastCalledWith({ deviceId: "tank", reportTimeoutSeconds: null });
    expect(restart().getById("tank")).toEqual(reading);
    expect(state).not.toHaveBeenCalled();
  });

  it("does not broadcast or retry a failed save, and loads invalid settings as off", () => {
    const { registry, bus, db, restart, snapshot } = setup();
    const change = vi.fn();
    bus.on(WS_DEVICE_REPORTING_CHANGED, change);
    expect(registry.setReportingTimeout("missing", 1)).toBeUndefined();
    registry.upsert({ ...tank, timestamp: Date.now() });
    expect(() => registry.setReportingTimeout("tank", 0)).toThrow(RangeError);
    db.pragma("query_only = ON");
    expect(() => registry.setReportingTimeout("tank", 1)).toThrow();
    db.pragma("query_only = OFF");
    expect(snapshot()).not.toHaveProperty("reportTimeoutSeconds");
    expect(change).not.toHaveBeenCalled();
    vi.advanceTimersByTime(200);
    expect(restart().getById("tank")).not.toHaveProperty("reportTimeoutSeconds");
    db.prepare("UPDATE devices SET report_timeout_seconds = -1 WHERE id = ?").run("tank");
    restart();
    expect(snapshot()).not.toHaveProperty("reportingStatus");
    expect(snapshot().state).toEqual(tank.state);
  });
});
