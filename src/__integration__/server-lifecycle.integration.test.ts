// Run the actual entry point in an isolated Vitest worker. Only process signals,
// exit and the external MQTT connection are replaced. No shared data or ports.
import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { config } from "../config.js";
import { DeviceRegistry } from "../core/device-registry.js";
import { DEVICE_STATE_CHANGE, eventBus } from "../core/event-bus.js";
import { closeDatabase, getDatabase } from "../db/database.js";
import { MqttService } from "../mqtt/mqtt-service.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("serves health without a broker and persists the last reading across two stop signals", async () => {
  const root = mkdtempSync(join(tmpdir(), "aeolus-boot-"));
  const dbPath = join(root, "data", "app.db");
  const signals = new EventEmitter();
  const exit = vi.fn();
  vi.stubEnv("AEOLUS_SECRETS_DIR", join(root, "secrets"));
  vi.stubEnv("AEOLUS_KEYRING_FILE", "");
  vi.stubEnv("MQTT_CONFIG_FILE", "");
  vi.stubEnv("MQTT_PASSWORD_FILE", "");
  vi.stubEnv("AEOLUS_PROJECT_DIR", root);
  vi.stubGlobal("process", Object.create(process, {
    on: { value: signals.on.bind(signals) },
    exit: { value: exit },
  }));
  const original = { ...config };
  Object.assign(config, {
    dbPath, listenHost: "127.0.0.1", port: 0, e2eDisposable: false,
    mqttBrokerUrl: "mqtt://127.0.0.1:1", stateHistoryMax: 100, historyRecordInterval: 5000,
  });
  const listen = vi.spyOn(Server.prototype, "listen");
  const listener = () => listen.mock.instances.find(instance => instance instanceof Server);
  vi.spyOn(MqttService.prototype, "connectWithRetry").mockResolvedValue();
  const dispose = vi.spyOn(DeviceRegistry.prototype, "dispose");
  const disconnect = vi.spyOn(MqttService.prototype, "disconnect");
  try {
    await import("../index.js");
    await vi.waitFor(() => expect(listener()?.listening).toBe(true), { timeout: 5000 });
    const server = listener()!;
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No TCP listener");
    expect(address.address).toBe("127.0.0.1");
    const health = await fetch("http://127.0.0.1:" + address.port + "/api/health", { signal: AbortSignal.timeout(3000) });
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ mqtt: "disconnected", deviceCount: 0, ruleCount: 0 });

    const db = getDatabase();
    eventBus.emit(DEVICE_STATE_CHANGE, {
      deviceId: "tank", deviceType: "sensor", state: { value: 0 }, topic: "sensor/tank", timestamp: Date.now(),
    });
    expect(db.prepare("SELECT count(*) FROM devices").pluck().get()).toBe(0);
    signals.emit("SIGTERM");
    signals.emit("SIGINT");
    await vi.waitFor(() => expect(exit).toHaveBeenCalledExactlyOnceWith(0), { timeout: 3000 });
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
  } finally {
    try {
      if (listener()?.listening) {
        signals.emit("SIGTERM");
        await vi.waitFor(() => expect(exit).toHaveBeenCalled(), { timeout: 3000 });
      }
    } finally {
      listener()?.close();
      closeDatabase();
      Object.assign(config, original);
      rmSync(root, { recursive: true, force: true });
    }
  }
}, 15000);
