// src/mqtt/mqtt-service.test.ts — Unit tests for MqttService
// Requirements: 10.1, 10.2, 10.3, 10.4

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";
import { DEVICE_STATE_CHANGE, MQTT_RAW_MESSAGE, MQTT_CONNECTION_STATE, MQTT_MESSAGE_PUBLISHED } from "../core/event-bus.js";
import { PendingCommandTracker } from "../automations/pending-command-tracker.js";
import { RETAINED_REPLAY, type NormalizedEvent } from "../core/types.js";

// Mock logger
vi.mock("../logger.js", () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

// Create a mock MQTT client that behaves like an EventEmitter
function createMockMqttClientInstance() {
  const emitter = new EventEmitter();
  const mock = emitter as EventEmitter & {
    subscribe: ReturnType<typeof vi.fn>;
    publish: ReturnType<typeof vi.fn>;
    end: ReturnType<typeof vi.fn>;
    disconnecting?: boolean;
  };
  mock.subscribe = vi.fn((_topic: string, cb?: (err: Error | null) => void) => {
    if (cb) cb(null);
  });
  mock.publish = vi.fn((_topic: string, _payload: string, _opts: unknown, cb?: (err?: Error) => void) => {
    if (cb) cb();
  });
  mock.end = vi.fn((_force: boolean | undefined, cb?: () => void) => {
    if (cb) cb();
  });
  return mock;
}

// Mock the mqtt module
const mockConnect = vi.fn();
vi.mock("mqtt", () => ({
  default: { connect: (...args: unknown[]) => mockConnect(...args) },
  connect: (...args: unknown[]) => mockConnect(...args),
}));

import { MqttService, computeRetryDelay, redactBrokerUrl } from "./mqtt-service.js";

describe("redactBrokerUrl", () => {
  it("strips user:password userinfo from a broker URL", () => {
    expect(redactBrokerUrl("mqtt://user:secret@broker.local:1883")).toBe(
      "mqtt://***@broker.local:1883",
    );
  });

  it("strips a username-only userinfo", () => {
    expect(redactBrokerUrl("mqtts://alice@broker.local:8883")).toBe(
      "mqtts://***@broker.local:8883",
    );
  });

  it("leaves a URL without credentials unchanged", () => {
    expect(redactBrokerUrl("mqtt://broker.local:1883")).toBe("mqtt://broker.local:1883");
  });

  it("does not treat a path segment as userinfo", () => {
    expect(redactBrokerUrl("mqtt://broker.local:1883/topic@x")).toBe(
      "mqtt://broker.local:1883/topic@x",
    );
  });
});
import logger from "../logger.js";

describe("MqttService", () => {
  let eventBus: EventEmitter;
  let service: MqttService;
  let mockClient: ReturnType<typeof createMockMqttClientInstance>;

  beforeEach(() => {
    vi.useFakeTimers();
    eventBus = new EventEmitter();
    mockClient = createMockMqttClientInstance();
    mockConnect.mockReturnValue(mockClient);

    service = new MqttService(
      {
        brokerUrl: "mqtt://localhost:1883",
        topics: ["sensor/#", "light/#"],
        baseRetryDelayMs: 1000,
        maxBackoffMs: 30000,
      },
      eventBus,
    );
  });

  afterEach(async () => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  describe("message handling — emits DEVICE_STATE_CHANGE (Requirement 10.1)", () => {
    it("emits DEVICE_STATE_CHANGE with correct topic, deviceId, deviceType, and state for JSON payload", async () => {
      // Connect the service
      const connectPromise = service.connect();
      mockClient.emit("connect");
      await connectPromise;

      // Capture emitted events
      const events: NormalizedEvent[] = [];
      eventBus.on(DEVICE_STATE_CHANGE, (event: NormalizedEvent) => {
        events.push(event);
      });

      // Simulate receiving a message
      const messageHandler = mockClient.listeners("message")[0] as (topic: string, payload: Buffer) => void;
      messageHandler("sensor/temperature/living", Buffer.from('{"value": 22.5}'));

      expect(events).toHaveLength(1);
      expect(events[0].topic).toBe("sensor/temperature/living");
      expect(events[0].deviceId).toBe("sensor-temperature-living");
      expect(events[0].deviceType).toBe("sensor");
      expect(events[0].state).toEqual({ value: 22.5 });
    });

    it("emits DEVICE_STATE_CHANGE wrapping non-object JSON in { value: ... }", async () => {
      const connectPromise = service.connect();
      mockClient.emit("connect");
      await connectPromise;

      const events: NormalizedEvent[] = [];
      eventBus.on(DEVICE_STATE_CHANGE, (event: NormalizedEvent) => {
        events.push(event);
      });

      const messageHandler = mockClient.listeners("message")[0] as (topic: string, payload: Buffer) => void;
      messageHandler("light/kitchen", Buffer.from("42"));

      expect(events).toHaveLength(1);
      expect(events[0].state).toEqual({ value: 42 });
    });

    it("emits DEVICE_STATE_CHANGE with numeric payload parsed as number", async () => {
      const connectPromise = service.connect();
      mockClient.emit("connect");
      await connectPromise;

      const events: NormalizedEvent[] = [];
      eventBus.on(DEVICE_STATE_CHANGE, (event: NormalizedEvent) => {
        events.push(event);
      });

      const messageHandler = mockClient.listeners("message")[0] as (topic: string, payload: Buffer) => void;
      messageHandler("sensor/humidity", Buffer.from("65.3"));

      expect(events).toHaveLength(1);
      expect(events[0].state).toEqual({ value: 65.3 });
      expect(events[0].deviceId).toBe("sensor-humidity");
      expect(events[0].deviceType).toBe("sensor");
    });

    it("emits DEVICE_STATE_CHANGE with plain string payload wrapped in { value: ... }", async () => {
      const connectPromise = service.connect();
      mockClient.emit("connect");
      await connectPromise;

      const events: NormalizedEvent[] = [];
      eventBus.on(DEVICE_STATE_CHANGE, (event: NormalizedEvent) => {
        events.push(event);
      });

      const messageHandler = mockClient.listeners("message")[0] as (topic: string, payload: Buffer) => void;
      messageHandler("switch/garage", Buffer.from("ON"));

      expect(events).toHaveLength(1);
      expect(events[0].state).toEqual({ value: "ON" });
    });

    it("emits MQTT_RAW_MESSAGE for every received message", async () => {
      const connectPromise = service.connect();
      mockClient.emit("connect");
      await connectPromise;

      const rawEvents: unknown[] = [];
      eventBus.on(MQTT_RAW_MESSAGE, (event) => {
        rawEvents.push(event);
      });

      const messageHandler = mockClient.listeners("message")[0] as (topic: string, payload: Buffer) => void;
      messageHandler("sensor/temp", Buffer.from('{"temp": 20}'));

      expect(rawEvents).toHaveLength(1);
      expect((rawEvents[0] as { topic: string }).topic).toBe("sensor/temp");
    });
  });

  it("excludes configured control-plane topics from discovery while retaining raw inspection", async () => {
    const controlledService = new MqttService(
      {
        brokerUrl: "mqtt://localhost:1883",
        topics: ["#"],
        baseRetryDelayMs: 1000,
        maxBackoffMs: 30000,
        discoveryIgnoredTopicSuffixes: ["set", "heartbeat"],
      },
      eventBus,
    );
    const stateEvents: NormalizedEvent[] = [];
    const rawEvents: unknown[] = [];
    eventBus.on(DEVICE_STATE_CHANGE, (event: NormalizedEvent) => stateEvents.push(event));
    eventBus.on(MQTT_RAW_MESSAGE, (event) => rawEvents.push(event));

    const connectPromise = controlledService.connect();
    mockClient.emit("connect");
    await connectPromise;

    const messageHandler = mockClient.listeners("message")[0] as (topic: string, payload: Buffer) => void;
    messageHandler("pump/well/set", Buffer.from('{"running":true}'));

    expect(rawEvents).toHaveLength(1);
    expect(stateEvents).toHaveLength(0);
  });

  it("handles trailing-slash topics without false-positive discovery exclusion", async () => {
    const controlledService = new MqttService(
      {
        brokerUrl: "mqtt://localhost:1883",
        topics: ["#"],
        baseRetryDelayMs: 1000,
        maxBackoffMs: 30000,
        discoveryIgnoredTopicSuffixes: ["set", "heartbeat"],
      },
      eventBus,
    );
    const stateEvents: NormalizedEvent[] = [];
    eventBus.on(DEVICE_STATE_CHANGE, (event: NormalizedEvent) => stateEvents.push(event));

    const connectPromise = controlledService.connect();
    mockClient.emit("connect");
    await connectPromise;

    const messageHandler = mockClient.listeners("message")[0] as (topic: string, payload: Buffer) => void;
    // A trailing slash produces an empty final segment — .filter(Boolean) strips it,
    // so the effective leaf is "well" which is NOT in the ignore list. The topic
    // proceeds to normal discovery rather than being falsely excluded.
    messageHandler("pump/well/", Buffer.from('{"value":1}'));

    expect(stateEvents).toHaveLength(1);
    expect(stateEvents[0]?.deviceId).toBe("pump-well");
  });

  it("uses the registry's collision-safe MQTT identity in emitted events", async () => {
    const resolveMqttDeviceId = vi.fn().mockReturnValue("mqtt-a-b-c-deadbeefcafe");
    service.setDeviceRegistry({ resolveMqttDeviceId } as unknown as import("../core/device-registry.js").DeviceRegistry);

    const connectPromise = service.connect();
    mockClient.emit("connect");
    await connectPromise;

    const events: NormalizedEvent[] = [];
    eventBus.on(DEVICE_STATE_CHANGE, (event: NormalizedEvent) => events.push(event));
    const messageHandler = mockClient.listeners("message")[0] as (topic: string, payload: Buffer) => void;
    messageHandler("a-b/c", Buffer.from('{"value":2}'));

    expect(resolveMqttDeviceId).toHaveBeenCalledWith("a-b/c", "a-b-c");
    expect(events[0]?.deviceId).toBe("mqtt-a-b-c-deadbeefcafe");
  });

  describe("reconnection with exponential backoff (Requirement 10.2)", () => {
    it("attempts reconnection when connection is lost", async () => {
      const connectPromise = service.connect();
      mockClient.emit("connect");
      await connectPromise;

      // Simulate connection loss
      mockClient.emit("close");

      // Verify state changed
      expect(service.getConnectionState()).toBe("waiting_retry");
    });

    it("uses exponential backoff for reconnection delays", async () => {
      const connectPromise = service.connect();
      mockClient.emit("connect");
      await connectPromise;

      // Simulate connection loss
      mockClient.emit("close");

      // First attempt should be scheduled with baseRetryDelayMs (1000ms)
      expect(service.getConnectionState()).toBe("waiting_retry");

      // Create a new mock client for the reconnection attempt
      const mockClient2 = createMockMqttClientInstance();
      mockConnect.mockReturnValue(mockClient2);

      // Advance timer by 1000ms (first retry delay)
      await vi.advanceTimersByTimeAsync(1000);

      // The reconnection attempt should have been made
      expect(mockConnect).toHaveBeenCalledTimes(2);

      // Simulate second connection failure — this triggers the catch block
      // which calls startReconnectionLoop() again
      mockClient2.emit("error", new Error("Connection refused"));

      // Allow microtasks to settle (the catch block in startReconnectionLoop is async)
      await vi.advanceTimersByTimeAsync(0);

      // After the error is caught, startReconnectionLoop schedules the next attempt
      // with delay = 1000 * 2^1 = 2000ms
      expect(service.getConnectionState()).toBe("waiting_retry");

      const mockClient3 = createMockMqttClientInstance();
      mockConnect.mockReturnValue(mockClient3);

      // Advance by 2000ms (second backoff delay)
      await vi.advanceTimersByTimeAsync(2000);

      // Third connection attempt
      expect(mockConnect).toHaveBeenCalledTimes(3);
    });

    it("computeRetryDelay returns correct exponential values", () => {
      expect(computeRetryDelay(1, 1000, 30000)).toBe(1000);
      expect(computeRetryDelay(2, 1000, 30000)).toBe(2000);
      expect(computeRetryDelay(3, 1000, 30000)).toBe(4000);
      expect(computeRetryDelay(4, 1000, 30000)).toBe(8000);
      expect(computeRetryDelay(5, 1000, 30000)).toBe(16000);
      expect(computeRetryDelay(6, 1000, 30000)).toBe(30000); // capped at max
      expect(computeRetryDelay(7, 1000, 30000)).toBe(30000); // still capped
    });

    it("does not attempt reconnection on intentional disconnect", async () => {
      const connectPromise = service.connect();
      mockClient.emit("connect");
      await connectPromise;

      // Intentionally disconnect
      await service.disconnect();

      // Reset mock to track new calls
      mockConnect.mockClear();

      // Advance timers — no reconnection should happen
      await vi.advanceTimersByTimeAsync(60000);
      expect(mockConnect).not.toHaveBeenCalled();
    });
  });

  describe("connectWithRetry — initial-connection failure enters the reconnection loop", () => {
    it("honours a disconnect from the connecting event before opening the socket", async () => {
      eventBus.once(MQTT_CONNECTION_STATE, () => { void service.disconnect(); });
      const start = service.connectWithRetry();
      mockClient.emit("connect");
      await start;
      expect(mockConnect).not.toHaveBeenCalled();
      expect(service.getConnectionState()).toBe("disconnected");
    });

    it("does not subscribe a replacement client from the previous connected event", async () => {
      const replacement = createMockMqttClientInstance();
      const start = service.connectWithRetry();
      mockConnect.mockReturnValue(replacement);
      let next!: Promise<void>;
      eventBus.once(MQTT_CONNECTION_STATE, () => { next = service.connect(); });
      mockClient.emit("connect");
      await start;
      expect(replacement.subscribe).not.toHaveBeenCalled();
      replacement.emit("connect");
      await next;
      expect(replacement.subscribe).toHaveBeenCalledTimes(2);
      expect(mockClient.listenerCount("message")).toBe(0);
    });

    it("does not queue a retry after a waiting_retry listener disconnects", async () => {
      eventBus.on(MQTT_CONNECTION_STATE, ({ current }) => {
        if (current === "waiting_retry") void service.disconnect();
      });
      const start = service.connectWithRetry();
      mockClient.emit("close");
      await start;
      expect(service.getConnectionState()).toBe("disconnected");
      expect(vi.getTimerCount()).toBe(0);
    });

    it("reports a retry observer exception without losing the next attempt", async () => {
      const start = service.connectWithRetry();
      mockClient.emit("close");
      await start;
      const failure = new Error("retry observer failed");
      eventBus.on(MQTT_CONNECTION_STATE, ({ current }) => {
        if (current === "waiting_retry") throw failure;
      });
      const retry = createMockMqttClientInstance();
      mockConnect.mockReturnValue(retry);
      await vi.advanceTimersByTimeAsync(1000);
      retry.emit("close");
      await vi.advanceTimersByTimeAsync(0);
      expect(logger.error).toHaveBeenCalledWith({ err: failure }, "Unexpected MQTT retry failure");
      const next = createMockMqttClientInstance();
      mockConnect.mockReturnValue(next);
      await vi.advanceTimersByTimeAsync(2000);
      expect(mockConnect).toHaveBeenCalledTimes(3);
      next.emit("connect");
      expect(service.isConnected()).toBe(true);
    });

    it("retries exactly once after a close before the broker acknowledges the connection", async () => {
      let started = false;
      const start = service.connectWithRetry().then(() => { started = true; });
      mockClient.emit("close");
      mockClient.emit("close");
      await vi.advanceTimersByTimeAsync(0);
      expect(started).toBe(true);
      await start;
      expect(service.getConnectionState()).toBe("waiting_retry");
      expect(mockClient.listenerCount("connect")).toBe(0);

      const next = createMockMqttClientInstance();
      mockConnect.mockReturnValue(next);
      await vi.advanceTimersByTimeAsync(1000);
      next.emit("connect");
      mockClient.emit("close");
      await vi.advanceTimersByTimeAsync(5000);
      expect(mockConnect).toHaveBeenCalledTimes(2);
      expect(service.isConnected()).toBe(true);
      expect(next.subscribe).toHaveBeenCalledWith("sensor/#", expect.any(Function));
    });

    it.each(["close", "connect"])("ignores a late %s from a retry replaced during its handshake", async (late) => {
      const start = service.connectWithRetry();
      mockClient.emit("error", new Error("refused"));
      await start;
      const obsolete = createMockMqttClientInstance();
      mockConnect.mockReturnValue(obsolete);
      await vi.advanceTimersByTimeAsync(1000);
      expect(service.getConnectionState()).toBe("connecting");

      const replacement = createMockMqttClientInstance();
      mockConnect.mockReturnValue(replacement);
      const reconnect = service.reconnectWithCredentials(null);
      await vi.advanceTimersByTimeAsync(0);
      replacement.emit("connect");
      await reconnect;
      obsolete.emit(late);
      await vi.advanceTimersByTimeAsync(5000);
      expect(mockConnect).toHaveBeenCalledTimes(3);
      expect(service.isConnected()).toBe(true);
      expect(replacement.subscribe).toHaveBeenCalledTimes(2);
      expect(replacement.listenerCount("message")).toBe(1);
      expect(obsolete.listenerCount("connect")).toBe(0);
      await service.disconnect();
    });

    it("handles an error followed by close as a single failed attempt", async () => {
      const start = service.connectWithRetry();
      mockClient.emit("error", new Error("refused"));
      mockClient.emit("close");
      await start;
      expect(mockClient.listenerCount("close")).toBe(0);
      expect(vi.getTimerCount()).toBe(1);
      await service.disconnect();
      await vi.advanceTimersByTimeAsync(5000);
      expect(mockConnect).toHaveBeenCalledTimes(1);
    });

    it("resolves (does not throw) and enters the reconnection loop when the initial connection fails", async () => {
      const p = service.connectWithRetry();
      mockClient.emit("error", new Error("Connection refused"));
      await expect(p).resolves.toBeUndefined();
      expect(service.getConnectionState()).toBe("waiting_retry");
    });

    it("recovers on a later attempt: reconnects and subscribes after the initial failure", async () => {
      const p = service.connectWithRetry();
      mockClient.emit("error", new Error("Connection refused"));
      await p;

      const mockClient2 = createMockMqttClientInstance();
      mockConnect.mockReturnValue(mockClient2);

      // First backoff is baseRetryDelayMs (1000ms) → a fresh connection attempt.
      await vi.advanceTimersByTimeAsync(1000);
      expect(mockConnect).toHaveBeenCalledTimes(2);

      // The retry succeeds → connected + resubscribed to configured topics.
      mockClient2.emit("connect");
      expect(service.getConnectionState()).toBe("connected");
      expect(mockClient2.subscribe).toHaveBeenCalledWith("sensor/#", expect.any(Function));
      expect(mockClient2.subscribe).toHaveBeenCalledWith("light/#", expect.any(Function));
    });

    it("behaves like connect() on a successful initial connection (no reconnect scheduled)", async () => {
      const p = service.connectWithRetry();
      mockClient.emit("connect");
      await p;

      expect(service.isConnected()).toBe(true);
      expect(mockClient.subscribe).toHaveBeenCalledWith("sensor/#", expect.any(Function));

      // No reconnection loop should be pending after a clean initial connect.
      mockConnect.mockClear();
      await vi.advanceTimersByTimeAsync(60000);
      expect(mockConnect).not.toHaveBeenCalled();
    });

    it("cancels the pending retry when disconnect() is called after an initial failure", async () => {
      const p = service.connectWithRetry();
      mockClient.emit("error", new Error("Connection refused"));
      await p;
      expect(service.getConnectionState()).toBe("waiting_retry");

      await service.disconnect();

      mockConnect.mockClear();
      await vi.advanceTimersByTimeAsync(60000);
      expect(mockConnect).not.toHaveBeenCalled();
    });
  });

  describe("resubscription on reconnect (Requirement 10.3)", () => {
    it("resubscribes to all configured topics after successful reconnection", async () => {
      const connectPromise = service.connect();
      mockClient.emit("connect");
      await connectPromise;

      // Verify initial subscription
      expect(mockClient.subscribe).toHaveBeenCalledTimes(2);
      expect(mockClient.subscribe).toHaveBeenCalledWith("sensor/#", expect.any(Function));
      expect(mockClient.subscribe).toHaveBeenCalledWith("light/#", expect.any(Function));

      // Simulate connection loss
      mockClient.emit("close");

      // Create new mock client for reconnection
      const mockClient2 = createMockMqttClientInstance();
      mockConnect.mockReturnValue(mockClient2);

      // Advance timer to trigger reconnection
      await vi.advanceTimersByTimeAsync(1000);

      // Simulate successful reconnection
      mockClient2.emit("connect");

      // Verify resubscription to all topics
      expect(mockClient2.subscribe).toHaveBeenCalledTimes(2);
      expect(mockClient2.subscribe).toHaveBeenCalledWith("sensor/#", expect.any(Function));
      expect(mockClient2.subscribe).toHaveBeenCalledWith("light/#", expect.any(Function));
    });

    it("resets reconnect attempt counter on successful reconnection", async () => {
      const connectPromise = service.connect();
      mockClient.emit("connect");
      await connectPromise;

      // Simulate connection loss
      mockClient.emit("close");

      // Create new mock client for reconnection
      const mockClient2 = createMockMqttClientInstance();
      mockConnect.mockReturnValue(mockClient2);

      // Advance timer to trigger reconnection
      await vi.advanceTimersByTimeAsync(1000);

      // Simulate successful reconnection
      mockClient2.emit("connect");

      expect(service.getConnectionState()).toBe("connected");
      expect(service.isConnected()).toBe(true);
    });
  });

  describe("malformed message payloads (Requirement 10.4)", () => {
    it("discards empty payload without crashing", async () => {
      const connectPromise = service.connect();
      mockClient.emit("connect");
      await connectPromise;

      const events: NormalizedEvent[] = [];
      eventBus.on(DEVICE_STATE_CHANGE, (event: NormalizedEvent) => {
        events.push(event);
      });

      const messageHandler = mockClient.listeners("message")[0] as (topic: string, payload: Buffer) => void;

      // Should not throw
      expect(() => messageHandler("sensor/temp", Buffer.from(""))).not.toThrow();
      expect(events).toHaveLength(0);
    });

    it("discards whitespace-only payload without crashing", async () => {
      const connectPromise = service.connect();
      mockClient.emit("connect");
      await connectPromise;

      const events: NormalizedEvent[] = [];
      eventBus.on(DEVICE_STATE_CHANGE, (event: NormalizedEvent) => {
        events.push(event);
      });

      const messageHandler = mockClient.listeners("message")[0] as (topic: string, payload: Buffer) => void;

      expect(() => messageHandler("sensor/temp", Buffer.from("   "))).not.toThrow();
      expect(events).toHaveLength(0);
    });

    it("logs warning for empty/unparseable payload", async () => {
      const connectPromise = service.connect();
      mockClient.emit("connect");
      await connectPromise;

      const messageHandler = mockClient.listeners("message")[0] as (topic: string, payload: Buffer) => void;
      messageHandler("sensor/temp", Buffer.from(""));

      expect(logger.warn).toHaveBeenCalled();
    });

    it("handles unparseable topic gracefully without crashing", async () => {
      const connectPromise = service.connect();
      mockClient.emit("connect");
      await connectPromise;

      const events: NormalizedEvent[] = [];
      eventBus.on(DEVICE_STATE_CHANGE, (event: NormalizedEvent) => {
        events.push(event);
      });

      const messageHandler = mockClient.listeners("message")[0] as (topic: string, payload: Buffer) => void;

      // Empty topic segments after filtering
      expect(() => messageHandler("///", Buffer.from('{"temp": 20}'))).not.toThrow();
      expect(events).toHaveLength(0);
    });

    it("still emits MQTT_RAW_MESSAGE even for malformed payloads", async () => {
      const connectPromise = service.connect();
      mockClient.emit("connect");
      await connectPromise;

      const rawEvents: unknown[] = [];
      eventBus.on(MQTT_RAW_MESSAGE, (event) => {
        rawEvents.push(event);
      });

      const messageHandler = mockClient.listeners("message")[0] as (topic: string, payload: Buffer) => void;
      messageHandler("sensor/temp", Buffer.from(""));

      // Raw message is always emitted regardless of parse success
      expect(rawEvents).toHaveLength(1);
    });
  });

  describe("connection state management", () => {
    it("emits MQTT_CONNECTION_STATE events on state transitions", async () => {
      const stateChanges: { previous: string; current: string }[] = [];
      eventBus.on(MQTT_CONNECTION_STATE, (event) => {
        stateChanges.push(event);
      });

      const connectPromise = service.connect();
      // Should transition to "connecting"
      expect(stateChanges).toContainEqual({ previous: "disconnected", current: "connecting" });

      mockClient.emit("connect");
      await connectPromise;

      // Should transition to "connected"
      expect(stateChanges).toContainEqual({ previous: "connecting", current: "connected" });
    });

    it("starts in disconnected state", () => {
      expect(service.getConnectionState()).toBe("disconnected");
      expect(service.isConnected()).toBe(false);
    });
  });

  describe("publish", () => {
    it("throws when not connected", () => {
      expect(() => service.publish("test/topic", "hello")).toThrow("not connected");
    });

    it.each(["disconnect", "reconnect"])("rejects new work while %s drains an earlier publish", async (action) => {
      const start = service.connect();
      mockClient.emit("connect");
      await start;

      const published = vi.fn();
      eventBus.on(MQTT_MESSAGE_PUBLISHED, published);
      let acknowledge!: () => void;
      mockClient.publish.mockImplementationOnce((_topic, _payload, _opts, done) => { acknowledge = done; });
      service.publish("test/earlier", "first", { qos: 1 });

      // MQTT.js stops accepting publishes as soon as end(false) begins,
      // before the last PUBACK allows the close callback to run.
      let finishClose!: () => void;
      mockClient.end.mockImplementationOnce((_force, done) => {
        mockClient.disconnecting = true;
        finishClose = done;
      });
      const replacement = createMockMqttClientInstance();
      mockConnect.mockReturnValue(replacement);
      const closing = action === "disconnect" ? service.disconnect() : service.reconnectWithCredentials(null);
      expect(mockClient.end).toHaveBeenCalledWith(false, expect.any(Function));
      expect(service.isConnected()).toBe(false);
      expect(() => service.publish("test/late", "second")).toThrow("MQTT client not connected");
      expect(mockClient.publish).toHaveBeenCalledTimes(1);
      expect(published).not.toHaveBeenCalled();

      acknowledge();
      expect(published).toHaveBeenCalledExactlyOnceWith({ topic: "test/earlier" });
      mockClient.emit("close");
      finishClose();
      await vi.advanceTimersByTimeAsync(0);
      if (action === "reconnect") replacement.emit("connect");
      await closing;

      await vi.advanceTimersByTimeAsync(60_000);
      expect(mockConnect).toHaveBeenCalledTimes(action === "disconnect" ? 1 : 2);
      expect(mockClient.publish).toHaveBeenCalledTimes(1);
      expect(replacement.publish).not.toHaveBeenCalled();
      expect(service.isConnected()).toBe(action === "reconnect");
      if (action === "reconnect") {
        service.publish("test/fresh", "third");
        expect(replacement.publish).toHaveBeenCalledTimes(1);
      }
    });

    it("publishes message with default expiry when connected", async () => {
      const connectPromise = service.connect();
      mockClient.emit("connect");
      await connectPromise;

      service.publish("test/topic", "hello");
      expect(mockClient.publish).toHaveBeenCalledWith(
        "test/topic",
        "hello",
        expect.objectContaining({ properties: { messageExpiryInterval: 30 } }),
        expect.any(Function),
      );
    });

    it("publishes message with custom expiry", async () => {
      const connectPromise = service.connect();
      mockClient.emit("connect");
      await connectPromise;

      service.publish("test/topic", "hello", { messageExpiryInterval: 60 });
      expect(mockClient.publish).toHaveBeenCalledWith(
        "test/topic",
        "hello",
        expect.objectContaining({ properties: { messageExpiryInterval: 60 } }),
        expect.any(Function),
      );
    });

    it("sets the broker retain option only when requested", async () => {
      const connectPromise = service.connect();
      mockClient.emit("connect");
      await connectPromise;

      service.publish("test/topic", "hello", { retain: true });
      expect(mockClient.publish).toHaveBeenLastCalledWith(
        "test/topic",
        "hello",
        expect.objectContaining({ retain: true }),
        expect.any(Function),
      );

      service.publish("test/topic", "hello");
      expect(mockClient.publish).toHaveBeenLastCalledWith(
        "test/topic",
        "hello",
        expect.objectContaining({ retain: false }),
        expect.any(Function),
      );
    });

    it("logs error when publish callback receives error", async () => {
      const connectPromise = service.connect();
      mockClient.emit("connect");
      await connectPromise;

      mockClient.publish.mockImplementation((_topic: string, _payload: string, _opts: unknown, cb?: (err?: Error) => void) => {
        if (cb) cb(new Error("publish failed"));
      });

      service.publish("test/topic", "hello");
      expect(logger.error).toHaveBeenCalled();
    });

    it("emits MQTT_MESSAGE_PUBLISHED on successful publish", async () => {
      const connectPromise = service.connect();
      mockClient.emit("connect");
      await connectPromise;

      const published: unknown[] = [];
      eventBus.on(MQTT_MESSAGE_PUBLISHED, (e) => published.push(e));

      service.publish("test/topic", "hello");
      expect(published).toHaveLength(1);
      expect((published[0] as { topic: string }).topic).toBe("test/topic");
    });
  });

  describe("reconnectWithCredentials", () => {
    it("cannot reconnect or install stale credentials after an immediate stop", async () => {
      service.setCredentials({ username: "original" });
      const pending = service.reconnectWithCredentials({ username: "stale" });
      const cancelled = expect(pending).rejects.toThrow("MQTT connection attempt cancelled");
      await service.disconnect();
      await vi.advanceTimersByTimeAsync(0);
      expect(mockConnect).not.toHaveBeenCalled();
      await cancelled;
      expect(service.getConnectionState()).toBe("disconnected");

      const start = service.connect();
      expect(mockConnect).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ username: "original" }));
      mockClient.emit("connect");
      await start;
    });

    it("settles a stopped reconnect even while the old client waits for acknowledgements", async () => {
      const start = service.connect();
      mockClient.emit("connect");
      await start;

      mockClient.end.mockImplementationOnce(() => mockClient);
      const pending = service.reconnectWithCredentials({ username: "earlier" });
      const cancelled = expect(pending).rejects.toThrow("MQTT connection attempt cancelled");
      await service.disconnect();
      await cancelled;
      expect(mockConnect).toHaveBeenCalledTimes(1);
      expect(service.isConnected()).toBe(false);
    });

    it("keeps the newest credentials when an earlier graceful close finishes last", async () => {
      const start = service.connect();
      mockClient.emit("connect");
      await start;

      // mqtt.js calls a second end() callback immediately while already disconnecting.
      let finishClose!: () => void;
      mockClient.end.mockImplementationOnce((_force, done) => { finishClose = done; });
      const replacement = createMockMqttClientInstance();
      mockConnect.mockReturnValue(replacement);
      const first = service.reconnectWithCredentials({ username: "earlier" });
      const cancelled = expect(first).rejects.toThrow("MQTT connection attempt cancelled");
      expect(mockClient.end).toHaveBeenCalledWith(false, expect.any(Function));
      expect(mockConnect).toHaveBeenCalledTimes(1);
      const second = service.reconnectWithCredentials({ username: "later" });
      await vi.advanceTimersByTimeAsync(0);
      replacement.emit("connect");
      await second;
      // The earlier client's final PUBACK can be delayed indefinitely.
      await cancelled;
      finishClose();
      await vi.advanceTimersByTimeAsync(0);
      expect(mockConnect).toHaveBeenCalledTimes(2);
      expect(mockConnect).toHaveBeenLastCalledWith(expect.any(String), expect.objectContaining({ username: "later" }));
      expect(replacement.end).not.toHaveBeenCalled();
      expect(service.isConnected()).toBe(true);
    });
  });

  describe("disconnect", () => {
    it("resolves immediately when no client exists", async () => {
      await service.disconnect();
      expect(service.getConnectionState()).toBe("disconnected");
    });

    it("cancels pending reconnection timer on disconnect", async () => {
      const connectPromise = service.connect();
      mockClient.emit("connect");
      await connectPromise;

      // Trigger reconnection loop
      mockClient.emit("close");
      expect(service.getConnectionState()).toBe("waiting_retry");

      // Disconnect should cancel the timer
      const mockClient2 = createMockMqttClientInstance();
      mockConnect.mockReturnValue(mockClient2);
      await service.disconnect();

      // Advance time — no reconnection should happen
      mockConnect.mockClear();
      await vi.advanceTimersByTimeAsync(60000);
      expect(mockConnect).not.toHaveBeenCalled();
    });
  });

  describe("subscribe error handling", () => {
    it("logs error when subscription fails", async () => {
      mockClient.subscribe.mockImplementation((_topic: string, cb?: (err: Error | null) => void) => {
        if (cb) cb(new Error("subscribe failed"));
      });

      const connectPromise = service.connect();
      mockClient.emit("connect");
      await connectPromise;

      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ topic: expect.any(String) }),
        expect.stringContaining("Failed to subscribe"),
      );
    });
  });
});

describe("MqttService ack-topic routing", () => {
  let eventBus: EventEmitter;
  let ackService: InstanceType<typeof MqttService>;
  let mockClient: ReturnType<typeof createMockMqttClientInstance>;

  beforeEach(() => {
    vi.useFakeTimers();
    eventBus = new EventEmitter();
    mockClient = createMockMqttClientInstance();
    mockConnect.mockReturnValue(mockClient);

    ackService = new MqttService(
      {
        brokerUrl: "mqtt://localhost:1883",
        topics: ["sensor/#"],
        baseRetryDelayMs: 1000,
        maxBackoffMs: 30000,
        ackTopicFilter: "aeolus/acks/#",
      },
      eventBus,
    );
  });

  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });

  it("routes ack-topic messages to the ackRouter instead of DEVICE_STATE_CHANGE", async () => {
    const routeFn = vi.fn();
    const observeStateFn = vi.fn();
    ackService.setAckRouter({ route: routeFn, observeState: observeStateFn });

    const connectPromise = ackService.connect();
    mockClient.emit("connect");
    await connectPromise;

    const stateEvents: unknown[] = [];
    eventBus.on(DEVICE_STATE_CHANGE, (e) => stateEvents.push(e));

    // Simulate ack message with correlation data
    const messageHandler = mockClient.listeners("message")[0] as (topic: string, payload: Buffer, packet: unknown) => void;
    messageHandler(
      "aeolus/acks/device-1",
      Buffer.from(JSON.stringify({ correlationId: "abc-123", status: "executed" })),
      { properties: {} },
    );

    expect(routeFn).toHaveBeenCalledOnce();
    expect(routeFn).toHaveBeenCalledWith(expect.objectContaining({ correlationId: "abc-123", status: "executed" }));
    expect(stateEvents).toHaveLength(0); // Not emitted as device state
  });

  it("routes documented success and error fields from an ack-topic message", async () => {
    const routeFn = vi.fn();
    ackService.setAckRouter({ route: routeFn, observeState: vi.fn() });

    const connectPromise = ackService.connect();
    mockClient.emit("connect");
    await connectPromise;

    const messageHandler = mockClient.listeners("message")[0] as (topic: string, payload: Buffer, packet: unknown) => void;
    messageHandler(
      "aeolus/acks/device-1",
      Buffer.from(JSON.stringify({ correlationId: "abc-123", success: false, error: "relay stuck" })),
      { properties: {} },
    );

    expect(routeFn).toHaveBeenCalledWith(expect.objectContaining({
      correlationId: "abc-123",
      success: false,
      error: "relay stuck",
    }));
  });

  it("handles ack message with MQTT 5 Correlation Data property", async () => {
    const routeFn = vi.fn();
    ackService.setAckRouter({ route: routeFn, observeState: vi.fn() });

    const connectPromise = ackService.connect();
    mockClient.emit("connect");
    await connectPromise;

    const messageHandler = mockClient.listeners("message")[0] as (topic: string, payload: Buffer, packet: unknown) => void;
    messageHandler(
      "aeolus/acks/device-1",
      Buffer.from(JSON.stringify({ status: "done" })),
      { properties: { correlationData: Buffer.from("mqtt5-corr-id") } },
    );

    expect(routeFn).toHaveBeenCalledWith(expect.objectContaining({ correlationId: "mqtt5-corr-id" }));
  });

  it("drops ack message with no resolvable correlation id", async () => {
    const routeFn = vi.fn();
    ackService.setAckRouter({ route: routeFn, observeState: vi.fn() });

    const connectPromise = ackService.connect();
    mockClient.emit("connect");
    await connectPromise;

    const messageHandler = mockClient.listeners("message")[0] as (topic: string, payload: Buffer, packet: unknown) => void;
    // No correlationId in payload, no correlationData in packet
    messageHandler(
      "aeolus/acks/device-1",
      Buffer.from(JSON.stringify({ status: "done" })),
      { properties: {} },
    );

    expect(routeFn).not.toHaveBeenCalled();
  });

  it("handles non-JSON ack payload gracefully", async () => {
    const routeFn = vi.fn();
    ackService.setAckRouter({ route: routeFn, observeState: vi.fn() });

    const connectPromise = ackService.connect();
    mockClient.emit("connect");
    await connectPromise;

    const messageHandler = mockClient.listeners("message")[0] as (topic: string, payload: Buffer, packet: unknown) => void;
    // Non-JSON payload with MQTT 5 correlation data
    messageHandler(
      "aeolus/acks/device-1",
      Buffer.from("not-json"),
      { properties: { correlationData: Buffer.from("corr-id-1") } },
    );

    expect(routeFn).toHaveBeenCalledWith(expect.objectContaining({ correlationId: "corr-id-1" }));
  });

  it("does not route when no ackRouter is set", async () => {
    // No setAckRouter called
    const connectPromise = ackService.connect();
    mockClient.emit("connect");
    await connectPromise;

    const messageHandler = mockClient.listeners("message")[0] as (topic: string, payload: Buffer, packet: unknown) => void;
    // Should not throw
    expect(() => {
      messageHandler(
        "aeolus/acks/device-1",
        Buffer.from(JSON.stringify({ correlationId: "id", status: "done" })),
        { properties: {} },
      );
    }).not.toThrow();
  });

  it("hydrates the dashboard from retained state but waits for matching live telemetry", async () => {
    const tracker = new PendingCommandTracker();
    ackService.setAckRouter(tracker);
    const connection = ackService.connect();
    mockClient.emit("connect");
    await connection;

    const state = vi.fn();
    eventBus.on(DEVICE_STATE_CHANGE, state);
    const pending = tracker.register({
      correlationId: "c1", targetDeviceId: "pump", observedDeviceId: "sensor-flow",
      requiredTier: "observed", timeoutMs: 1000, condition: (s) => s.flow === 12,
    });
    mockClient.emit("message", "sensor/flow", Buffer.from('{"flow":12}'), { retain: true });
    expect(state).toHaveBeenCalledWith(expect.objectContaining({
      deviceId: "sensor-flow", state: { flow: 12 }, [RETAINED_REPLAY]: true,
    }));
    mockClient.emit("message", "sensor/flow", Buffer.from('{"flow":0}'), { retain: false });
    expect(state.mock.calls.at(-1)![0][RETAINED_REPLAY]).toBeUndefined();
    expect(tracker.has("c1")).toBe(true);
    mockClient.emit("message", "sensor/flow", Buffer.from('{"flow":12}'), { retain: false });
    await expect(pending).resolves.toEqual({ lifecycleState: "OBSERVED", success: true });
  });

  it("keeps the ACK but excludes retained reply state from a same-device observation", async () => {
    const onTransition = vi.fn();
    const tracker = new PendingCommandTracker({ onTransition });
    ackService.setAckRouter(tracker);
    const connection = ackService.connect();
    mockClient.emit("connect");
    await connection;

    const pending = tracker.register({
      correlationId: "c1", targetDeviceId: "pump", observedDeviceId: "pump",
      requiredTier: "observed", timeoutMs: 1000, condition: (s) => s.running === true,
    });
    const body = Buffer.from('{"correlationId":"c1","success":true,"state":{"running":true}}');
    mockClient.emit("message", "aeolus/acks/pump", body, { retain: true });
    expect(onTransition).toHaveBeenCalledWith(expect.objectContaining({ toState: "ACKNOWLEDGED" }));
    expect(tracker.has("c1")).toBe(true);
    mockClient.emit("message", "aeolus/acks/pump", body, { retain: false });
    await expect(pending).resolves.toEqual({ lifecycleState: "OBSERVED", success: true });
    expect(onTransition).toHaveBeenCalledOnce();
  });

  it("feeds observeState on normal (non-ack) topic messages", async () => {
    const observeStateFn = vi.fn();
    ackService.setAckRouter({ route: vi.fn(), observeState: observeStateFn });

    const connectPromise = ackService.connect();
    mockClient.emit("connect");
    await connectPromise;

    const messageHandler = mockClient.listeners("message")[0] as (topic: string, payload: Buffer, packet: unknown) => void;
    messageHandler("sensor/temperature/kitchen", Buffer.from('{"value": 23}'), { properties: {} });

    expect(observeStateFn).toHaveBeenCalledWith(
      expect.any(String),
      expect.objectContaining({ value: 23 }),
    );
  });

  it("subscribes to the ack topic filter alongside normal topics", async () => {
    const connectPromise = ackService.connect();
    mockClient.emit("connect");
    await connectPromise;

    const subscribedTopics = mockClient.subscribe.mock.calls.map((c) => c[0]);
    expect(subscribedTopics).toContain("aeolus/acks/#");
    expect(subscribedTopics).toContain("sensor/#");
  });

  it("publishes with correlationData and responseTopic properties", async () => {
    const connectPromise = ackService.connect();
    mockClient.emit("connect");
    await connectPromise;

    ackService.publish("device/cmd", '{"action":"on"}', {
      correlationData: Buffer.from("corr-123"),
      responseTopic: "aeolus/acks/dev-1",
    });

    expect(mockClient.publish).toHaveBeenCalledWith(
      "device/cmd",
      '{"action":"on"}',
      expect.objectContaining({
        properties: expect.objectContaining({
          correlationData: Buffer.from("corr-123"),
          responseTopic: "aeolus/acks/dev-1",
        }),
      }),
      expect.any(Function),
    );
  });

  it("isAckTopic matches exact prefix without wildcard", async () => {
    // Service with a non-wildcard ack filter
    const svc = new MqttService(
      {
        brokerUrl: "mqtt://localhost:1883",
        topics: ["#"],
        baseRetryDelayMs: 1000,
        maxBackoffMs: 30000,
        ackTopicFilter: "aeolus/acks",
      },
      eventBus,
    );
    const routeFn = vi.fn();
    svc.setAckRouter({ route: routeFn, observeState: vi.fn() });

    mockClient = createMockMqttClientInstance();
    mockConnect.mockReturnValue(mockClient);

    const connectPromise = svc.connect();
    mockClient.emit("connect");
    await connectPromise;

    const messageHandler = mockClient.listeners("message")[0] as (topic: string, payload: Buffer, packet: unknown) => void;
    messageHandler("aeolus/acks", Buffer.from(JSON.stringify({ correlationId: "x", status: "ok" })), { properties: {} });

    expect(routeFn).toHaveBeenCalledOnce();
  });
});
