// src/metrics/metrics-service.test.ts — Unit tests for MetricsService

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import { EventEmitter } from "node:events";

// We need to reset prom-client registry between tests
vi.mock("../logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn() },
}));

describe("MetricsService", () => {
  let eventBus: EventEmitter;

  beforeEach(() => {
    eventBus = new EventEmitter();
    vi.resetModules();
    vi.clearAllMocks();
  });

  afterEach(() => {
    eventBus.removeAllListeners();
  });

  async function createFreshService() {
    // Clear prom-client registry before each import
    const promClient = await import("prom-client");
    promClient.register.clear();

    const { metricsService } = await import("./metrics-service.js");
    return metricsService;
  }

  type Service = Awaited<ReturnType<typeof createFreshService>>;

  async function samples(service: Service, name: string) {
    const metric = service.getRegistry().getSingleMetric(name);
    expect(metric, name).toBeDefined();
    return (await metric!.get()).values.map(({ labels, value }) => ({ labels, value }));
  }

  async function expectDuration(service: Service, name: string, seconds: number, labels = {}) {
    const metric = service.getRegistry().getSingleMetric(name);
    expect(metric, name).toBeDefined();
    expect((await metric!.get()).values).toEqual(expect.arrayContaining([
      expect.objectContaining({ metricName: name + "_count", labels, value: 1 }),
      expect.objectContaining({ metricName: name + "_sum", labels, value: seconds }),
    ]));
  }

  describe("initialization", () => {
    it("creates a MetricsService instance", async () => {
      const service = await createFreshService();
      expect(service).toBeDefined();
      expect(service.getRegistry).toBeDefined();
    });

    it("getRegistry returns a prom-client registry", async () => {
      const service = await createFreshService();
      const registry = service.getRegistry();
      expect(registry).toBeDefined();
      expect(registry.metrics).toBeDefined();
    });

    it("initialize subscribes to event bus events", async () => {
      const service = await createFreshService();
      service.initialize({
        eventBus,
        getDeviceCount: () => 5,
        getRuleCount: () => 3,
      });

      // Should have listeners on the event bus
      expect(eventBus.listenerCount("device:state-change")).toBeGreaterThan(0);
    });

    it("initialize called twice logs warning", async () => {
      const service = await createFreshService();
      const deps = { eventBus, getDeviceCount: () => 0, getRuleCount: () => 0 };
      service.initialize(deps);
      const { default: logger } = await import("../logger.js");
      service.initialize(deps);
      expect(logger.warn).toHaveBeenCalledWith(expect.stringContaining("more than once"));
      const { MQTT_MESSAGE_PUBLISHED } = await import("../core/event-bus.js");
      eventBus.emit(MQTT_MESSAGE_PUBLISHED, {});
      expect(await samples(service, "aeolus_mqtt_messages_published_total")).toEqual([{ labels: {}, value: 1 }]);
    });
  });

  describe("recordHttpRequest", () => {
    it("counts HTTP requests by method, route and status and records duration in seconds", async () => {
      const service = await createFreshService();
      service.initialize({
        eventBus,
        getDeviceCount: () => 0,
        getRuleCount: () => 0,
      });

      service.recordHttpRequest("GET", "/api/devices", 200, 0.05);
      service.recordHttpRequest("POST", "/api/automations", 201, 0.12);

      const get = { method: "GET", route: "/api/devices" };
      const post = { method: "POST", route: "/api/automations" };
      expect(await samples(service, "aeolus_http_requests_total")).toEqual(expect.arrayContaining([
        { labels: { ...get, status_code: "200" }, value: 1 },
        { labels: { ...post, status_code: "201" }, value: 1 },
      ]));
      await expectDuration(service, "aeolus_http_request_duration_seconds", 0.05, get);
      await expectDuration(service, "aeolus_http_request_duration_seconds", 0.12, post);
    });
  });

  describe("event handling", () => {
    it("handles DEVICE_STATE_CHANGE events", async () => {
      const service = await createFreshService();
      service.initialize({
        eventBus,
        getDeviceCount: () => 3,
        getRuleCount: () => 0,
      });

      const { DEVICE_STATE_CHANGE } = await import("../core/event-bus.js");
      eventBus.emit(DEVICE_STATE_CHANGE, {
        deviceId: "sensor-1",
        deviceType: "sensor",
        state: { temperature: 22 },
        topic: "home/sensor-1",
      });
      expect(await samples(service, "aeolus_device_messages_total")).toEqual([
        { labels: { device_type: "sensor" }, value: 1 },
      ]);
      expect(await samples(service, "aeolus_devices_registered_total")).toEqual([{ labels: {}, value: 3 }]);
    });

    it("handles MQTT_CONNECTION_STATE events", async () => {
      const service = await createFreshService();
      service.initialize({
        eventBus,
        getDeviceCount: () => 0,
        getRuleCount: () => 0,
      });

      const { MQTT_CONNECTION_STATE } = await import("../core/event-bus.js");
      eventBus.emit(MQTT_CONNECTION_STATE, { previous: "disconnected", current: "connected" });
      expect(await samples(service, "aeolus_mqtt_connection_state")).toEqual([{ labels: {}, value: 1 }]);
    });

    it("handles MQTT_MESSAGE_PROCESSED events", async () => {
      const service = await createFreshService();
      service.initialize({
        eventBus,
        getDeviceCount: () => 0,
        getRuleCount: () => 0,
      });

      const { MQTT_MESSAGE_PROCESSED } = await import("../core/event-bus.js");
      eventBus.emit(MQTT_MESSAGE_PROCESSED, { topic: "home/sensor", durationMs: 5 });
      expect(await samples(service, "aeolus_mqtt_messages_received_total")).toEqual([
        { labels: { topic_prefix: "home" }, value: 1 },
      ]);
      await expectDuration(service, "aeolus_mqtt_message_processing_duration_seconds", 0.005);
    });

    it("handles AUTOMATION_EXECUTION_COMPLETE events", async () => {
      const service = await createFreshService();
      service.initialize({
        eventBus,
        getDeviceCount: () => 0,
        getRuleCount: () => 2,
      });

      const { AUTOMATION_EXECUTION_COMPLETE } = await import("../core/event-bus.js");
      eventBus.emit(AUTOMATION_EXECUTION_COMPLETE, {
        ruleId: "rule-1",
        ruleName: "test-rule",
        status: "success",
        durationMs: 10,
      });
      expect(await samples(service, "aeolus_automations_executions_total")).toEqual([
        { labels: { rule_name: "test-rule", status: "success" }, value: 1 },
      ]);
      await expectDuration(service, "aeolus_automations_execution_duration_seconds", 0.01);
    });

    it("handles WS_CLIENT_CONNECT and WS_CLIENT_DISCONNECT events", async () => {
      const service = await createFreshService();
      service.initialize({
        eventBus,
        getDeviceCount: () => 0,
        getRuleCount: () => 0,
      });

      const { WS_CLIENT_CONNECT, WS_CLIENT_DISCONNECT } = await import("../core/event-bus.js");
      eventBus.emit(WS_CLIENT_CONNECT, {});
      expect(await samples(service, "aeolus_websocket_connections_active")).toEqual([{ labels: {}, value: 1 }]);
      eventBus.emit(WS_CLIENT_DISCONNECT, {});
      expect(await samples(service, "aeolus_websocket_connections_active")).toEqual([{ labels: {}, value: 0 }]);
    });

    it("catches errors in event listeners without crashing", async () => {
      const service = await createFreshService();
      service.initialize({
        eventBus,
        getDeviceCount: vi.fn().mockImplementationOnce(() => { throw new Error("boom"); }).mockReturnValue(2),
        getRuleCount: () => 0,
      });

      const { DEVICE_STATE_CHANGE } = await import("../core/event-bus.js");
      // Should not throw even though getDeviceCount throws
      expect(() => {
        eventBus.emit(DEVICE_STATE_CHANGE, {
          deviceId: "x",
          deviceType: "sensor",
          state: {},
          topic: "test",
        });
      }).not.toThrow();
      const { default: logger } = await import("../logger.js");
      expect(logger.error).toHaveBeenCalledWith(
        expect.objectContaining({ event: DEVICE_STATE_CHANGE, error: expect.any(Error) }),
        expect.stringContaining("Non-fatal"),
      );
      eventBus.emit(DEVICE_STATE_CHANGE, { deviceType: "sensor" });
      expect(await samples(service, "aeolus_devices_registered_total")).toEqual([{ labels: {}, value: 2 }]);
    });
  });

  describe("additional event handling", () => {
    it("handles MQTT_MESSAGE_PUBLISHED events", async () => {
      const service = await createFreshService();
      service.initialize({ eventBus, getDeviceCount: () => 0, getRuleCount: () => 0 });

      const { MQTT_MESSAGE_PUBLISHED } = await import("../core/event-bus.js");
      eventBus.emit(MQTT_MESSAGE_PUBLISHED, {});
      eventBus.emit(MQTT_MESSAGE_PUBLISHED, {});
      expect(await samples(service, "aeolus_mqtt_messages_published_total")).toEqual([{ labels: {}, value: 2 }]);
    });

    it("handles MQTT_MESSAGE_PROCESSED with empty topic prefix (unknown branch)", async () => {
      const service = await createFreshService();
      service.initialize({ eventBus, getDeviceCount: () => 0, getRuleCount: () => 0 });

      const { MQTT_MESSAGE_PROCESSED } = await import("../core/event-bus.js");
      eventBus.emit(MQTT_MESSAGE_PROCESSED, { topic: "", durationMs: 2 });
      expect(await samples(service, "aeolus_mqtt_messages_received_total")).toEqual([
        { labels: { topic_prefix: "unknown" }, value: 1 },
      ]);
    });

    it("handles AUTOMATION_RULE_REGISTERED events", async () => {
      const service = await createFreshService();
      service.initialize({ eventBus, getDeviceCount: () => 0, getRuleCount: () => 4 });

      const { AUTOMATION_RULE_REGISTERED } = await import("../core/event-bus.js");
      eventBus.emit(AUTOMATION_RULE_REGISTERED, { ruleId: "r1" });
      expect(await samples(service, "aeolus_automations_active_rules")).toEqual([{ labels: {}, value: 4 }]);
    });

    it("handles AUTOMATION_RULE_UNREGISTERED events", async () => {
      const service = await createFreshService();
      service.initialize({ eventBus, getDeviceCount: () => 0, getRuleCount: () => 1 });

      const { AUTOMATION_RULE_UNREGISTERED } = await import("../core/event-bus.js");
      eventBus.emit(AUTOMATION_RULE_UNREGISTERED, { ruleId: "r1" });
      expect(await samples(service, "aeolus_automations_active_rules")).toEqual([{ labels: {}, value: 1 }]);
    });

    it("counts polls by connector type and replaces a previous discovery count with zero", async () => {
      const service = await createFreshService();
      service.initialize({ eventBus, getDeviceCount: () => 0, getRuleCount: () => 0 });

      const { CONNECTOR_POLL } = await import("../core/event-bus.js");
      eventBus.emit(CONNECTOR_POLL, { connectorType: "zigbee", instanceId: "z1", devicesDiscovered: 3 });
      const zigbee = { connector_type: "zigbee" };
      const hue = { connector_type: "hue" };
      expect(await samples(service, "aeolus_connector_devices_discovered")).toEqual([{ labels: zigbee, value: 3 }]);
      eventBus.emit(CONNECTOR_POLL, { connectorType: "hue", instanceId: "h1", devicesDiscovered: 5 });
      eventBus.emit(CONNECTOR_POLL, { connectorType: "zigbee", instanceId: "z1", devicesDiscovered: 0 });
      const polls = await samples(service, "aeolus_connector_polls_total");
      expect(polls).toHaveLength(2);
      expect(polls).toEqual(expect.arrayContaining([
        { labels: zigbee, value: 2 }, { labels: hue, value: 1 },
      ]));
      const devices = await samples(service, "aeolus_connector_devices_discovered");
      expect(devices).toHaveLength(2);
      expect(devices).toEqual(expect.arrayContaining([
        { labels: zigbee, value: 0 }, { labels: hue, value: 5 },
      ]));
    });

    it("handles CONNECTOR_ERROR events", async () => {
      const service = await createFreshService();
      service.initialize({ eventBus, getDeviceCount: () => 0, getRuleCount: () => 0 });

      const { CONNECTOR_ERROR } = await import("../core/event-bus.js");
      eventBus.emit(CONNECTOR_ERROR, { connectorType: "zigbee", instanceId: "z1", error: "timeout" });
      expect(await samples(service, "aeolus_connector_errors_total")).toEqual([
        { labels: { connector_type: "zigbee" }, value: 1 },
      ]);
    });

    it("handles WS_BROADCAST events", async () => {
      const service = await createFreshService();
      service.initialize({ eventBus, getDeviceCount: () => 0, getRuleCount: () => 0 });

      const { WS_BROADCAST } = await import("../core/event-bus.js");
      eventBus.emit(WS_BROADCAST, { messageType: "state-update", clientCount: 2 });
      expect(await samples(service, "aeolus_websocket_messages_sent_total")).toEqual([
        { labels: { message_type: "state-update" }, value: 1 },
      ]);
    });

    it("handles DATA_STORE_WRITE events", async () => {
      const service = await createFreshService();
      service.initialize({ eventBus, getDeviceCount: () => 0, getRuleCount: () => 0 });

      const { DATA_STORE_WRITE } = await import("../core/event-bus.js");
      eventBus.emit(DATA_STORE_WRITE, { collection: "devices", record: { id: "d1" } });
      expect(await samples(service, "aeolus_datastore_records_written_total")).toEqual([
        { labels: { collection: "devices" }, value: 1 },
      ]);
    });

    it("handles DATA_STORE_QUERY events", async () => {
      const service = await createFreshService();
      service.initialize({ eventBus, getDeviceCount: () => 0, getRuleCount: () => 0 });

      const { DATA_STORE_QUERY } = await import("../core/event-bus.js");
      eventBus.emit(DATA_STORE_QUERY, { collection: "devices", durationMs: 15 });
      await expectDuration(service, "aeolus_datastore_query_duration_seconds", 0.015);
    });

    it("handles MQTT_CONNECTION_STATE disconnected", async () => {
      const service = await createFreshService();
      service.initialize({ eventBus, getDeviceCount: () => 0, getRuleCount: () => 0 });

      const { MQTT_CONNECTION_STATE } = await import("../core/event-bus.js");
      eventBus.emit(MQTT_CONNECTION_STATE, { previous: "disconnected", current: "connected" });
      expect(await samples(service, "aeolus_mqtt_connection_state")).toEqual([{ labels: {}, value: 1 }]);
      eventBus.emit(MQTT_CONNECTION_STATE, { previous: "connected", current: "disconnected" });
      expect(await samples(service, "aeolus_mqtt_connection_state")).toEqual([{ labels: {}, value: 0 }]);
    });
  });

  describe("rule_name label cardinality bounding", () => {
    it("bounds distinct rule_name label values to at most the cap plus the overflow bucket", async () => {
      const service = await createFreshService();
      const { MAX_RULE_LABEL_CARDINALITY, RULE_LABEL_OTHER } = await import("./metrics-service.js");
      service.initialize({ eventBus, getDeviceCount: () => 0, getRuleCount: () => 0 });

      const { AUTOMATION_EXECUTION_COMPLETE } = await import("../core/event-bus.js");

      // Emit executions for far more distinct rule names than the cap allows.
      const distinctNames = MAX_RULE_LABEL_CARDINALITY + 50;
      for (let i = 0; i < distinctNames; i++) {
        eventBus.emit(AUTOMATION_EXECUTION_COMPLETE, {
          ruleId: `rule-${i}`,
          ruleName: `rule-name-${i}`,
          status: "success",
          durationMs: 1,
        });
      }

      const metrics = await service.getRegistry().getMetricsAsJSON();
      const executionsMetric = metrics.find((m) => m.name === "aeolus_automations_executions_total");
      expect(executionsMetric).toBeDefined();

      const ruleLabelValues = new Set(
        (executionsMetric!.values as Array<{ labels: Record<string, string> }>).map((v) => v.labels.rule_name),
      );

      // At most cap distinct real names + 1 overflow bucket.
      expect(ruleLabelValues.size).toBeLessThanOrEqual(MAX_RULE_LABEL_CARDINALITY + 1);
      // Overflow bucket must be present since we exceeded the cap.
      expect(ruleLabelValues.has(RULE_LABEL_OTHER)).toBe(true);
    });

    it("keeps an already-seen rule name under its own label even after the cap is reached", async () => {
      const service = await createFreshService();
      const { MAX_RULE_LABEL_CARDINALITY } = await import("./metrics-service.js");
      service.initialize({ eventBus, getDeviceCount: () => 0, getRuleCount: () => 0 });

      const { AUTOMATION_EXECUTION_COMPLETE } = await import("../core/event-bus.js");

      // Record an early, distinct rule name first.
      const earlyName = "rule-name-0";
      eventBus.emit(AUTOMATION_EXECUTION_COMPLETE, {
        ruleId: "rule-0",
        ruleName: earlyName,
        status: "success",
        durationMs: 1,
      });

      // Now push far past the cap with new names.
      for (let i = 1; i < MAX_RULE_LABEL_CARDINALITY + 50; i++) {
        eventBus.emit(AUTOMATION_EXECUTION_COMPLETE, {
          ruleId: `rule-${i}`,
          ruleName: `rule-name-${i}`,
          status: "success",
          durationMs: 1,
        });
      }

      // Emit the early name again — it should still land under its own label.
      eventBus.emit(AUTOMATION_EXECUTION_COMPLETE, {
        ruleId: "rule-0",
        ruleName: earlyName,
        status: "success",
        durationMs: 1,
      });

      const metrics = await service.getRegistry().getMetricsAsJSON();
      const executionsMetric = metrics.find((m) => m.name === "aeolus_automations_executions_total");
      const early = (executionsMetric!.values as Array<{ labels: Record<string, string>; value: number }>).find(
        (v) => v.labels.rule_name === earlyName,
      );
      expect(early).toBeDefined();
      // Two executions were recorded under the early name.
      expect(early!.value).toBe(2);
    });
  });

  describe("dispose", () => {
    it("removes all event listeners and clears registry", async () => {
      const service = await createFreshService();
      service.initialize({
        eventBus,
        getDeviceCount: () => 0,
        getRuleCount: () => 0,
      });

      service.dispose();

      // Event bus should have no listeners from the service
      const { DEVICE_STATE_CHANGE } = await import("../core/event-bus.js");
      expect(eventBus.listenerCount(DEVICE_STATE_CHANGE)).toBe(0);
      expect(service.getRegistry().getMetricsAsArray()).toEqual([]);
    });
  });
});
