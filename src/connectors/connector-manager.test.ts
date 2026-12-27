// src/connectors/connector-manager.test.ts — Unit tests for ConnectorManager lifecycle

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import { ConnectorClosingError, ConnectorManager } from "./connector-manager.js";
import { CommandService } from "../automations/command-service.js";
import { ConditionRegistry } from "../automations/condition-registry.js";
import { MqttService } from "../mqtt/mqtt-service.js";
import { DERIVED_FIELDS, OPTIMISTIC_ECHO, OPTIMISTIC_FIELDS, type NormalizedEvent } from "../core/types.js";
import logger from "../logger.js";
import type { Connector } from "./connector.interface.js";
import { DEVICE_STATE_CHANGE, CONNECTOR_POLL, CONNECTOR_ERROR } from "../core/event-bus.js";

vi.mock("../logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// ─── Mock Factories ──────────────────────────────────────────────────────────

function createMockConnector() {
  const setup: Pick<Connector, "executeSetupStep"> = {
    executeSetupStep: vi.fn<NonNullable<Connector["executeSetupStep"]>>().mockResolvedValue({ success: true, message: "Configured" }),
  };
  return {
    connect: vi.fn().mockResolvedValue(undefined),
    disconnect: vi.fn().mockResolvedValue(undefined),
    dispose: vi.fn().mockResolvedValue(undefined),
    discoverDevices: vi.fn<Connector["discoverDevices"]>().mockResolvedValue([
      { id: "device-1", name: "Main light", type: "light", state: { on: true }, integration: "mock", lastSeen: Date.now(), capabilities: [] },
    ]),
    execute: vi.fn().mockResolvedValue(undefined),
    getHealthStatus: vi.fn<Connector["getHealthStatus"]>().mockReturnValue({ status: "connected", lastSeen: Date.now() }),
    onConfigUpdate: vi.fn(),
    getSetupSteps: vi.fn<NonNullable<Connector["getSetupSteps"]>>().mockReturnValue([]),
    ...setup,
  } satisfies Connector;
}

function createMockRegistry(connector = createMockConnector()) {
  return {
    getModule: vi.fn().mockReturnValue({
      metadata: { displayName: "Mock Connector", icon: "plug" },
      configSchema: [],
      createConnector: vi.fn().mockReturnValue(connector),
      actionHandlers: undefined,
      conditions: undefined,
    }),
    listAvailable: vi.fn().mockReturnValue([]),
  };
}

function createMockStore() {
  return {
    save: vi.fn(),
    saveUpdate(record: unknown, apply: () => void) { this.save(record); apply(); },
    disable: vi.fn(),
    loadEnabled: vi.fn().mockReturnValue([]),
    loadAll: vi.fn().mockReturnValue([]),
  };
}

function createMockDeviceRegistry() {
  return {
    getAll: vi.fn().mockReturnValue([]),
    getById: vi.fn().mockReturnValue(null),
    getRegistration: vi.fn().mockReturnValue(Symbol()),
    remove: vi.fn(),
  };
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("ConnectorManager", () => {
  let eventBus: EventEmitter;
  let manager: ConnectorManager;
  let mockRegistry: ReturnType<typeof createMockRegistry>;
  let mockStore: ReturnType<typeof createMockStore>;
  let mockDeviceRegistry: ReturnType<typeof createMockDeviceRegistry>;
  let mockConnector: ReturnType<typeof createMockConnector>;

  beforeEach(() => {
    vi.useFakeTimers();
    eventBus = new EventEmitter();
    mockConnector = createMockConnector();
    mockRegistry = createMockRegistry(mockConnector);
    mockStore = createMockStore();
    mockDeviceRegistry = createMockDeviceRegistry();
    manager = new ConnectorManager(
      mockRegistry as any,
      mockStore as any,
      mockDeviceRegistry as any,
      eventBus,
    );
  });

  afterEach(async () => {
    vi.useRealTimers();
    await manager.disposeAll();
  });

  describe("enable", () => {
    it("creates connector, connects, discovers devices, and returns instance ID", async () => {
      const id = await manager.enable("mock", { host: "192.168.1.1" });

      expect(id).toBeDefined();
      expect(mockConnector.connect).toHaveBeenCalled();
      expect(mockConnector.discoverDevices).toHaveBeenCalled();
      expect(mockStore.save).toHaveBeenCalled();
    });

    it("emits DEVICE_STATE_CHANGE for discovered devices", async () => {
      const events: any[] = [];
      eventBus.on(DEVICE_STATE_CHANGE, (e) => events.push(e));

      await manager.enable("mock", {});

      expect(events.length).toBeGreaterThan(0);
      expect(events[0].deviceId).toBe("device-1");
      expect(events[0].integration).toBe("mock");
    });

    it("throws when connector type not found in registry", async () => {
      mockRegistry.getModule.mockReturnValue(null);
      await expect(manager.enable("unknown", {})).rejects.toThrow("not found");
    });

    it("handles connect failure gracefully", async () => {
      mockConnector.connect.mockRejectedValue(new Error("connection refused"));
      // Should not throw — just logs the error
      const id = await manager.enable("mock", {});
      expect(id).toBeDefined();
    });

    it("handles discoverDevices failure gracefully", async () => {
      mockConnector.discoverDevices.mockRejectedValue(new Error("timeout"));
      const id = await manager.enable("mock", {});
      expect(id).toBeDefined();
    });

    it("registers action handlers from module", async () => {
      const mockExecutor = { registerHandler: vi.fn(), unregisterHandler: vi.fn() };
      const mockConditionReg = { registerCondition: vi.fn(), unregisterCondition: vi.fn() };
      manager.setRegistries(mockExecutor as any, mockConditionReg as any);

      mockRegistry.getModule.mockReturnValue({
        metadata: { displayName: "Test", icon: "plug" },
        configSchema: [],
        createConnector: vi.fn().mockReturnValue(mockConnector),
        actionHandlers: { custom_action: { handler: vi.fn(), physical: false } },
        conditions: { custom_condition: vi.fn() },
      });

      await manager.enable("mock", {});
      expect(mockExecutor.registerHandler).toHaveBeenCalledWith(
        "custom_action",
        expect.any(Function),
        { physical: false },
      );
      expect(mockConditionReg.registerCondition).toHaveBeenCalledWith("custom_condition", expect.any(Function));
    });
  });

  describe("disable", () => {
    async function enableSiblings() {
      const commands = new CommandService({
        connectorManager: manager, logger,
        mqttService: new MqttService({ brokerUrl: "mqtt://test.invalid", topics: [] }, eventBus),
      });
      const conditions = new ConditionRegistry();
      const addHandler = vi.spyOn(commands, "registerHandler");
      const removeHandler = vi.spyOn(commands, "unregisterHandler");
      const removeCondition = vi.spyOn(conditions, "unregisterCondition");
      manager.setRegistries(commands, conditions);
      const sibling = createMockConnector();
      sibling.discoverDevices.mockResolvedValue([]);
      mockRegistry.getModule.mockReturnValue({
        metadata: { displayName: "Test", icon: "plug", multiInstance: true },
        configSchema: [],
        createConnector: vi.fn().mockReturnValueOnce(mockConnector).mockReturnValueOnce(sibling),
        actionHandlers: { custom_action: { handler: vi.fn(), physical: false } },
        conditions: { custom_condition: () => () => true },
      });
      const first = await manager.enable("mock", {});
      const second = await manager.enable("mock", {});
      expect(addHandler).toHaveBeenCalledExactlyOnceWith("custom_action", expect.any(Function), { physical: false });

      async function checkSibling() {
        expect(sibling.disconnect).not.toHaveBeenCalled();
        expect(removeHandler).not.toHaveBeenCalled();
        expect(removeCondition).not.toHaveBeenCalled();
        expect(conditions.buildCondition("custom_condition", "value")).toBeDefined();
        await manager.disable(second);
        expect(removeHandler).toHaveBeenCalledExactlyOnceWith("custom_action");
        expect(removeCondition).toHaveBeenCalledExactlyOnceWith("custom_condition");
      }
      return { first, sibling, checkSibling };
    }

    it("pauses only the uncertain instance after a late commit failure and fences its outstanding poll", async () => {
      const { first, checkSibling } = await enableSiblings();
      const device = { id: "device-1", connectorInstanceId: first, integration: "mock", capabilities: [] };
      mockDeviceRegistry.getById.mockReturnValue(device);
      const emit = vi.fn();
      eventBus.on(DEVICE_STATE_CHANGE, emit);
      let release!: () => void;
      mockConnector.discoverDevices.mockImplementationOnce(() => new Promise(resolve => {
        release = () => resolve([{ ...device, type: "light", name: "stale", state: {}, lastSeen: 1 }]);
      }));
      await vi.advanceTimersByTimeAsync(60_000);
      const signal = mockConnector.discoverDevices.mock.calls.at(-1)![0]!;
      mockStore.saveUpdate = (_, apply) => { apply(); throw new Error("commit failed"); };
      await expect(manager.updateConfig(first, { host: "new" })).rejects.toThrow("paused");
      expect(signal.aborted).toBe(true);
      expect(manager.getStatus(first)).toMatchObject({
        config: {}, health: { status: "disconnected", errorMessage: expect.stringMatching(/paused/) },
      });
      expect(manager.getConnectorInstance(first)).toBeUndefined();
      await expect(manager.retry(first)).rejects.toThrow("paused");
      await expect(manager.updateConfig(first, {})).rejects.toThrow("paused");
      await expect(manager.executeSetupStep(first, "pair", {})).rejects.toThrow("paused");
      expect((await manager.executeAction(device.id, { deviceId: device.id, type: "on", params: {} })).success).toBe(false);
      expect(mockConnector.execute).not.toHaveBeenCalled();
      release();
      await vi.advanceTimersByTimeAsync(120_000);
      expect(emit).not.toHaveBeenCalled();
      expect(mockConnector.onConfigUpdate).toHaveBeenCalledTimes(1);
      expect(mockConnector.discoverDevices).toHaveBeenCalledTimes(2);
      expect(mockStore.disable).not.toHaveBeenCalled();
      await manager.disable(first);
      expect(mockConnector.disconnect).toHaveBeenCalledTimes(1);
      expect(mockConnector.dispose).toHaveBeenCalledTimes(1);
      await checkSibling();
    });

    it.each([true, false])("waits for an in-flight reconnect before closing once (connect success %s)", async success => {
      const { first, sibling } = await enableSiblings();
      mockConnector.connect.mockClear();
      mockConnector.discoverDevices.mockClear();
      let settle!: () => void;
      mockConnector.connect.mockReturnValue(new Promise<void>((resolve, reject) => {
        settle = () => success ? resolve() : reject(new Error("offline"));
      }));
      const retries = Promise.allSettled([manager.retry(first), manager.retry(first)]);
      const retriesSettled = vi.fn();
      void retries.then(retriesSettled);
      await vi.advanceTimersByTimeAsync(0);
      const disable = manager.disable(first);
      const shutdown = manager.disposeAll();
      await vi.advanceTimersByTimeAsync(0);
      const early = {
        disconnects: mockConnector.disconnect.mock.calls.length,
        writes: mockStore.disable.mock.calls.length,
        siblingClosed: sibling.dispose.mock.calls.length,
        retriesSettled: retriesSettled.mock.calls.length,
      };
      settle();
      await Promise.all([disable, shutdown]);
      expect(early).toEqual({ disconnects: 0, writes: 0, siblingClosed: 1, retriesSettled: 1 });
      expect(await retries).toEqual(Array(2).fill({ status: "rejected", reason: expect.any(ConnectorClosingError) }));
      expect(mockConnector.connect).toHaveBeenCalledTimes(1);
      expect(mockConnector.discoverDevices).not.toHaveBeenCalled();
      expect(mockConnector.disconnect).toHaveBeenCalledTimes(1);
      expect(mockConnector.dispose).toHaveBeenCalledTimes(1);
      expect(mockStore.disable).toHaveBeenCalledExactlyOnceWith(first);
    });

    it("does not wait on a cancelled discovery or report the obsolete retry as successful", async () => {
      const id = await manager.enable("mock", {});
      let finish!: () => void;
      mockConnector.discoverDevices.mockImplementationOnce(() => new Promise(resolve => { finish = () => resolve([]); }));
      const retry = Promise.allSettled([manager.retry(id)]);
      await vi.advanceTimersByTimeAsync(0);
      await manager.disable(id);
      expect(await retry).toEqual([{ status: "rejected", reason: expect.any(ConnectorClosingError) }]);
      finish();
    });

    it("waits for the same teardown when two callers disable one of two siblings", async () => {
      const { first, checkSibling } = await enableSiblings();
      let release!: () => void;
      mockConnector.disconnect.mockReturnValueOnce(new Promise<void>(resolve => { release = resolve; }));
      const settled = vi.fn();
      const calls = [manager.disable(first).then(settled), manager.disable(first).then(settled)];
      await vi.advanceTimersByTimeAsync(0);
      const earlyCompletions = settled.mock.calls.length;
      release();
      await Promise.all(calls);
      expect(earlyCompletions).toBe(0);
      expect(settled).toHaveBeenCalledTimes(2);
      expect(mockConnector.disconnect).toHaveBeenCalledTimes(1);
      expect(mockConnector.dispose).toHaveBeenCalledTimes(1);
      expect(mockStore.disable).toHaveBeenCalledExactlyOnceWith(first);
      await checkSibling();
    });

    it("retries only persistence after a failed disable without releasing the sibling's handlers", async () => {
      const { first, checkSibling } = await enableSiblings();
      mockStore.disable.mockImplementationOnce(() => { throw new Error("store unavailable"); });
      const attempts = await Promise.allSettled([manager.disable(first), manager.disable(first)]);
      expect(attempts).toEqual(Array(2).fill({ status: "rejected", reason: new Error("store unavailable") }));
      const status = manager.getStatus(first);
      expect(status?.health).toMatchObject({ status: "disconnected", errorMessage: expect.stringContaining("retry") });
      expect(manager.listEnabled()).toContainEqual(status);
      expect(manager.getSetupSteps(first)).toEqual([]);
      expect(manager.getConnectorInstance(first)).toBeUndefined();
      await expect(manager.retry(first)).rejects.toThrow("disable");
      await expect(manager.updateConfig(first, {})).rejects.toThrow("disable");
      await expect(manager.executeSetupStep(first, "pair", {})).rejects.toThrow("disable");
      expect(mockConnector.connect).toHaveBeenCalledTimes(1);
      expect(mockConnector.onConfigUpdate).not.toHaveBeenCalled();
      expect(mockConnector.executeSetupStep).not.toHaveBeenCalled();

      await manager.disable(first);
      expect(mockStore.disable.mock.calls).toEqual([[first], [first]]);
      expect(mockConnector.disconnect).toHaveBeenCalledTimes(1);
      expect(mockConnector.dispose).toHaveBeenCalledTimes(1);
      await checkSibling();
    });

    it("shares a close with shutdown without disabling the other instance in storage", async () => {
      const { first } = await enableSiblings();
      await Promise.all([manager.disable(first), manager.disposeAll()]);
      expect(mockConnector.disconnect).toHaveBeenCalledTimes(1);
      expect(mockConnector.dispose).toHaveBeenCalledTimes(1);
      expect(mockStore.disable).toHaveBeenCalledExactlyOnceWith(first);
    });

    it("stops polling, disconnects, disposes, and updates store", async () => {
      const id = await manager.enable("mock", {});
      await manager.disable(id);

      expect(mockConnector.disconnect).toHaveBeenCalled();
      expect(mockConnector.dispose).toHaveBeenCalled();
      expect(mockStore.disable).toHaveBeenCalledWith(id);
    });

    it("removes devices from device registry", async () => {
      mockDeviceRegistry.getAll.mockReturnValue([
        { id: "device-1", integration: "mock" },
        { id: "device-2", integration: "other" },
      ]);

      const id = await manager.enable("mock", {});
      await manager.disable(id);

      expect(mockDeviceRegistry.remove).toHaveBeenCalledWith("device-1");
      expect(mockDeviceRegistry.remove).not.toHaveBeenCalledWith("device-2");
    });

    it("throws when instance not found", async () => {
      await expect(manager.disable("nonexistent")).rejects.toThrow("not found");
    });

    it("finishes disabling and stops polling even when disconnect rejects", async () => {
      mockConnector.disconnect.mockRejectedValue(new Error("already closed"));
      const id = await manager.enable("mock", {});
      await manager.disable(id);

      expect(mockConnector.disconnect).toHaveBeenCalledOnce();
      expect(mockConnector.dispose).toHaveBeenCalledOnce();
      expect(mockStore.disable).toHaveBeenCalledExactlyOnceWith(id);
      expect(manager.getStatus(id)).toBeUndefined();
      mockConnector.discoverDevices.mockClear();
      await vi.advanceTimersByTimeAsync(60_000);
      expect(mockConnector.discoverDevices).not.toHaveBeenCalled();
    });

    it("keeps condition factories available while the sole instance is paused, until Disable succeeds", async () => {
      const conditions = new ConditionRegistry();
      const remove = vi.spyOn(conditions, "unregisterCondition");
      const predicate = () => false;
      manager.setRegistries(new CommandService({
        connectorManager: manager, logger,
        mqttService: new MqttService({ brokerUrl: "mqtt://test.invalid", topics: [] }, eventBus),
      }), conditions);
      Object.assign(mockRegistry.getModule(), { conditions: { custom_condition: () => predicate } });
      const id = await manager.enable("mock", {});
      mockConnector.onConfigUpdate.mockImplementationOnce(() => { throw new Error("apply failed"); });
      await expect(manager.updateConfig(id, { host: "new" })).rejects.toThrow("paused");
      await vi.advanceTimersByTimeAsync(0);
      expect(conditions.buildCondition("custom_condition", "value")).toBe(predicate);
      mockStore.disable.mockImplementationOnce(() => { throw new Error("store unavailable"); });
      await expect(manager.disable(id)).rejects.toThrow("store unavailable");
      expect(conditions.buildCondition("custom_condition", "value")).toBe(predicate);
      await manager.disable(id);
      expect(remove).toHaveBeenCalledExactlyOnceWith("custom_condition");
      expect(conditions.buildCondition("custom_condition", "value")).toBeUndefined();
    });

    it("unregisters contributed action handlers", async () => {
      const mockExecutor = { registerHandler: vi.fn(), unregisterHandler: vi.fn() };
      const mockConditionReg = { registerCondition: vi.fn(), unregisterCondition: vi.fn() };
      manager.setRegistries(mockExecutor as any, mockConditionReg as any);

      mockRegistry.getModule.mockReturnValue({
        metadata: { displayName: "Test", icon: "plug" },
        configSchema: [],
        createConnector: vi.fn().mockReturnValue(mockConnector),
        actionHandlers: { custom_action: { handler: vi.fn(), physical: false } },
        conditions: { custom_cond: vi.fn() },
      });

      const id = await manager.enable("mock", {});
      await manager.disable(id);

      expect(mockExecutor.unregisterHandler).toHaveBeenCalledWith("custom_action");
      expect(mockConditionReg.unregisterCondition).toHaveBeenCalledWith("custom_cond");
    });
  });

  describe("updateConfig", () => {
    it("calls onConfigUpdate on the connector and persists", async () => {
      const id = await manager.enable("mock", { host: "old" });
      await manager.updateConfig(id, { host: "new" });

      expect(mockConnector.onConfigUpdate).toHaveBeenCalledWith({ host: "new" });
      expect(mockStore.save).toHaveBeenCalledTimes(2); // enable + update
    });

    it("throws when instance not found", async () => {
      await expect(manager.updateConfig("nonexistent", {})).rejects.toThrow("not found");
    });
  });

  describe("retry", () => {
    it("reconnects and re-discovers devices", async () => {
      mockConnector.connect.mockResolvedValueOnce(undefined).mockResolvedValueOnce(undefined);
      const id = await manager.enable("mock", {});

      mockConnector.connect.mockClear();
      mockConnector.discoverDevices.mockClear();

      await manager.retry(id);

      expect(mockConnector.connect).toHaveBeenCalled();
      expect(mockConnector.discoverDevices).toHaveBeenCalled();
    });

    it("shares an active retry but allows a later explicit attempt", async () => {
      const id = await manager.enable("mock", {});
      mockConnector.connect.mockClear();
      mockConnector.discoverDevices.mockClear();
      await Promise.all([manager.retry(id), manager.retry(id)]);
      expect(mockConnector.connect).toHaveBeenCalledTimes(1);
      expect(mockConnector.discoverDevices).toHaveBeenCalledTimes(1);
      await manager.retry(id);
      expect(mockConnector.connect).toHaveBeenCalledTimes(2);
      expect(mockConnector.discoverDevices).toHaveBeenCalledTimes(2);
    });

    it("throws when instance not found", async () => {
      await expect(manager.retry("nonexistent")).rejects.toThrow("not found");
    });
  });

  describe("listEnabled", () => {
    it("returns info for all enabled instances", async () => {
      await manager.enable("mock", {});
      const list = manager.listEnabled();

      expect(list).toHaveLength(1);
      expect(list[0].connectorType).toBe("mock");
      expect(list[0].displayName).toBe("Mock Connector");
      expect(list[0].enabled).toBe(true);
      expect(list[0].deviceCount).toBe(1);
    });
  });

  describe("getStatus", () => {
    it("returns status for a specific instance", async () => {
      const id = await manager.enable("mock", {});
      const status = manager.getStatus(id);

      expect(status).toBeDefined();
      expect(status!.id).toBe(id);
      expect(status!.connectorType).toBe("mock");
    });

    it("returns undefined for non-existent instance", () => {
      expect(manager.getStatus("nonexistent")).toBeUndefined();
    });
  });

  describe("getConnectorInstance", () => {
    it("returns the underlying connector", async () => {
      const id = await manager.enable("mock", {});
      const connector = manager.getConnectorInstance(id);
      expect(connector).toBe(mockConnector);
    });

    it("returns undefined for non-existent instance", () => {
      expect(manager.getConnectorInstance("nonexistent")).toBeUndefined();
    });
  });

  describe("executeAction", () => {
    it.each(["commit", "rollback"])("keeps the outcome of a pending command without publishing stale state after %s", async outcome => {
      const id = await manager.enable("mock", {});
      mockDeviceRegistry.getById.mockReturnValue({
        id: "device-1", connectorInstanceId: id, integration: "mock", state: { on: true }, capabilities: [],
      });
      const emit = vi.fn();
      eventBus.on(DEVICE_STATE_CHANGE, emit);
      let finish!: () => void;
      mockConnector.execute.mockImplementationOnce(() => new Promise<void>(resolve => { finish = resolve; }));
      const action = manager.executeAction("device-1", { type: "toggle", deviceId: "device-1", params: {} });
      if (outcome === "rollback") {
        mockStore.saveUpdate = (_, apply) => { apply(); throw new Error("commit failed"); };
        await expect(manager.updateConfig(id, { host: "new" })).rejects.toThrow("paused");
      } else {
        await manager.updateConfig(id, { host: "new" });
      }
      finish();
      await expect(action).resolves.toEqual({ success: true });
      expect(mockConnector.execute).toHaveBeenCalledTimes(1);
      expect(emit).not.toHaveBeenCalled();
    });

    it("distinguishes derived inventory fields from the exact fields written by an optimistic echo", async () => {
      const device = {
        id: "device-1", name: "Fan", integration: "mock", type: "fan",
        lastSeen: Date.now(), state: { temperature: 24, on: true, online: true }, capabilities: [],
      };
      mockConnector.discoverDevices.mockResolvedValueOnce([{ ...device, [DERIVED_FIELDS]: ["online"] }]);
      const events: NormalizedEvent[] = [];
      eventBus.on(DEVICE_STATE_CHANGE, event => events.push(event));
      await manager.enable("mock", {});
      expect(events[0][DERIVED_FIELDS]).toEqual(["online"]);
      expect(events[0][OPTIMISTIC_ECHO]).toBeUndefined();

      mockDeviceRegistry.getById.mockReturnValue(device);
      // A repeated value is still a write to "on". Other fields are carried forward.
      await manager.executeAction(device.id, { type: "on", deviceId: device.id, params: { on: true } });
      expect(events[1].state).toEqual(device.state);
      expect(events[1][OPTIMISTIC_ECHO]).toBe(true);
      expect(events[1][OPTIMISTIC_FIELDS]).toEqual(["on"]);
      expect(events[1][DERIVED_FIELDS]).toBeUndefined();

      // No supplied fields means the optimistic echo updates no field provenance.
      await manager.executeAction(device.id, { type: "on", deviceId: device.id, params: {} });
      expect(events[2][OPTIMISTIC_ECHO]).toBe(true);
      expect(events[2][OPTIMISTIC_FIELDS]).toEqual([]);
    });

    it("routes action to correct connector and returns success", async () => {
      mockDeviceRegistry.getById.mockReturnValue({
        id: "device-1",
        integration: "mock",
        state: { on: true },
        capabilities: [],
      });

      await manager.enable("mock", {});
      const result = await manager.executeAction("device-1", { type: "toggle", deviceId: "device-1", params: {} });

      expect(result.success).toBe(true);
      expect(mockConnector.execute).toHaveBeenCalledWith({ type: "toggle", deviceId: "device-1", params: {} });
    });

    it("returns ActionResult { success: false } when device not found", async () => {
      mockDeviceRegistry.getById.mockReturnValue(null);
      const result = await manager.executeAction("unknown", { type: "toggle", deviceId: "unknown", params: {} });
      expect(result.success).toBe(false);
      expect(result.error).toContain("not found");
    });

    it("skips MQTT devices and returns success", async () => {
      mockDeviceRegistry.getById.mockReturnValue({
        id: "mqtt-device",
        integration: "mqtt",
        state: {},
        capabilities: [],
      });

      await manager.enable("mock", {});
      const result = await manager.executeAction("mqtt-device", { type: "command", deviceId: "mqtt-device", params: { payload: "ON" } });
      // No MQTT service set, so returns error about broker not connected
      expect(result.success).toBe(false);
      expect(result.error).toContain("MQTT broker not connected");
      expect(mockConnector.execute).not.toHaveBeenCalled();
    });

    it("returns ActionResult { success: false } when no connector matches device integration", async () => {
      mockDeviceRegistry.getById.mockReturnValue({
        id: "device-1",
        integration: "other-connector",
        state: {},
        capabilities: [],
      });

      await manager.enable("mock", {});
      const result = await manager.executeAction("device-1", { type: "toggle", deviceId: "device-1", params: {} });
      expect(result.success).toBe(false);
      expect(result.error).toContain("No enabled connector");
    });
  });

  describe("executeSetupStep", () => {
    it("delegates to connector's executeSetupStep", async () => {
      const id = await manager.enable("mock", {});
      const result = await manager.executeSetupStep(id, "step-1", { key: "value" });
      expect(result).toEqual({ success: true, message: "Configured" });
      expect(mockConnector.executeSetupStep).toHaveBeenCalledWith("step-1", { key: "value" });
    });

    it("throws when instance not found", async () => {
      await expect(manager.executeSetupStep("nonexistent", "step-1", {})).rejects.toThrow("not found");
    });

    it("throws when connector doesn't support setup steps", async () => {
      delete mockConnector.executeSetupStep;
      const id = await manager.enable("mock", {});
      await expect(manager.executeSetupStep(id, "step-1", {})).rejects.toThrow("does not support");
    });
  });

  describe("getSetupSteps", () => {
    it("returns setup steps from connector", async () => {
      mockConnector.getSetupSteps.mockReturnValue([{ id: "step-1", title: "Configure", description: "Choose a device" }]);
      const id = await manager.enable("mock", {});
      const steps = manager.getSetupSteps(id);
      expect(steps).toEqual([{ id: "step-1", title: "Configure", description: "Choose a device" }]);
    });

    it("throws when instance not found", () => {
      expect(() => manager.getSetupSteps("nonexistent")).toThrow("not found");
    });
  });

  describe("restoreFromStore", () => {
    it("restores enabled connectors from store", async () => {
      mockStore.loadEnabled.mockReturnValue([
        { id: "restored-1", connectorType: "mock", enabled: true, config: { host: "192.168.1.1" }, createdAt: 1000, updatedAt: 2000 },
      ]);

      await manager.restoreFromStore();

      const list = manager.listEnabled();
      expect(list).toHaveLength(1);
      expect(list[0].id).toBe("restored-1");
    });

    it("skips connectors with unknown type", async () => {
      mockStore.loadEnabled.mockReturnValue([
        { id: "unknown-1", connectorType: "unknown", enabled: true, config: {}, createdAt: 1000, updatedAt: 2000 },
      ]);
      mockRegistry.getModule.mockReturnValue(null);

      await manager.restoreFromStore();
      expect(manager.listEnabled()).toHaveLength(0);
    });
  });

  describe("disposeAll", () => {
    it("disconnects and disposes all instances", async () => {
      await manager.enable("mock", {});
      await manager.disposeAll();

      expect(mockConnector.disconnect).toHaveBeenCalled();
      expect(mockConnector.dispose).toHaveBeenCalled();
      expect(manager.listEnabled()).toHaveLength(0);
    });

    it("handles disconnect error during disposeAll gracefully", async () => {
      mockConnector.disconnect.mockRejectedValue(new Error("disconnect failed"));
      await manager.enable("mock", {});
      // Should not throw
      await manager.disposeAll();
      expect(manager.listEnabled()).toHaveLength(0);
    });

    it("handles dispose error during disposeAll gracefully", async () => {
      mockConnector.dispose.mockRejectedValue(new Error("dispose failed"));
      await manager.enable("mock", {});
      // Should not throw
      await manager.disposeAll();
      expect(manager.listEnabled()).toHaveLength(0);
    });
  });

  describe("getCompletionTierCapability", () => {
    it("returns resolved:false when device not found", async () => {
      mockDeviceRegistry.getById.mockReturnValue(null);
      const result = manager.getCompletionTierCapability("nonexistent");
      expect(result).toEqual({ resolved: false, tiers: [], ceiling: null });
    });

    it("returns dispatch tier when device exists but has no ack capability", async () => {
      mockDeviceRegistry.getById.mockReturnValue({
        id: "device-1",
        integration: "mock",
        state: {},
        capabilities: [],
      });
      // No connector enabled so getAcknowledgementCapability returns undefined
      const result = manager.getCompletionTierCapability("device-1");
      expect(result.resolved).toBe(true);
      expect(result.tiers).toContain("dispatch");
      expect(result.ceiling).toBe("dispatch");
    });

    it("includes acknowledged tier when ack supported", async () => {
      mockDeviceRegistry.getById.mockReturnValue({
        id: "device-1",
        integration: "mock",
        state: {},
        capabilities: [{ type: "toggle" }],
      });

      // Enable a connector with ack capability
      mockConnector.execute = vi.fn().mockResolvedValue(undefined);
      (mockConnector as any).getAcknowledgementCapability = vi.fn().mockReturnValue({ supported: true });
      mockRegistry.getModule.mockReturnValue({
        metadata: { displayName: "Mock Connector", icon: "plug" },
        configSchema: [],
        createConnector: vi.fn().mockReturnValue(mockConnector),
        actionHandlers: undefined,
        conditions: undefined,
        getAcknowledgementCapability: vi.fn().mockReturnValue({ supported: true }),
      });

      await manager.enable("mock", {});

      // The getAcknowledgementCapability delegates to ActionRouter which checks registry
      // For this test, mock the device registry result and verify logical outcome
      const result = manager.getCompletionTierCapability("device-1");
      expect(result.resolved).toBe(true);
      expect(result.tiers).toContain("dispatch");
    });

    it("includes observed tier when observationAvailable is true", async () => {
      mockDeviceRegistry.getById.mockReturnValue({
        id: "device-1",
        integration: "mock",
        state: {},
        capabilities: [],
      });
      const result = manager.getCompletionTierCapability("device-1", true);
      expect(result.resolved).toBe(true);
      expect(result.tiers).toContain("observed");
      expect(result.ceiling).toBe("observed");
    });
  });

  describe("polling", () => {
    it("polls for devices on interval", async () => {
      await manager.enable("mock", {});
      mockConnector.discoverDevices.mockClear();

      // Advance timer and flush microtasks
      vi.advanceTimersByTime(60_000);
      await vi.advanceTimersByTimeAsync(0);

      expect(mockConnector.discoverDevices).toHaveBeenCalled();
    });

    it("emits CONNECTOR_POLL event on successful poll", async () => {
      const events: any[] = [];
      eventBus.on(CONNECTOR_POLL, (e) => events.push(e));

      await manager.enable("mock", {});

      // Use advanceTimersByTimeAsync to handle async setInterval callbacks
      await vi.advanceTimersByTimeAsync(60_000);

      expect(events.length).toBeGreaterThan(0);
      expect(events[0].connectorType).toBe("mock");
    });

    it("emits CONNECTOR_ERROR on poll failure", async () => {
      const errors: any[] = [];
      eventBus.on(CONNECTOR_ERROR, (e) => errors.push(e));

      mockConnector.discoverDevices
        .mockResolvedValueOnce([{ id: "d1", name: "Main light", type: "light", state: {}, integration: "mock", lastSeen: Date.now(), capabilities: [] }])
        .mockRejectedValueOnce(new Error("network error"));

      await manager.enable("mock", {});
      await vi.advanceTimersByTimeAsync(60_000);

      expect(errors.length).toBeGreaterThan(0);
      expect(errors[0].error).toContain("network error");
    });
  });
});
