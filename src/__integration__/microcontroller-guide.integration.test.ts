import { EventEmitter } from "node:events";
import { readFileSync } from "node:fs";
import { expect, it, onTestFinished, vi } from "vitest";
import { createTestDatabase } from "../__test-helpers__/database-factory.js";
import { compileAutomationProject } from "../automations/automation-project.js";
import { CommandService, handleDeviceAction } from "../automations/command-service.js";
import { PendingCommandTracker } from "../automations/pending-command-tracker.js";
import { Sandbox } from "../automations/sandbox.js";
import { ConnectorManager } from "../connectors/connector-manager.js";
import { ConnectorRegistry } from "../connectors/connector-registry.js";
import { ConnectorStore } from "../connectors/connector-store.js";
import { DeviceRegistry } from "../core/device-registry.js";
import logger from "../logger.js";
import { MqttService } from "../mqtt/mqtt-service.js";
import { parseTopic } from "../mqtt/topic-parser.js";

const guide = readFileSync(new URL("../../docs/MICROCONTROLLERS.md", import.meta.url), "utf8");
const available = await import("isolated-vm").then(() => true, () => false);

function workshop() {
  const db = createTestDatabase();
  const bus = new EventEmitter();
  const deviceRegistry = new DeviceRegistry(db, bus);
  onTestFinished(() => {
    deviceRegistry.dispose();
    db.close();
  });
  const connectorManager = new ConnectorManager(
    new ConnectorRegistry(), new ConnectorStore(db, () => []), deviceRegistry, bus,
  );
  const mqttService = new MqttService({ brokerUrl: "mock-only", topics: [] }, bus);
  vi.spyOn(mqttService, "isConnected").mockReturnValue(true);
  const publish = vi.spyOn(mqttService, "publish").mockImplementation(() => {});
  connectorManager.setMqttService(mqttService);
  const pendingCommandTracker = new PendingCommandTracker();
  const commandService = new CommandService({
    mqttService, connectorManager, deviceRegistry, pendingCommandTracker, logger,
  });
  commandService.registerHandler("device_action", handleDeviceAction);

  function discover(topic: string) {
    const parsed = parseTopic(topic);
    if (!parsed) throw new Error("Missing MQTT state topic");
    return deviceRegistry.upsert({ ...parsed, topic, state: { on: false }, timestamp: Date.now() });
  }
  const extractor = discover(guide.match(/STATE_TOPIC\s*=\s*"([^"]+)"/)?.[1] ?? "");
  const fan = discover("switch/workshop/fan/state");
  const subscription = guide.match(/COMMAND_TOPIC\s*=\s*"([^"]+)"/)?.[1];
  expect(subscription).toBe("switch/workshop/extractor/set");
  return { commandService, deviceRegistry, pendingCommandTracker, publish, extractor, fan, subscription };
}

it("routes the documented switch and a sibling separately and distinguishes a toggle from an on command", async () => {
  const { commandService, publish, extractor, fan, subscription } = workshop();
  expect(guide).toContain("mqtt.subscribe(COMMAND_TOPIC)");
  expect(guide).toContain(String.raw`message.indexOf("\"on\":true")`);
  const command = { actionType: "command", payload: { on: true } };
  for (const [target, params] of [
    [extractor.id, command], [fan.id, command], [extractor.id, { actionType: "toggle" }],
  ] as const) {
    const result = await commandService.execute({ type: "device_action", target, params }, "workshop");
    expect(result.lifecycleState).toBe("DISPATCHED");
  }
  expect(publish.mock.calls).toEqual([
    [subscription, '{"on":true}'],
    ["switch/workshop/fan/set", '{"on":true}'],
    [subscription, '{"actionType":"toggle"}'],
  ]);
});

it.skipIf(!available)("the guide's observation waits for the relay state in real Logic", async () => {
  const { commandService, deviceRegistry, pendingCommandTracker, publish, extractor, subscription } = workshop();
  const sandbox = new Sandbox({ commandService, deviceRegistry });
  const context = { topic: "test", deviceId: "test", state: {}, timestamp: 1 };
  // Exercise fixed inputs only. Never run arbitrary Markdown as code.
  const dispatch = `devices.action("switch-workshop-extractor-state", "command", { payload: { on: true } })`;
  const observe = `devices.action("switch-workshop-extractor-state", "command", { payload: { on: true } }, {
    tier: "observed", condition: { field: "on", op: "eq", value: true }, timeoutMs: 5000
  })`;
  for (const [call, expected] of [[dispatch, "DISPATCHED"], [observe, "OBSERVED"]]) {
    expect(guide.replace(/\s/g, "")).toContain(call.replace(/\s/g, ""));
    publish.mockImplementationOnce((topic, payload) => {
      if (topic === subscription && payload === '{"on":true}') {
        pendingCommandTracker.observeState(extractor.id, { on: true });
      }
    });
    const code = `const result = await ${call};
      if (result.lifecycleState !== "${expected}") throw Error("Unexpected completion");`;
    const { compiledJs } = await compileAutomationProject({
      files: [{ path: "logic/index.ts", content: `export default async function run() { ${code} }` }],
    });
    expect(await sandbox.execute(compiledJs, context, "workshop")).toEqual({ success: true });
  }
  expect(publish).toHaveBeenCalledTimes(2);
});
