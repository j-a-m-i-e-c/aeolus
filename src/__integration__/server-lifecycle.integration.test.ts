import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { isolateServer } from "../__test-helpers__/server-lifecycle.js";
import { DEVICE_STATE_CHANGE, eventBus } from "../core/event-bus.js";
import { getDatabase } from "../db/database.js";

it("serves health without a broker and persists the last reading across two stop signals", async () => {
  const { dbPath, signals, exit, dispose, disconnect, start } = isolateServer();
  const { server, port } = await start();
  const health = await fetch("http://127.0.0.1:" + port + "/api/health", { signal: AbortSignal.timeout(3000) });
  expect(health.status).toBe(200);
  expect(await health.json()).toMatchObject({ mqtt: "disconnected", deviceCount: 0, ruleCount: 0 });

  const db = getDatabase();
  eventBus.emit(DEVICE_STATE_CHANGE, {
    deviceId: "tank", deviceType: "sensor", state: { value: 0 }, topic: "sensor/tank", timestamp: Date.now(),
  });
  expect(db.prepare("SELECT count(*) FROM devices").pluck().get()).toBe(0);
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  signals.emit("SIGTERM");
  signals.emit("SIGINT");
  await vi.waitFor(() => expect(exit).toHaveBeenCalledExactlyOnceWith(0), { timeout: 3000 });
  vi.advanceTimersByTime(5000); // A clean shutdown must cancel the fallback exit.
  expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  expect(dispose).toHaveBeenCalledOnce();
  expect(disconnect).toHaveBeenCalledOnce();
  expect(dispose).toHaveBeenCalledBefore(disconnect);
  expect(server.listening).toBe(false);
  expect(db.open).toBe(false);

  const reopened = new Database(dbPath, { readonly: true });
  try {
    expect(reopened.prepare("SELECT id, state FROM devices").all()).toEqual([{ id: "tank", state: '{"value":0}' }]);
    expect(reopened.prepare("SELECT device_id, state FROM device_history").all()).toEqual([{ device_id: "tank", state: '{"value":0}' }]);
  } finally { reopened.close(); }
}, 15000);
