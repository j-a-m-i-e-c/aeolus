// Import directly, never via the test helper barrel. Only these suites replace
// the transport. The broker-backed suites must load the real mqtt package.
import { EventEmitter } from "node:events";
import { beforeAll, vi } from "vitest";
import type { DeviceRegistry } from "../core/device-registry.js";
import { ACK_TOPIC_FILTER } from "../mqtt/command-routing.js";
import { MqttService } from "../mqtt/mqtt-service.js";

const connect = vi.hoisted(() => vi.fn());
vi.mock("mqtt", () => ({ default: { connect } }));
vi.mock("dotenv", () => ({ default: { config: vi.fn() } }));

let defaultIgnoredSuffixes: string[];
beforeAll(async () => {
  // The test setup imports config through the logger. Read the default again
  // without the developer's environment or .env overriding discovery.
  vi.resetModules();
  vi.stubEnv("MQTT_DISCOVERY_IGNORED_TOPIC_SUFFIXES", undefined);
  try {
    const { config } = await import("../config.js");
    defaultIgnoredSuffixes = config.mqttDiscoveryIgnoredTopicSuffixes;
  } finally {
    vi.unstubAllEnvs();
  }
});

/** Inject packets through MQTT.js's message event, leaving all routing to MqttService. */
export async function connectTestMqtt(
  eventBus: EventEmitter,
  deviceRegistry?: DeviceRegistry,
  discoveryIgnoredTopicSuffixes = defaultIgnoredSuffixes,
) {
  const transport = Object.assign(new EventEmitter(), {
    subscribe: (_topic: string, done: (error: null) => void) => done(null),
    end: (_force: boolean, done?: () => void) => done?.(),
  });
  connect.mockReturnValueOnce(transport);
  const service = new MqttService({
    brokerUrl: "mqtt://test.invalid",
    topics: ["#"],
    ackTopicFilter: ACK_TOPIC_FILTER,
    automationEventTopicFilter: "aeolus/events/#",
    discoveryIgnoredTopicSuffixes,
  }, eventBus, { deviceRegistry });

  const connected = service.connect();
  transport.emit("connect");
  await connected;

  return {
    simulateMessage(topic: string, payload: string) {
      transport.emit("message", topic, Buffer.from(payload));
    },
    disconnect: () => service.disconnect(),
  };
}

export type TestMqtt = Awaited<ReturnType<typeof connectTestMqtt>>;
