// frontend/src/lib/ws-client.test.ts — Unit tests for the WebSocket client

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

vi.mock("./env", () => ({ WS_URL: "ws://test.local:3001/ws" }));

// Token is controlled per-test via the hoisted holder.
const authMock = vi.hoisted(() => ({ token: null as string | null }));
vi.mock("../store/auth-store", () => ({
  useAuthStore: { getState: () => ({ accessToken: authMock.token }) },
}));

// Spy on data-store dispatch without pulling in the real store.
const dsMocks = vi.hoisted(() => ({ addRealtimeRecord: vi.fn(), removeCollection: vi.fn() }));
vi.mock("../store/data-store-store", () => ({
  useDataStoreStore: { getState: () => dsMocks },
}));

const configMocks = vi.hoisted(() => ({ handleRemoteLayoutRevision: vi.fn(), noteAutomation: vi.fn(), noteEventSubscription: vi.fn() }));
vi.mock("../store/dashboard-store", () => ({
  useDashboardStore: { getState: () => ({ handleRemoteLayoutRevision: configMocks.handleRemoteLayoutRevision }) },
}));
vi.mock("../store/configuration-invalidation-store", () => ({
  useConfigurationInvalidationStore: { getState: () => ({ noteAutomation: configMocks.noteAutomation, noteEventSubscription: configMocks.noteEventSubscription }) },
}));

import { connectWebSocket, disconnectWebSocket } from "./ws-client";
import { useDeviceStore, type Device } from "../store/device-store";
import { useCommandActivityStore } from "../store/command-activity-store";
import { useAutomationStateStore } from "../store/automation-state-store";
import { clearRememberedMutations, rememberLocalMutation } from "./mutation-id";

// ── Minimal WebSocket double ──────────────────────────────────────────────
class MockWebSocket {
  static OPEN = 1;
  static instances: MockWebSocket[] = [];
  url: string;
  readyState = 0;
  onopen: (() => void) | null = null;
  onmessage: ((e: { data: string }) => void) | null = null;
  onclose: (() => void) | null = null;
  onerror: (() => void) | null = null;
  close = vi.fn(() => { this.readyState = 3; });
  send = vi.fn();

  constructor(url: string) {
    this.url = url;
    MockWebSocket.instances.push(this);
  }

  open() { this.readyState = 1; this.onopen?.(); }
  message(obj: unknown) { this.onmessage?.({ data: JSON.stringify(obj) }); }
  raw(data: string) { this.onmessage?.({ data }); }
  fireClose() { this.readyState = 3; this.onclose?.(); }
}

const latest = () => MockWebSocket.instances[MockWebSocket.instances.length - 1];

function device(id: string): Device {
  return { id, name: id, type: "sensor", capabilities: [], state: {}, integration: "mqtt", lastSeen: 0 };
}

describe("ws-client", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    authMock.token = "test-token";
    MockWebSocket.instances = [];
    dsMocks.addRealtimeRecord.mockReset();
    dsMocks.removeCollection.mockReset();
    configMocks.handleRemoteLayoutRevision.mockReset();
    configMocks.noteAutomation.mockReset();
    configMocks.noteEventSubscription.mockReset();
    clearRememberedMutations();
    (globalThis as unknown as { WebSocket: unknown }).WebSocket = MockWebSocket;
    useDeviceStore.setState({ devices: {}, wsConnected: false, mqttMessages: [], automationEvents: [], deviceHistory: {} });
    useAutomationStateStore.setState({ stateByRule: {} });
    useCommandActivityStore.setState({ activityByRule: {} });
  });

  afterEach(() => {
    disconnectWebSocket();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  it("updates only the report timeout and reconciles it with the next socket snapshot", () => {
    connectWebSocket();
    const first = latest();
    first.open();
    const tank = { ...device("tank"), state: { value: 21 }, lastSeen: 130, lastReportAt: 110,
      stateProvenance: { value: { origin: "mqtt", receivedAt: 110 } } };
    first.message({ type: "snapshot", data: { tank } });
    const read = () => useDeviceStore.getState().devices.tank;
    const reading = read().state;
    const change = (reportTimeoutSeconds: unknown, deviceId = "tank") => ({
      type: "device-reporting-changed", data: { deviceId, reportTimeoutSeconds },
    });
    first.message(change(30));
    expect(read()).toEqual({ ...tank, reportTimeoutSeconds: 30 });
    expect(read().state).toBe(reading);
    first.message(change(90, "unknown"));
    for (const invalid of [undefined, false, 0, "20", 1.5, 31_536_001]) first.message(change(invalid));
    expect(Object.keys(useDeviceStore.getState().devices)).toEqual(["tank"]);
    expect(read().reportTimeoutSeconds).toBe(30);
    first.message({ type: "state-change", data: { deviceId: "tank", state: { value: 23 }, lastReportAt: 170 } });
    expect(read().reportTimeoutSeconds).toBe(30);
    first.message(change(null));
    expect(read()).not.toHaveProperty("reportTimeoutSeconds");
    expect(read().lastReportAt).toBe(170);
    expect(useDeviceStore.getState().deviceHistory.tank).toEqual([23]);

    first.fireClose();
    vi.advanceTimersByTime(3000);
    latest().open();
    latest().message({ type: "snapshot", data: { tank: { ...tank, reportTimeoutSeconds: 60 } } });
    first.message(change(90));
    expect(read()).toEqual({ ...tank, reportTimeoutSeconds: 60 });
  });

  it("does not connect when no token is present", () => {
    authMock.token = null;
    connectWebSocket();
    expect(MockWebSocket.instances).toHaveLength(0);
  });

  it("connects to WS_URL without a query-string token", () => {
    connectWebSocket();
    expect(latest().url).toBe("ws://test.local:3001/ws");
  });

  it("sends auth as first message on open", () => {
    const sendSpy = vi.fn();
    connectWebSocket();
    latest().send = sendSpy;
    latest().open();
    expect(sendSpy).toHaveBeenCalledWith(JSON.stringify({ type: "auth", token: "test-token" }));
  });

  it("marks the device store connected on open", () => {
    connectWebSocket();
    latest().open();
    expect(useDeviceStore.getState().wsConnected).toBe(true);
  });

  it("waits for the current snapshot and ignores late HTTP and old socket results", () => {
    connectWebSocket();
    const old = latest();
    old.open();
    const cached = { north: device("north") };
    const store = useDeviceStore.getState;
    const initialVersion = store().snapshotVersion;
    store().setDevices(cached, { initialVersion });
    expect(store().devices).toEqual(cached);
    old.message({ type: "snapshot", data: cached });
    expect(store().snapshotReady).toBe(true);
    old.fireClose();
    vi.advanceTimersByTime(3000);
    latest().open();
    expect(store().wsConnected).toBe(true);
    expect(store().snapshotReady).toBe(false);
    old.message({ type: "snapshot", data: cached });
    expect(store().snapshotReady).toBe(false);
    latest().message({ type: "snapshot", data: {} });
    store().setDevices(cached, { initialVersion });
    expect(store().devices).toEqual({});
    expect(store().snapshotReady).toBe(true);
    latest().fireClose();
    expect(store().snapshotReady).toBe(false);
    store().setDevices(cached, { initialVersion });
    expect(store().devices).toEqual({});
    disconnectWebSocket();
  });

  it("stops showing stale command activity when a connection ends and ignores late socket events", () => {
    const activity = () => useCommandActivityStore.getState().activityByRule;
    const message = {
      type: "command-lifecycle",
      data: {
        ruleId: "r1", commandId: "old", targetDeviceId: "pump", actionType: "start",
        effectiveTier: "observed", state: "ACKNOWLEDGED", timestamp: 1000, terminal: false,
      },
    };
    connectWebSocket();
    const old = latest();
    old.open();
    old.message(message);
    expect(activity().r1?.[0]?.lifecycleState).toBe("ACKNOWLEDGED");
    old.fireClose();
    expect(activity()).toEqual({});

    vi.advanceTimersByTime(3000);
    latest().open();
    latest().message({ ...message, data: { ...message.data, commandId: "new" } });
    old.message(message);
    old.fireClose();
    expect(activity().r1?.map((command) => command.commandId)).toEqual(["new"]);
    disconnectWebSocket();
    expect(activity()).toEqual({});
  });

  it("applies a snapshot message to the device store", () => {
    connectWebSocket();
    latest().message({ type: "snapshot", data: { "d-1": device("d-1") } });
    expect(Object.keys(useDeviceStore.getState().devices)).toEqual(["d-1"]);
  });

  it("updates an existing device and records numeric values for sparklines", () => {
    useDeviceStore.setState({ devices: { "d-1": device("d-1") } });
    connectWebSocket();
    latest().message({ type: "state-change", data: { deviceId: "d-1", state: { value: 42 } } });

    expect(useDeviceStore.getState().devices["d-1"].state).toEqual({ value: 42 });
    expect(useDeviceStore.getState().deviceHistory["d-1"]).toEqual([42]);
  });

  it("keeps the shown reading and its server timestamp together on every update", () => {
    connectWebSocket();
    latest().message({ type: "snapshot", data: { tank: { ...device("tank"), lastSeen: 100 } } });
    for (const [timestamp, value] of [[200, 29], [300, 30]]) {
      latest().message({ type: "state-change", data: { deviceId: "tank", state: { value }, timestamp } });
      expect(useDeviceStore.getState().devices.tank).toMatchObject({ lastSeen: timestamp, state: { value } });
    }
    latest().message({ type: "state-change", data: { deviceId: "tank", state: { unit: "%" } } });
    expect(useDeviceStore.getState().devices.tank).toMatchObject({ lastSeen: 300, state: { value: 30, unit: "%" } });
  });

  it("shows a renamed remote sensor with its new reading, keeping its owner and history", () => {
    connectWebSocket();
    const tank = { ...device("tank"), integration: "aeolus-remote", connectorInstanceId: "site", name: "North" };
    latest().message({ type: "snapshot", data: { tank } });
    latest().message({ type: "state-change", data: { deviceId: "tank", state: { value: 42 }, timestamp: 100 } });
    latest().message({ type: "state-change", data: {
      deviceId: "tank", name: "South", state: { value: 11 }, timestamp: 200,
    } });
    expect(useDeviceStore.getState().devices.tank).toMatchObject({
      id: "tank", connectorInstanceId: "site", name: "South", state: { value: 11 }, lastSeen: 200,
    });
    expect(useDeviceStore.getState().deviceHistory.tank).toEqual([42, 11]);
  });

  it("replaces provenance with the complete server map on discovery, update and reconnect", () => {
    connectWebSocket();
    const first = latest();
    first.open();
    const reading = () => useDeviceStore.getState().devices.cabin;
    const temperature = { origin: "connector", sourceAt: 100, receivedAt: 110 };
    const cabin = { ...device("cabin"), integration: "hue", lastReportAt: 110,
      state: { temperature: 24 }, stateProvenance: { temperature } };
    first.message({ type: "state-change", data: { deviceId: "cabin", device: cabin, state: cabin.state } });
    expect(reading()).toEqual(cabin);

    const preview = { temperature, fan: { origin: "optimistic", receivedAt: 120 } };
    first.message({ type: "state-change", data: {
      deviceId: "cabin", timestamp: 120, lastReportAt: 110, state: { temperature: 24, fan: true }, stateProvenance: preview,
    } });
    expect(reading()).toMatchObject({ lastSeen: 120, lastReportAt: 110, stateProvenance: preview });
    first.fireClose();
    vi.advanceTimersByTime(3000);
    latest().open();
    latest().message({ type: "snapshot", data: { cabin } });
    expect(reading()).toEqual(cabin);

    latest().message({ type: "state-change", data: {
      deviceId: "cabin", state: { temperature: 23 }, timestamp: 130, lastReportAt: 130, stateProvenance: {},
    } });
    expect(reading().stateProvenance).toEqual({});
    expect(reading().lastReportAt).toBe(130);
    latest().message({ type: "state-change", data: { deviceId: "cabin", state: { temperature: 22 } } });
    expect(reading().lastReportAt).toBeUndefined();
    expect(reading().stateProvenance).toBeUndefined();
  });

  it("adds a brand-new device from a state-change carrying the device", () => {
    connectWebSocket();
    latest().message({ type: "state-change", data: { deviceId: "d-9", device: device("d-9"), state: {} } });
    expect(useDeviceStore.getState().devices["d-9"]).toBeDefined();
  });

  it("routes mqtt-message and automation-fired into their buffers", () => {
    connectWebSocket();
    latest().message({ type: "mqtt-message", data: { topic: "t", payload: "p", timestamp: 1 } });
    latest().message({ type: "automation-fired", data: { ruleId: "r", ruleName: "n", topic: "t", deviceId: "d", timestamp: 1 } });
    expect(useDeviceStore.getState().mqttMessages).toHaveLength(1);
    expect(useDeviceStore.getState().automationEvents).toHaveLength(1);
  });

  it("shows one warning only for explicit write failures on scoped completions", () => {
    connectWebSocket();
    const socket = latest();
    socket.open();
    socket.message({ type: "automation-completed", data: { result: { success: false } } });
    socket.message({ type: "automation-completed", data: { result: { dataWriteFailed: "true" } } });
    socket.message({ type: "automation-event", data: { result: { dataWriteFailed: true } } });
    expect(useDeviceStore.getState().dataWriteWarning).toBe(false);

    const event = { type: "automation-completed", data: { ruleId: "r", result: {
      success: true, dataWriteFailed: true, commandResults: [{ error: "private details" }],
    } } };
    socket.message(event);
    const warned = useDeviceStore.getState();
    expect(warned.dataWriteWarning).toBe(true);
    expect(JSON.stringify(warned)).not.toContain("private details");
    expect(warned.automationEvents).toEqual([]);
    socket.message(event);
    socket.message({ type: "automation-completed", data: { result: { success: true } } });
    expect(useDeviceStore.getState()).toBe(warned);

    socket.fireClose();
    expect(useDeviceStore.getState().dataWriteWarning).toBe(true);
    disconnectWebSocket();
    socket.message(event);
    expect(useDeviceStore.getState().dataWriteWarning).toBe(false);
  });

  it("routes automation-state into the automation-state store", () => {
    connectWebSocket();
    latest().message({ type: "automation-state", data: { ruleId: "r1", key: "count", value: 3 } });
    expect(useAutomationStateStore.getState().stateByRule.r1).toEqual({ count: 3 });
  });

  it("distinguishes explicit deletion from null and values containing a deleted field", () => {
    connectWebSocket();
    const send = (data: object) => latest().message({ type: "automation-state", data: { ruleId: "r1", ...data } });
    send({ key: "pump", value: true });
    send({ key: "metadata", value: { deleted: true } });
    send({ key: "pump", deleted: true });
    expect(useAutomationStateStore.getState().stateByRule.r1).toStrictEqual({ metadata: { deleted: true } });
    send({ key: "pump", value: null });
    expect(useAutomationStateStore.getState().stateByRule.r1).toStrictEqual({ metadata: { deleted: true }, pump: null });
  });

  it("ignores incomplete or contradictory state messages without changing the cache", () => {
    connectWebSocket();
    const target = { ruleId: "r1", key: "pump" };
    latest().message({ type: "automation-state", data: { ...target, value: false } });
    const before = useAutomationStateStore.getState();
    for (const data of [
      null, target, { ruleId: "r1", deleted: true }, { key: "pump", value: true },
      { ...target, ruleId: " ", value: 1 }, { ...target, key: 42, value: true },
      { ...target, deleted: true, value: null }, { ...target, deleted: "true", value: 1 },
    ]) latest().message({ type: "automation-state", data });
    expect(useAutomationStateStore.getState()).toBe(before);
    expect(before.stateByRule.r1).toStrictEqual({ pump: false });
  });

  it("dispatches data-store messages to the data-store store", () => {
    connectWebSocket();
    latest().message({ type: "data-store-write", data: { collection: "c", record: { id: 1 } } });
    latest().message({ type: "data-store-collection-deleted", data: { collection: "c" } });
    expect(dsMocks.addRealtimeRecord).toHaveBeenCalledWith("c", { id: 1 });
    expect(dsMocks.removeCollection).toHaveBeenCalledWith("c");
  });

  it("routes remote configuration invalidations and ignores this browser's own mutation echo", () => {
    connectWebSocket();
    latest().message({ type: "configuration-invalidated", data: { resource: "layout", revision: 4, mutationId: "remote-layout" } });
    latest().message({ type: "configuration-invalidated", data: { resource: "automation", id: "r2", revision: 7, mutationId: "remote-rule" } });
    expect(configMocks.handleRemoteLayoutRevision).toHaveBeenCalledWith(4);
    // The mutation id is forwarded rather than resolved here: the store records it
    // so an editor can tell a remote change from the echo of its own save.
    expect(configMocks.noteAutomation).toHaveBeenCalledWith({
      id: "r2", revision: 7, deleted: false, mutationId: "remote-rule",
    });

    rememberLocalMutation("mine");
    latest().message({ type: "configuration-invalidated", data: { resource: "layout", revision: 5, mutationId: "mine" } });
    expect(configMocks.handleRemoteLayoutRevision).toHaveBeenCalledTimes(1);

    // A mutation id suppresses exactly one expected echo. Reusing an observed id
    // later must not make a genuinely remote change disappear.
    latest().message({ type: "configuration-invalidated", data: { resource: "layout", revision: 6, mutationId: "mine" } });
    expect(configMocks.handleRemoteLayoutRevision).toHaveBeenLastCalledWith(6);
  });

  it("routes another browser's event subscription change, and ignores this browser's own", () => {
    connectWebSocket();
    latest().message({ type: "configuration-invalidated", data: { resource: "event-subscription", id: "s1", automationId: "consumer", revision: 3, mutationId: "remote" } });
    expect(configMocks.noteEventSubscription).toHaveBeenCalledWith({ automationId: "consumer", subscriptionId: "s1", revision: 3 });
    rememberLocalMutation("mine");
    latest().message({ type: "configuration-invalidated", data: { resource: "event-subscription", id: "s1", automationId: "consumer", revision: 4, mutationId: "mine" } });
    expect(configMocks.noteEventSubscription).toHaveBeenCalledTimes(1);
    // Without an automation id there is nothing to refresh.
    latest().message({ type: "configuration-invalidated", data: { resource: "event-subscription", id: "s1", revision: 5 } });
    latest().message({ type: "configuration-invalidated", data: { resource: "event-subscription", automationId: "consumer", revision: "x" } });
    expect(configMocks.noteEventSubscription).toHaveBeenLastCalledWith({ automationId: "consumer", subscriptionId: null, revision: null });
    expect(configMocks.noteEventSubscription).toHaveBeenCalledTimes(2);
  });

  it("ignores malformed messages without throwing", () => {
    connectWebSocket();
    expect(() => latest().raw("not json{")).not.toThrow();
  });

  it("marks disconnected and reconnects after the delay on close", () => {
    connectWebSocket();
    latest().open();
    expect(MockWebSocket.instances).toHaveLength(1);

    latest().fireClose();
    expect(useDeviceStore.getState().wsConnected).toBe(false);

    vi.advanceTimersByTime(3000);
    expect(MockWebSocket.instances).toHaveLength(2); // reconnected
  });

  it("disconnectWebSocket cancels a pending reconnect", () => {
    connectWebSocket();
    latest().fireClose(); // schedules reconnect
    disconnectWebSocket();
    vi.advanceTimersByTime(5000);
    expect(MockWebSocket.instances).toHaveLength(1); // no reconnect happened
  });
});
