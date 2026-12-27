import { EventEmitter } from "node:events";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createTestDatabase } from "../__test-helpers__/database-factory.js";
import { DeviceRegistry } from "./device-registry.js";
import { WS_STATE_CHANGE } from "./event-bus.js";
import { DERIVED_FIELDS, OPTIMISTIC_ECHO, OPTIMISTIC_FIELDS, RETAINED_REPLAY } from "./types.js";
import { readProvenance } from "./device-provenance.js";

const base = { deviceId: "tank", deviceType: "sensor", topic: "sensor/tank", timestamp: 1000 };
function setup() {
  const db = createTestDatabase();
  const bus = new EventEmitter();
  const registry = new DeviceRegistry(db, bus);
  const now = vi.spyOn(Date, "now").mockReturnValue(2000);
  const ws = vi.fn();
  bus.on(WS_STATE_CHANGE, ws);
  onTestFinished(() => { now.mockRestore(); registry.dispose(); db.close(); });
  const reopen = () => {
    registry.dispose();
    const next = new DeviceRegistry(db, bus);
    next.loadFromDb();
    onTestFinished(() => next.dispose());
    return next.getById(base.deviceId)!;
  };
  return { registry, ws, now, reopen };
}

describe("current state provenance", () => {
  it("keeps separate clocks through partial reports, a full-state optimistic echo and restart", () => {
    const { registry, ws, now, reopen } = setup();
    const event = { ...base, integration: "wall", connectorInstanceId: "local" };
    const first = registry.upsert({ ...event, state: { temperature: 24, on: false, online: true }, [DERIVED_FIELDS]: ["online"] });
    now.mockReturnValue(3000);
    registry.upsert({ ...event, state: { on: true }, timestamp: 2500 });
    now.mockReturnValue(4000);
    const device = registry.upsert({ ...event, state: { ...first.state, on: true }, timestamp: 4000,
      [OPTIMISTIC_ECHO]: true, [OPTIMISTIC_FIELDS]: ["on"] });
    const expected = {
      temperature: { origin: "connector", receivedAt: 2000, sourceAt: 1000 },
      on: { origin: "optimistic", receivedAt: 4000 },
      online: { origin: "derived", receivedAt: 2000 },
    };
    expect(device.stateProvenance).toEqual(expected);
    expect(first.stateProvenance?.on?.origin).toBe("connector");
    expect(device.lastSeen).toBe(4000);
    expect(device.lastReportAt).toBe(3000);
    expect(ws.mock.calls.at(-1)?.[0]).toMatchObject({ stateProvenance: expected, lastReportAt: 3000 });
    expect(reopen()).toEqual(device);
  });

  it("does not treat retained hydration or arbitrary MQTT fields as a fresh report", () => {
    const { registry, reopen } = setup();
    const replay = { ...base, state: { level: 75 }, [RETAINED_REPLAY]: true as const };
    expect(registry.upsert(replay).lastReportAt).toBeUndefined();
    const live = registry.upsert({ ...base, timestamp: 1200, state: { level: 80, sourceAt: 400, origin: "derived" } });
    expect(live.stateProvenance?.level).toEqual({ origin: "mqtt", receivedAt: 1200 });
    registry.upsert({ ...replay, timestamp: 1500 });
    expect(reopen()).toMatchObject({
      lastReportAt: 1200, state: { level: 75 },
      stateProvenance: { level: { origin: "retained", receivedAt: 1500 } },
    });
  });

  it("leaves missing source times unknown and forgets metadata when a device changes owner", () => {
    const { registry, reopen } = setup();
    registry.upsert({ ...base, integration: "third", connectorInstanceId: "a", state: { a: 1 } });
    const changed = registry.upsert({ ...base, integration: "third", connectorInstanceId: "b",
      state: { b: 2 }, timestampInferred: true });
    expect(changed.stateProvenance).toEqual({ b: { origin: "connector", receivedAt: 2000 } });
    expect(registry.remove("tank")).toBe(true);
    registry.upsert({ ...base, state: { value: 3 }, [RETAINED_REPLAY]: true });
    expect(reopen().lastReportAt).toBeUndefined();
  });

  it("does not refresh remote data on a failed poll or disclose cached fields after restart", () => {
    const { registry, reopen } = setup();
    const event = { ...base, integration: "aeolus-remote", [DERIVED_FIELDS]: ["fetchedAt", "sourceTime", "lastAttemptAt"] };
    const state = { data: { litres: 210 }, fetchedAt: 1000, sourceTime: 500, lastAttemptAt: 1000 };
    const first = registry.upsert({ ...event, state });
    const outage = registry.upsert({ ...event, state: { ...state, lastAttemptAt: 2000 } });
    expect(outage.stateProvenance?.data).toEqual({ origin: "connector", receivedAt: 1000, sourceAt: 500 });
    expect(outage.lastReportAt).toBe(first.lastReportAt);
    expect(outage.lastReportAt).toBe(1000);
    const refused = registry.upsert({ ...event, state: { ...state, lastAttemptAt: 3000, data: null, fetchedAt: null } });
    expect(refused.stateProvenance?.data).toBeUndefined();
    expect(reopen().stateProvenance).toBeUndefined();
  });

  it("accepts opaque field names and discards malformed or orphaned metadata", () => {
    const { registry, reopen } = setup();
    registry.upsert({ ...base, state: JSON.parse('{"__proto__":1,"constructor":3}') });
    const fields = reopen().stateProvenance!;
    expect(Object.hasOwn(fields, "__proto__")).toBe(true);
    expect(Object.keys(fields).sort()).toEqual(["__proto__", "constructor"]);
    for (const s of ["null", "[]", "invalid", null]) expect(readProvenance(s, {})).toBeUndefined();
    const bad = { a: { origin: "no", receivedAt: 1 }, b: { origin: "mqtt", receivedAt: -1 }, gone: fields["constructor"] };
    expect(readProvenance(JSON.stringify(bad), { a: 1, b: 2 })).toEqual({});
  });
});
