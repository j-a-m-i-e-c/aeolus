// src/__integration__/production-command-path.integration.test.ts
//
// Feature: connector-correctness-release-gates, Requirement 7.
//
// Wires the command path the same way src/index.ts does — a real
// ConnectorManager (owning devices by connector type), the real ActionRouter it
// creates, the real CommandService (with its registered handlers), the real
// AutomationScopeResolver, the real resource-authorization PermissionResolver,
// and the real device routes — with `connectorManager.setMqttService()` wired at
// composition. Only the leaf I/O is stubbed: connector `execute()` records
// calls instead of talking to a bridge, and the MqttService records publishes.
//
// This is the test blind spot the 2 Aug 2026 review identified: individual units
// were well covered, but nothing exercised the production dependency graph, so a
// mis-wired command path (source tags read as automation ids, native actions
// with no handler, MQTT never wired, a divergent brightness contract) could
// reach CI green. The connector catalog/brightness fixes in this spec are the
// concrete example of why this suite exists.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import express, { type Express } from "express";
import { rateLimit } from "express-rate-limit";
import { TEST_API_RATE_LIMIT } from "../__test-helpers__/api-rate-limit.js";
import request from "supertest";
import { EventEmitter } from "node:events";
import type { Database as DatabaseType } from "better-sqlite3";

import { createTestDatabase, createAuthToken, cleanup } from "../__test-helpers__/index.js";
import { TEST_JWT_SECRET } from "../__test-helpers__/app-factory.js";
import { _resetSecretCache } from "../auth/token-service.js";
import { DeviceRegistry } from "../core/device-registry.js";
import { DEVICE_STATE_CHANGE } from "../core/event-bus.js";
import { parseTopic } from "../mqtt/topic-parser.js";
import { hueDeviceId } from "../connectors/hue/hue-connector.js";
import { ConnectorManager } from "../connectors/connector-manager.js";
import {
  CommandService,
  handlePublish,
  handleToggle,
  handleDeviceAction,
  handleLog,
  handleDelay,
  handleWebhook,
  automationSource,
  type CommandServiceDeps,
} from "../automations/command-service.js";
import { ConditionRegistry } from "../automations/condition-registry.js";
import { createCollectionOwnershipStore } from "../auth/collection-ownership-store.js";
import { createDeviceExposureResolver } from "../auth/device-exposure-resolver.js";
import { createAutomationScopeResolver } from "../automations/automation-scope-resolver.js";
import { createResourceOwnershipStore } from "../auth/resource-ownership-store.js";
import { createPermissionResolver } from "../auth/permission-resolver.js";
import { authenticate, requireDevicePermission } from "../auth/auth-middleware.js";
import type { PermissionLevel } from "../auth/permission-service.js";
import { createConnectorRoutes } from "../api/routes/connector.routes.js";
import { createDeviceRoutes } from "../api/routes/device.routes.js";
import { errorHandler } from "../api/middleware/error-handler.js";
import type { Connector, ConnectorModule, CapabilityDescriptor } from "../connectors/connector.interface.js";
import type { Action } from "../core/types.js";

// authenticate checks the account behind a token against the database (H3b).
const accounts = vi.hoisted(() => ({ db: null as unknown as import("better-sqlite3").Database }));
vi.mock("../db/database.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../db/database.js")>()),
  getDatabase: () => accounts.db,
}));
vi.mock("../logger.js", () => ({
  default: {
    info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn(),
    child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn() }),
  },
}));

const NOW = Date.now();

// ── Recorded connector execute() calls, per integration type ─────────────────
const executeCalls: Record<string, Action[]> = { hue: [], kasa: [] };

/** A connector that owns nothing new (devices are seeded in the DB) but records
 * every execute() call and serves a realistic action catalog. */
function makeStubConnector(kind: "hue" | "kasa"): Connector {
  const hueCatalog = (): CapabilityDescriptor[] => [
    { type: "toggle", label: "Toggle", description: "", params: {} },
    { type: "on", label: "On", description: "", params: {} },
    { type: "off", label: "Off", description: "", params: {} },
    {
      type: "brightness", label: "Brightness", description: "",
      params: { type: "object", required: ["brightness"], properties: { brightness: { type: "number", minimum: 0, maximum: 100 } } },
    },
    {
      type: "color", label: "Color", description: "",
      params: { type: "object", required: ["hue", "saturation"], properties: { hue: { type: "number", minimum: 0, maximum: 65535 }, saturation: { type: "number", minimum: 0, maximum: 254 } } },
    },
    {
      type: "color-temp", label: "Color Temp", description: "",
      params: { type: "object", required: ["ct"], properties: { ct: { type: "number" } } },
    },
    { type: "rename", label: "Rename", description: "", params: { type: "object", required: ["name"], properties: { name: { type: "string" } } } },
    { type: "delete", label: "Delete", description: "", params: {} },
  ];
  const kasaCatalog = (): CapabilityDescriptor[] => [
    { type: "toggle", label: "Toggle", description: "", params: {} },
    { type: "on", label: "On", description: "", params: {} },
    { type: "off", label: "Off", description: "", params: {} },
  ];
  return {
    connect: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn().mockResolvedValue(undefined),
    discoverDevices: vi.fn().mockResolvedValue([]), // devices are seeded in the DB
    execute: vi.fn(async (action: Action) => {
      executeCalls[kind].push(action);
    }),
    getHealthStatus: vi.fn().mockReturnValue({ status: "connected", lastSeen: NOW }),
    onConfigUpdate: vi.fn(),
    getActionCatalog: (_id: string) => (kind === "hue" ? hueCatalog() : kasaCatalog()),
  } as unknown as Connector;
}

// ── MqttService stub that records publishes (connected) ──────────────────────
function makeRecordingMqtt() {
  const published: Array<{ topic: string; payload: string }> = [];
  return {
    published,
    service: {
      isConnected: () => true,
      publish: (topic: string, payload: string) => { published.push({ topic, payload }); },
      subscribe: () => {},
      unsubscribe: () => {},
      connect: async () => {},
      disconnect: async () => {},
    },
  };
}

function seed(db: DatabaseType): void {
  db.prepare("INSERT INTO groups (id, name, created_at) VALUES (?, ?, ?)").run("g-a", "Group A", NOW);
  db.prepare(
    "INSERT INTO users (id, username, password_hash, role, group_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("u-user", "normaluser", "x", "user", "g-a", NOW);
  db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u-admin', 'testuser', 'x', 'admin', ?)").run(NOW);

  const insertTab = db.prepare(
    'INSERT INTO tabs (id, name, icon, "order", pinned, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  );
  insertTab.run("tab-a", "Tab A", "layout", 0, 0, NOW);

  // Group A can WRITE tab-a (write >= interact).
  db.prepare(
    "INSERT INTO group_tab_assignments (group_id, tab_id, permission) VALUES (?, ?, ?)",
  ).run("g-a", "tab-a", "write");

  // A scoped automation owned by tab-a. tab-a exposes dev-hue (hue-control pane)
  // but not dev-kasa, so the scoped rule's device set is {dev-hue}.
  db.prepare(
    "INSERT INTO automation_rules (id, name, trigger_topic, authored_unrestricted, owner_tab_id, created_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run("auto-scoped", "Scoped rule", "topic/s", 0, "tab-a", NOW);

  const insertDevice = db.prepare(
    "INSERT INTO devices (id, name, type, capabilities, state, integration, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)",
  );
  insertDevice.run("dev-hue", "Hue Light", "light", JSON.stringify(["on/off", "brightness", "color", "color-temperature"]), "{}", "hue", NOW);
  insertDevice.run("dev-kasa", "Kasa Plug", "plug", JSON.stringify(["on/off"]), "{}", "kasa", NOW);
  insertDevice.run("dev-mqtt", "Sensor Relay", "sensor", "[]", "{}", "mqtt", NOW);

  // tab-a exposes hue devices via a hue-control pane; dev-kasa and dev-mqtt are
  // exposed by no purposeful pane.
  db.prepare(
    "INSERT INTO panes (id, tab_id, pane_type, config, x, y, w, h, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  ).run("pane-a-hue", "tab-a", "hue-control", "{}", 0, 0, 6, 4, NOW);
}

const userToken = () => createAuthToken({ userId: "u-user", username: "normaluser", role: "user", groupId: "g-a" });
const adminToken = () => createAuthToken({ userId: "u-admin", role: "admin" });

describe("Production command-path composition (integration)", () => {
  let db: DatabaseType;
  let eventBus: EventEmitter;
  let registry: DeviceRegistry;
  let manager: ConnectorManager;
  let commandService: CommandService;
  let scopeResolver: ReturnType<typeof createAutomationScopeResolver>;
  let mqtt: ReturnType<typeof makeRecordingMqtt>;
  let app: Express;
  let hueId: string;

  beforeEach(async () => {
    process.env.JWT_SECRET = TEST_JWT_SECRET;
    _resetSecretCache();

    executeCalls.hue = [];
    executeCalls.kasa = [];

    db = createTestDatabase();
    accounts.db = db;
    seed(db);
    eventBus = new EventEmitter();
    registry = new DeviceRegistry(db, eventBus);
    registry.loadFromDb();
    eventBus.on(DEVICE_STATE_CHANGE, (event) => registry.upsert(event));

    // Connector framework — real ConnectorManager + a fake registry serving
    // stub modules for the hue/kasa types. Devices are seeded in the DB; the
    // stub connectors own actions for their integration type via the manager's
    // by-type owner fallback.
    const modules: Record<string, ConnectorModule> = {
      hue: {
        metadata: { id: "hue", displayName: "Hue", icon: "bulb" } as ConnectorModule["metadata"],
        configSchema: [],
        createConnector: () => makeStubConnector("hue"),
      },
      kasa: {
        metadata: { id: "kasa", displayName: "Kasa", icon: "plug" } as ConnectorModule["metadata"],
        configSchema: [],
        createConnector: () => makeStubConnector("kasa"),
      },
    };
    const connectorRegistry = {
      getModule: (type: string) => modules[type],
      listAvailable: () => [],
      register: () => {},
    };
    const store = { save: vi.fn(), disable: vi.fn(), loadEnabled: vi.fn().mockReturnValue([]) };

    manager = new ConnectorManager(connectorRegistry as never, store as never, registry as never, eventBus);
    manager.setRegistries({ registerHandler: vi.fn(), unregisterHandler: vi.fn() } as never, new ConditionRegistry() as never);

    mqtt = makeRecordingMqtt();
    // Gate 3 (pre-promotion-release-gates): wire the live MqttService so MQTT
    // device dispatch can publish. Omitting this is exactly the bug the suite guards.
    manager.setMqttService(mqtt.service as never);

    hueId = await manager.enable("hue", {});
    await manager.enable("kasa", {});

    // Authorization scope + resource-authorization, built against the test db.
    const collectionOwnershipStore = createCollectionOwnershipStore(db);
    const deviceExposureResolver = createDeviceExposureResolver(registry, db);
    scopeResolver = createAutomationScopeResolver(deviceExposureResolver, collectionOwnershipStore, db);

    commandService = new CommandService({
      mqttService: mqtt.service,
      connectorManager: manager,
      logger: { info: () => {}, warn: () => {}, error: () => {}, debug: () => {} },
      deviceRegistry: registry,
      scopeResolver,
    } as unknown as CommandServiceDeps);
    commandService.registerHandler("publish", handlePublish);
    commandService.registerHandler("toggle", handleToggle);
    commandService.registerHandler("device_action", handleDeviceAction);
    commandService.registerHandler("log", handleLog);
    commandService.registerHandler("delay", handleDelay);
    commandService.registerHandler("webhook", handleWebhook);

    const ownershipStore = createResourceOwnershipStore(db);
    const permissionResolver = createPermissionResolver(ownershipStore, deviceExposureResolver, db);
    const requireDevice = (level: PermissionLevel) =>
      requireDevicePermission(level, {
        resolver: permissionResolver,
        exists: (id) => registry.getById(id) !== undefined,
      });

    app = express();
    app.use(express.json());
    app.use(rateLimit(TEST_API_RATE_LIMIT));
    app.use(authenticate);
    app.use("/api/connectors", createConnectorRoutes(manager, connectorRegistry as never));
    app.use(
      "/api/devices",
      createDeviceRoutes(
        registry,
        commandService,
        (id) => manager.getActionCatalog(id),
        requireDevice,
        permissionResolver,
      ),
    );
    app.use(errorHandler);
  });

  afterEach(async () => {
    await manager.disposeAll();
    registry.dispose();
    cleanup({ databases: [db] });
  });

  describe("MQTT command preview", () => {
    const preview = (id: string, token = adminToken()) =>
      request(app).get(`/api/devices/${id}/mqtt-command-preview`).set("Authorization", `Bearer ${token}`);

    it("shows the actual JSON for available actions without sending any of them", async () => {
      registry.upsert({ deviceId: "lamp", deviceType: "light", topic: "light/shop/lamp/state", timestamp: NOW, state: {} });
      const result = await preview("lamp").expect(200);
      expect(result.headers["cache-control"]).toContain("no-store");
      expect(result.body).toEqual({
        commandTopic: "light/shop/lamp/set", source: "state-topic", qos: 0,
        sharedWithVisibleDevice: false, acknowledgement: null,
        examples: [
          { action: "toggle", payload: '{"actionType":"toggle"}' },
          { action: "brightness", payload: '{"actionType":"brightness","brightness":50}' },
          { action: "command", payload: '{"on":true}' },
        ],
      });
      expect(mqtt.published).toHaveLength(0);

      for (const [i, action] of [
        { type: "toggle" },
        { type: "brightness", params: { brightness: 50 } },
        { type: "command", params: { payload: { on: true } } },
      ].entries()) {
        await request(app).post("/api/devices/lamp/action").set("Authorization", `Bearer ${adminToken()}`)
          .send(action).expect(200);
        expect(mqtt.published[i]).toEqual({ topic: result.body.commandTopic, payload: result.body.examples[i].payload });
      }
    });

    it("keeps a literal percent escape and a space distinct through preview, dispatch and MQTT", async () => {
      const names = ["fan%20one", "fan one"];
      for (const name of names) {
        registry.upsert({
          deviceId: `switch-shop-${name}-state`, deviceType: "switch",
          topic: `switch/shop/${name}/state`, timestamp: NOW, state: { on: false },
        });
      }
      for (const [index, name] of names.entries()) {
        const segment = encodeURIComponent(`switch-shop-${name}-state`);
        const result = await preview(segment).expect(200);
        expect(result.body.commandTopic).toBe(`switch/shop/${name}/set`);
        expect(result.body.sharedWithVisibleDevice).toBe(false);
        expect(mqtt.published).toHaveLength(index);
        await request(app).post(`/api/devices/${segment}/action`).set("Authorization", `Bearer ${adminToken()}`)
          .send({ type: "toggle" }).expect(200);
        expect(mqtt.published[index]).toEqual({ topic: result.body.commandTopic, payload: '{"actionType":"toggle"}' });
      }
      expect(mqtt.published).toHaveLength(2);
    });

    it("checks only visible siblings and follows live route overrides", async () => {
      const user = userToken();
      const event = { deviceId: "relay", deviceType: "switch" as const, topic: "room/relay", state: {}, timestamp: NOW };
      registry.upsert(event);
      registry.upsert({ ...event, deviceId: "probe", deviceType: "sensor", topic: "room/probe" });
      await preview("probe", user).expect(403);
      db.prepare("UPDATE panes SET pane_type = 'sensor-panel' WHERE id = 'pane-a-hue'").run();
      db.prepare("UPDATE group_tab_assignments SET permission = 'read' WHERE group_id = 'g-a'").run();
      const scoped = await preview("probe", user).expect(200);
      expect(scoped.body.sharedWithVisibleDevice).toBe(false);
      expect((await preview("probe")).body).toMatchObject({ commandTopic: "room/set", sharedWithVisibleDevice: true });
      await preview("relay", user).expect(403);
      registry.upsert({ ...event, state: { commandTopic: "room/relay/set" } });
      expect((await preview("relay")).body).toMatchObject({
        commandTopic: "room/relay/set", source: "telemetry", sharedWithVisibleDevice: false,
      });
      registry.upsert({ ...event, commandTopic: "room/set" });
      expect((await preview("relay")).body).toMatchObject({ commandTopic: "room/set", source: "device" });
      registry.upsert({ ...event, deviceId: "probe2", deviceType: "sensor", topic: "room/probe2" });
      expect((await preview("probe", user)).body.sharedWithVisibleDevice).toBe(true);
      expect(mqtt.published).toHaveLength(0);
    });

    it("refreshes the acknowledgement envelope and distinguishes the reply prefix from a similar topic", async () => {
      const first = await preview("dev-mqtt").expect(200);
      expect(first.body).toMatchObject({ source: "id", commandTopic: "dev-mqtt/set", acknowledgement: null });
      for (const [responseTopic, matchesFilter] of [
        [undefined, true], ["aeolus/acks", false], ["aeolus/acks-extra/device", false], ["other/ack", false],
        ["aeolus/acks/relay", true],
      ] as const) {
        registry.setMqttCommandProfile("dev-mqtt", { acknowledgement: { supported: true, responseTopic }, qos: 2 });
        const topic = responseTopic ?? "aeolus/acks/dev-mqtt";
        const result = await preview("dev-mqtt").expect(200);
        expect(result.body).toMatchObject({
          qos: 2, acknowledgement: { responseTopic: topic, filter: "aeolus/acks/#", matchesFilter },
          examples: [{ action: "command", payload: JSON.stringify({ on: true, correlationId: "<generated>", responseTopic: topic }) }],
        });
      }
      expect(mqtt.published).toHaveLength(0);
      await request(app).post("/api/devices/dev-mqtt/action").set("Authorization", `Bearer ${adminToken()}`)
        .send({ type: "command", params: { payload: { on: true } } }).expect(200);
      expect(JSON.parse(mqtt.published[0].payload)).toEqual({
        on: true, correlationId: expect.stringMatching(/^[a-f0-9-]{36}$/), responseTopic: "aeolus/acks/relay",
      });
    });

    it("requires an authenticated read on an existing MQTT device", async () => {
      await request(app).get("/api/devices/dev-mqtt/mqtt-command-preview").expect(401);
      await preview("dev-mqtt", userToken()).expect(403);
      await preview("missing").expect(404);
      await preview("dev-hue").expect(400);
      expect(mqtt.published).toHaveLength(0);
    });
  });

  describe("disabling a connector", () => {
    function gate() {
      let release!: () => void;
      const promise = new Promise<void>(resolve => { release = resolve; });
      return { promise, release };
    }

    it("refuses new commands during disconnect without sending them to a sibling", async () => {
      const sibling = await manager.enable("hue", {});
      const device = { deviceType: "light" as const, integration: "hue", timestamp: NOW, state: {} };
      registry.upsert({ ...device, deviceId: "owned", topic: "connector/hue/owned", connectorInstanceId: hueId });
      registry.upsert({ ...device, deviceId: "other", topic: "connector/hue/other", connectorInstanceId: sibling });
      const owner = manager.getConnectorInstance(hueId)!;
      const catalog = vi.spyOn(owner, "getActionCatalog");
      owner.getAcknowledgementCapability = vi.fn(() => ({ supported: true }));
      const started = gate();
      const finish = gate();
      vi.mocked(owner.disconnect).mockImplementation(() => {
        started.release();
        return finish.promise;
      });
      const auth = `Bearer ${adminToken()}`;
      const disable = request(app).delete(`/api/connectors/${hueId}`).set("Authorization", auth).then(res => res.status);
      await started.promise;
      try {
        // "dev-hue" is a legacy device with no explicit owner. Its normal
        // first match is closing, so routing must not advance to the next one.
        for (const id of ["owned", "dev-hue"]) {
          const result = await request(app).post(`/api/devices/${id}/action`).set("Authorization", auth)
            .send({ type: "toggle" }).expect(503);
          expect(result.body).toMatchObject({
            success: false, lifecycleState: "FAILED", failureKind: "transport", error: expect.stringMatching(/closing/i),
          });
        }
        await request(app).get("/api/devices/owned/actions").set("Authorization", auth).expect(200, []);
        expect(catalog).not.toHaveBeenCalled();
        expect(manager.getAcknowledgementCapability("owned")).toBeUndefined();
        expect(owner.getAcknowledgementCapability).not.toHaveBeenCalled();
        await request(app).post("/api/devices/other/action").set("Authorization", auth).send({ type: "toggle" }).expect(200);
        expect(executeCalls.hue.map(action => action.deviceId)).toEqual(["other"]);
      } finally {
        finish.release();
        expect(await disable).toBe(200);
      }
    });

    it("refuses MQTT publishes for a colliding device ID while its recorded owner closes", async () => {
      const topic = "hue/light/1";
      const parsed = parseTopic(topic)!;
      const id = hueDeviceId(undefined, "1");
      expect(parsed.deviceId).toBe(id);
      registry.upsert({ ...parsed, topic, timestamp: NOW, state: {} });
      registry.setMqttCommandProfile(id, { acknowledgement: { supported: true } });
      const owner = manager.getConnectorInstance(hueId)!;
      vi.mocked(owner.discoverDevices).mockResolvedValueOnce([{
        id, name: "Desk", type: "light", integration: "hue", capabilities: ["on/off"], state: {}, lastSeen: NOW,
      }]);
      await manager.retry(hueId);
      expect(registry.getById(id)).toMatchObject({ integration: "mqtt", connectorInstanceId: hueId });

      const finish = gate();
      vi.mocked(owner.disconnect).mockReturnValueOnce(finish.promise);
      const disable = manager.disable(hueId);
      try {
        for (const type of ["toggle", "unsupported"]) {
          const result = await manager.executeAction(id, { type, deviceId: id, params: {} });
          expect(result).toMatchObject({ success: false, failureKind: "transport" });
        }
        expect(manager.getAcknowledgementCapability(id)).toBeUndefined();
        expect(mqtt.published).toHaveLength(0);
        expect(owner.execute).not.toHaveBeenCalled();
      } finally {
        finish.release();
        await disable;
      }
    });

    it.each(["toggle", "rename", "delete"])("preserves an issued %s result without touching a replacement device", async type => {
      const owner = manager.getConnectorInstance(hueId)!;
      const finish = gate();
      vi.mocked(owner.execute).mockReturnValueOnce(finish.promise);
      const device = { deviceId: "dev-hue", deviceType: "light" as const, integration: "hue", topic: "connector/hue/dev-hue", timestamp: NOW };
      registry.upsert({ ...device, connectorInstanceId: hueId, state: { on: false } });
      const issued = manager.executeAction(device.deviceId, { type, deviceId: device.deviceId, params: { name: "Study" } });
      expect(owner.execute).toHaveBeenCalledTimes(1);
      await manager.disable(hueId);
      const replacement = await manager.enable("hue", {});
      registry.upsert({ ...device, connectorInstanceId: replacement, state: { on: false } });

      finish.release();
      expect(await issued).toMatchObject({ success: true });
      expect(owner.discoverDevices).toHaveBeenCalledTimes(1); // Initial discovery only.
      expect(registry.getById(device.deviceId)).toMatchObject({ connectorInstanceId: replacement, state: { on: false } });
    });

    it("does not re-register a removed device from a late rename inventory", async () => {
      const owner = manager.getConnectorInstance(hueId)!;
      const device = registry.getById("dev-hue")!;
      registry.upsert({ deviceId: device.id, deviceType: device.type, integration: "hue",
        topic: "connector/hue/dev-hue", timestamp: NOW, state: {}, connectorInstanceId: hueId });
      const started = gate();
      const finish = gate();
      vi.mocked(owner.discoverDevices).mockImplementationOnce(async () => {
        started.release();
        await finish.promise;
        return [device];
      });
      const issued = manager.executeAction(device.id, { type: "rename", deviceId: device.id, params: { name: "Study" } });
      await started.promise;
      await manager.disable(hueId);
      finish.release();
      expect(await issued).toMatchObject({ success: true });
      expect(registry.getById(device.id)).toBeUndefined();
    });

    it.each(["toggle", "delete", "rename"])("ignores a late %s after same-owner removal and rediscovery", async type => {
      const owner = manager.getConnectorInstance(hueId)!;
      const light = { ...registry.getById("dev-hue")!, state: { on: false, brightness: 20 } };
      vi.mocked(owner.discoverDevices).mockResolvedValueOnce([light]);
      await manager.retry(hueId);

      const started = gate();
      const finish = gate();
      if (type === "rename") {
        vi.mocked(owner.discoverDevices).mockImplementationOnce(async () => {
          started.release();
          await finish.promise;
          return [light];
        });
      } else {
        vi.mocked(owner.execute).mockImplementationOnce(() => {
          started.release();
          return finish.promise;
        });
      }
      const issued = manager.executeAction(light.id, { type, deviceId: light.id, params: { name: "Study" } });
      await started.promise;
      await manager.executeAction(light.id, { type: "delete", deviceId: light.id, params: {} });
      expect(registry.getById(light.id)).toBeUndefined();
      vi.mocked(owner.discoverDevices).mockResolvedValueOnce([{ ...light, state: { on: false, brightness: 85 } }]);
      await manager.retry(hueId);
      finish.release();
      expect(await issued).toMatchObject({ success: true });
      expect(registry.getById(light.id)).toMatchObject({
        name: light.name, connectorInstanceId: hueId, state: { on: false, brightness: 85 },
      });
    });

    it.each([
      { scenario: "older sibling", inventory: NOW, reading: NOW + 5000, skip: true },
      { scenario: "older target", inventory: NOW, reading: NOW + 5000, skip: true, target: true },
      { scenario: "equal times", inventory: NOW, reading: NOW, skip: false },
      { scenario: "newer inventory", inventory: NOW + 5000, reading: NOW, skip: false },
      { scenario: "unknown inventory time", inventory: 0, reading: NOW, skip: false },
      { scenario: "unknown reading time", inventory: NOW - 10000, reading: 0, skip: false },
      { scenario: "nonfinite poll time", inventory: NOW - 10000, reading: NaN, skip: false },
      { scenario: "optimistic toggle", inventory: NOW - 10000, reading: undefined, skip: false, toggle: true },
      { scenario: "older sibling after toggle", inventory: NOW - 10000, reading: NOW - 5000, skip: true, toggle: true },
      { scenario: "older target after toggle", inventory: NOW - 10000, reading: NOW - 5000, skip: true, toggle: true, target: true },
      { scenario: "equal to reading before toggle", inventory: NOW - 5000, reading: NOW - 5000, skip: false, toggle: true },
      { scenario: "newer than reading before toggle", inventory: NOW - 1000, reading: NOW - 5000, skip: false, toggle: true },
      { scenario: "unknown after actual", inventory: NOW - 10000, reading: 0, skip: false, prior: NOW - 5000 },
      { scenario: "reading before discovery", inventory: NOW, reading: NOW + 5000, skip: false, before: true },
    ])("filters only stale events during rename discovery: $scenario", async ({ inventory, reading, skip, target, before, toggle, prior }) => {
      const owner = manager.getConnectorInstance(hueId)!;
      const light = { ...registry.getById("dev-hue")!, connectorInstanceId: hueId, lastSeen: inventory,
        state: { brightness: 20, on: false } };
      const sibling = { ...light, id: "second-light" };
      registry.registerDevice(light);
      registry.registerDevice(sibling);
      const watched = target ? light : sibling;
      const report = async (timestamp: number) => {
        vi.mocked(owner.discoverDevices).mockResolvedValueOnce([{ ...watched, state: { brightness: 85 }, lastSeen: timestamp }]);
        await manager.retry(hueId);
        expect(registry.getById(watched.id)?.state.brightness).toBe(85);
      };
      if (before) await report(reading);
      const started = gate();
      const finish = gate();
      vi.mocked(owner.discoverDevices).mockImplementationOnce(async () => {
        started.release();
        await finish.promise;
        return [light, sibling];
      });
      const issued = manager.executeAction(light.id, { type: "rename", deviceId: light.id, params: { name: "Study" } });
      await started.promise;
      if (prior !== undefined) await report(prior);
      if (!before && reading !== undefined) await report(reading);
      if (toggle) {
        const result = await manager.executeAction(watched.id, { type: "toggle", deviceId: watched.id, params: {} });
        expect(result).toMatchObject({ success: true });
        expect(registry.getById(watched.id)?.state.on).toBe(true);
      }
      const published: string[] = [];
      eventBus.on(DEVICE_STATE_CHANGE, event => published.push(event.deviceId));
      finish.release();
      expect(await issued).toMatchObject({ success: true });
      expect(published).toEqual([light.id, sibling.id].filter(id => !skip || id !== watched.id));
      expect(registry.getById(watched.id)?.state.brightness).toBe(skip ? 85 : 20);
      if (toggle) expect(registry.getById(watched.id)?.state.on).toBe(skip);
      if (skip && !toggle) expect(registry.getById(watched.id)?.lastSeen).toBe(reading);
    });

    it.each(["removed", "replaced", "transferred", "newly registered", "transient"])(
      "skips a %s sibling in a delayed rename inventory but publishes current devices",
      async change => {
        const owner = manager.getConnectorInstance(hueId)!;
        const target = { ...registry.getById("dev-hue")!, connectorInstanceId: hueId };
        const sibling = { ...target, id: "second-light", state: { brightness: 20 } };
        const unchanged = { ...target, id: "third-light" };
        registry.registerDevice(target);
        registry.registerDevice(unchanged);
        if (change !== "newly registered" && change !== "transient") registry.registerDevice(sibling);

        const started = gate();
        const finish = gate();
        vi.mocked(owner.discoverDevices).mockImplementationOnce(async () => {
          started.release();
          await finish.promise;
          return [sibling, target, unchanged, { ...target, id: "new-light" }];
        });
        const issued = manager.executeAction(target.id, { type: "rename", deviceId: target.id, params: { name: "Study" } });
        await started.promise;
        if (change === "removed" || change === "replaced") registry.remove(sibling.id);
        if (change !== "removed") {
          registry.registerDevice({
            ...sibling, state: { brightness: 85 },
            connectorInstanceId: change === "transferred" ? await manager.enable("hue", {}) : hueId,
          });
        }
        if (change === "transient") registry.remove(sibling.id);
        const current = registry.getById(sibling.id);

        const published: string[] = [];
        eventBus.on(DEVICE_STATE_CHANGE, event => published.push(event.deviceId));
        finish.release();
        expect(await issued).toMatchObject({ success: true });
        expect(registry.getById(sibling.id)).toBe(current);
        expect(published).toEqual([target.id, unchanged.id, "new-light"]);
      },
    );

    it("rechecks siblings after synchronous events and preserves legacy target ownership", async () => {
      const owner = manager.getConnectorInstance(hueId)!;
      const target = registry.getById("dev-hue")!;
      const sibling = { ...target, id: "second-light" };
      const other = await manager.enable("hue", {});
      const foreign = { ...target, id: "foreign", connectorInstanceId: other };
      registry.registerDevice(sibling);
      registry.registerDevice(foreign);
      vi.mocked(owner.discoverDevices).mockResolvedValueOnce([
        target, sibling, { ...foreign, connectorInstanceId: hueId },
        { ...target, id: "new-light", connectorInstanceId: other },
      ]);
      const published: string[] = [];
      eventBus.on(DEVICE_STATE_CHANGE, event => {
        published.push(event.deviceId);
        if (event.deviceId === target.id) registry.remove(sibling.id);
      });
      const issued = manager.executeAction(target.id, { type: "rename", deviceId: target.id, params: { name: "Study" } });
      expect(await issued).toMatchObject({ success: true });
      expect(published).toEqual([target.id, "new-light"]);
      expect(registry.getById(target.id)?.connectorInstanceId).toBeUndefined();
      expect(registry.getById(sibling.id)).toBeUndefined();
      expect(registry.getById(foreign.id)).toBe(foreign);
      expect(registry.getById("new-light")?.connectorInstanceId).toBe(hueId);
      await manager.disable(hueId);
      expect(registry.getById("new-light")).toBeUndefined();
      expect(registry.getById(foreign.id)).toBe(foreign);
    });

    it.each(["delete", "toggle"])("still applies %s across ordinary telemetry without reverting other fields", async type => {
      const owner = manager.getConnectorInstance(hueId)!;
      const finish = gate();
      vi.mocked(owner.execute).mockReturnValueOnce(finish.promise);
      const issued = manager.executeAction("dev-hue", { type, deviceId: "dev-hue", params: {} });
      registry.upsert({ deviceId: "dev-hue", deviceType: "light", integration: "hue", state: { brightness: 85 },
        topic: "connector/hue/dev-hue", timestamp: NOW + 500 });
      finish.release();
      expect(await issued).toMatchObject({ success: true });
      if (type === "delete") expect(registry.getById("dev-hue")).toBeUndefined();
      else expect(registry.getById("dev-hue")?.state).toMatchObject({ on: true, brightness: 85 });
    });

    it("returns a conflict for an earlier retry superseded by disable", async () => {
      const owner = manager.getConnectorInstance(hueId)!;
      const started = gate();
      const finish = gate();
      vi.mocked(owner.connect).mockImplementation(() => {
        started.release();
        return finish.promise;
      });
      const retry = request(app).post(`/api/connectors/${hueId}/retry`).set("Authorization", `Bearer ${adminToken()}`)
        .then(res => res.status);
      await started.promise;
      const disable = manager.disable(hueId);
      finish.release();
      await disable;
      expect(await retry).toBe(409);
    });
  });

  // Req 7.2 — authorized REST toggle reaches the connector for admin and a permitted user.
  it("routes an admin REST toggle through to the connector", async () => {
    const res = await request(app)
      .post("/api/devices/dev-hue/action")
      .set("Authorization", `Bearer ${adminToken()}`)
      .send({ type: "toggle" });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(executeCalls.hue.map((a) => a.type)).toContain("toggle");
  });

  it("routes a permitted non-admin REST toggle through to the connector", async () => {
    const res = await request(app)
      .post("/api/devices/dev-hue/action")
      .set("Authorization", `Bearer ${userToken()}`)
      .send({ type: "toggle" });
    expect(res.status).toBe(200);
    expect(res.body.success).toBe(true);
    expect(executeCalls.hue.map((a) => a.type)).toContain("toggle");
  });

  // Req 7.3 — a Hue brightness action (canonical 0–100) passes catalog validation and reaches the connector.
  it("passes a canonical 0–100 brightness action through validation to the connector", async () => {
    const res = await request(app)
      .post("/api/devices/dev-hue/action")
      .set("Authorization", `Bearer ${adminToken()}`)
      .send({ type: "brightness", params: { brightness: 50 } });
    expect(res.status).toBe(200);
    const call = executeCalls.hue.find((a) => a.type === "brightness");
    expect(call).toBeDefined();
    expect(call!.params.brightness).toBe(50);
  });

  // Req 7.4 — an explicit Kasa off reaches the connector.
  it("routes a Kasa off through to the connector", async () => {
    const res = await request(app)
      .post("/api/devices/dev-kasa/action")
      .set("Authorization", `Bearer ${adminToken()}`)
      .send({ type: "off" });
    expect(res.status).toBe(200);
    expect(executeCalls.kasa.map((a) => a.type)).toContain("off");
  });

  // Req 7.5 — an MQTT device action publishes through the injected MqttService.
  it("publishes an MQTT device command through the composition-injected MqttService", async () => {
    const res = await request(app)
      .post("/api/devices/dev-mqtt/action")
      .set("Authorization", `Bearer ${adminToken()}`)
      .send({ type: "command", params: { payload: { relay: "on" } } });
    expect(res.status).toBe(200);
    expect(mqtt.published.length).toBeGreaterThan(0);
    expect(mqtt.published[0].topic).toBe("dev-mqtt/set");
  });

  // Req 7.6 — an out-of-scope REST action is rejected before dispatch.
  it("rejects a non-admin REST action on an unexposed device with 403 and never dispatches", async () => {
    const res = await request(app)
      .post("/api/devices/dev-kasa/action")
      .set("Authorization", `Bearer ${userToken()}`)
      .send({ type: "off" });
    expect(res.status).toBe(403);
    expect(executeCalls.kasa.length).toBe(0);
  });

  // Req 7.8 — Hue color-temp and rename pass catalog validation and reach the connector.
  it("passes Hue color-temp and rename through catalog validation to the connector", async () => {
    const ct = await request(app)
      .post("/api/devices/dev-hue/action")
      .set("Authorization", `Bearer ${adminToken()}`)
      .send({ type: "color-temp", params: { ct: 300 } });
    expect(ct.status).toBe(200);

    const rn = await request(app)
      .post("/api/devices/dev-hue/action")
      .set("Authorization", `Bearer ${adminToken()}`)
      .send({ type: "rename", params: { name: "New Name" } });
    expect(rn.status).toBe(200);

    const types = executeCalls.hue.map((a) => a.type);
    expect(types).toContain("color-temp");
    expect(types).toContain("rename");
  });

  // rename/delete manage the device on the bridge and are admin-only, even for a
  // non-admin who can otherwise operate (interact) the light.
  it("rejects a non-admin rename with 403 and never reaches the connector", async () => {
    const res = await request(app)
      .post("/api/devices/dev-hue/action")
      .set("Authorization", `Bearer ${userToken()}`)
      .send({ type: "rename", params: { name: "Hijacked" } });
    expect(res.status).toBe(403);
    expect(executeCalls.hue.some((a) => a.type === "rename")).toBe(false);
  });

  // Req 7.7 — a scoped automation cannot act outside its device set (fabricated / out-of-scope id).
  describe("scoped automation cannot escape its device set", () => {
    it("dispatches an in-scope device action", async () => {
      const result = await commandService.execute(
        { type: "device_action", target: "dev-hue", params: { actionType: "toggle" } },
        automationSource("auto-scoped"),
      );
      expect(result.success).toBe(true);
      expect(executeCalls.hue.map((a) => a.type)).toContain("toggle");
    });

    it("refuses an out-of-scope device action before dispatch", async () => {
      const result = await commandService.execute(
        { type: "device_action", target: "dev-kasa", params: { actionType: "off" } },
        automationSource("auto-scoped"),
      );
      expect(result.success).toBe(false);
      expect(result.failureKind).toBe("unauthorized");
      expect(executeCalls.kasa.length).toBe(0);
    });
  });
});
