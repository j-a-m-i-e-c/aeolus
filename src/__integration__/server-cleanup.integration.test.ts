import Database from "better-sqlite3";
import { expect, it, vi } from "vitest";
import { isolateServer } from "../__test-helpers__/server-lifecycle.js";
import { DEVICE_STATE_CHANGE, eventBus } from "../core/event-bus.js";
import { getDatabase } from "../db/database.js";
import logger from "../logger.js";
import { WsServer } from "../websocket/ws-server.js";

it("still flushes the last reading and closes SQLite after independent shutdown failures", async () => {
  const { dbPath, signals, exit, dispose, disconnect, start } = isolateServer();
  const { server } = await start();
  const db = getDatabase();
  eventBus.emit(DEVICE_STATE_CHANGE, {
    deviceId: "tank", deviceType: "sensor", state: { value: 42 }, topic: "sensor/tank", timestamp: Date.now(),
  });
  expect(db.prepare("SELECT count(*) FROM devices").pluck().get()).toBe(0);

  const close = WsServer.prototype.closeAll;
  const sockets = vi.spyOn(WsServer.prototype, "closeAll").mockImplementationOnce(function (this: WsServer) {
    close.call(this);
    throw new Error("private socket detail");
  });
  disconnect.mockRejectedValueOnce(null);
  const errors = vi.spyOn(logger, "error");
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
  signals.emit("SIGINT");
  signals.emit("SIGTERM");
  await vi.waitFor(() => expect(exit).toHaveBeenCalled(), { timeout: 3000 });
  vi.advanceTimersByTime(5000);
  expect(exit).toHaveBeenCalledExactlyOnceWith(0);
  expect(server.listening).toBe(false);
  expect(sockets).toHaveBeenCalledOnce();
  expect(dispose).toHaveBeenCalledOnce();
  expect(disconnect).toHaveBeenCalledOnce();
  expect(sockets).toHaveBeenCalledBefore(dispose);
  expect(dispose).toHaveBeenCalledBefore(disconnect);
  expect(db.open).toBe(false);
  expect(errors.mock.calls).toEqual([
    [{ step: "WebSocket" }, "Error during shutdown cleanup"],
    [{ step: "MQTT" }, "Error during shutdown cleanup"],
  ]);
  const reopened = new Database(dbPath, { readonly: true });
  try {
    expect(reopened.prepare("SELECT id, state FROM devices").all()).toEqual([{ id: "tank", state: '{"value":42}' }]);
  } finally { reopened.close(); }
}, 15000);
