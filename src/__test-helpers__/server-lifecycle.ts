import { EventEmitter } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { Server } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, onTestFinished, vi } from "vitest";
import { config } from "../config.js";
import { DeviceRegistry } from "../core/device-registry.js";
import { generateAccessToken } from "../auth/token-service.js";
import { closeDatabase, getDatabase } from "../db/database.js";
import { metricsService } from "../metrics/metrics-service.js";
import { MqttService } from "../mqtt/mqtt-service.js";

// One entry-point import per isolated test file. Keep the synthetic process
// installed until the real shutdown handler has finished, even on a failed test.
export function isolateServer() {
  const root = mkdtempSync(join(tmpdir(), "aeolus-boot-"));
  const dbPath = join(root, "data", "app.db");
  const signals = new EventEmitter();
  const exit = vi.fn<(code: number) => void>();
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
  const connect = vi.spyOn(MqttService.prototype, "connectWithRetry").mockResolvedValue();
  const dispose = vi.spyOn(DeviceRegistry.prototype, "dispose");
  const disconnect = vi.spyOn(MqttService.prototype, "disconnect");

  onTestFinished(async () => {
    vi.useRealTimers();
    const server = listener();
    try {
      if (server?.listening) signals.emit("SIGTERM");
      if (server) await vi.waitFor(() => expect(exit).toHaveBeenCalled(), { timeout: 3000 });
      else metricsService.dispose();
    } finally {
      if (server?.listening) server.close();
      closeDatabase();
      Object.assign(config, original);
      vi.restoreAllMocks();
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      rmSync(root, { recursive: true, force: true });
    }
  });

  async function start() {
    await import("../index.js");
    await vi.waitFor(() => expect(listener()?.listening).toBe(true), { timeout: 5000 });
    const server = listener()!;
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No TCP listener");
    expect(address.address).toBe("127.0.0.1");
    return { server, port: address.port };
  }

  return { dbPath, signals, exit, listen, connect, dispose, disconnect, start };
}

/** Create one administrator on the disposable installation. */
export function createAdminToken(): string {
  getDatabase().prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, ?, ?)")
    .run("startup-admin", "admin", "unused", "admin", 1);
  return generateAccessToken({ userId: "startup-admin", username: "admin", role: "admin", groupId: null });
}

/** Call the real subscription router with a normal administrator on the disposable installation. */
export function requestEventProducers(port: number) {
  const token = createAdminToken();
  return fetch(`http://127.0.0.1:${port}/api/event-producers?event=reading&version=1`, {
    headers: { Authorization: `Bearer ${token}` }, signal: AbortSignal.timeout(3000),
  });
}
