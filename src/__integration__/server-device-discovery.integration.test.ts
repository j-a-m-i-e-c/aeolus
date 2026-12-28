import { EventEmitter } from "node:events";
import { expect, it, onTestFinished, vi } from "vitest";
import { isolateServer } from "../__test-helpers__/server-lifecycle.js";
import { createAutomationInteractions } from "../api/automations/interactions.js";
import * as runtime from "../bootstrap/automation-runtime.js";
import { eventBus, WS_STATE_CHANGE } from "../core/event-bus.js";
import type { EventContext } from "../core/types.js";
import { getDatabase } from "../db/database.js";

// Keep the real MQTT ingestion path and replace only the broker transport.
const transport = Object.assign(new EventEmitter(), {
  subscribe: (_topic: string, done: (err: null) => void) => done(null),
  end: (_force: boolean, done?: () => void) => done?.(),
});
vi.mock("mqtt", () => ({
  default: {
    connect() {
      queueMicrotask(() => transport.emit("connect"));
      return transport;
    },
  },
}));

it("applies tab scope to the first reading and excludes synthetic service triggers", async () => {
  const { start, connect } = isolateServer();
  connect.mockRestore();
  const createRuntime = vi.spyOn(runtime, "createAutomationRuntime");
  await start();
  const result = createRuntime.mock.results[0];
  if (result.type !== "return") throw new Error("The runtime failed to start");
  const { engine } = result.value;
  const { registry } = createRuntime.mock.calls[0][0];

  const db = getDatabase();
  db.exec(`
    INSERT INTO tabs (id, name, "order", created_at) VALUES ('water', 'Water', 1, 1);
    INSERT INTO panes (id, tab_id, pane_type, created_at) VALUES ('readings', 'water', 'sensor-panel', 1);
    INSERT INTO automation_rules (id, name, trigger_topic, authored_unrestricted, owner_tab_id, created_at)
      VALUES ('scoped', 'Scoped', '#', 0, 'water', 1), ('site', 'Site', '#', 1, NULL, 1);
  `);
  const condition = vi.fn((_context: EventContext) => true);
  const scoped = vi.fn<(context: EventContext) => void>();
  const site = vi.fn<(context: EventContext) => void>();
  engine.register({ id: "scoped", topic: "#", triggerType: "mqtt", condition, action: scoped });
  engine.register({ id: "site", topic: "#", triggerType: "mqtt", action: site });

  const idle = () => Promise.all([engine.waitForIdle("scoped", 1000), engine.waitForIdle("site", 1000)]);
  function read(topic: string, value: number, retain = false) {
    transport.emit("message", topic, Buffer.from(JSON.stringify({ value })), { retain });
    return idle();
  }

  await read("sensor/tank", 1);
  await read("sensor/tank", 2);
  await read("light/desk", 3);
  await read("sensor/tank", 4, true);

  expect(site.mock.calls.map(([c]) => c.state.value)).toEqual([1, 2, 3, 4]);
  expect(condition.mock.calls.map(([c]) => c.state.value)).toEqual([1, 2, 4]);
  expect(scoped.mock.calls.map(([c]) => c.state.value)).toEqual([1, 2, 4]);
  expect(registry.getById("sensor-tank")?.stateProvenance?.value.origin).toBe("retained");

  const { trigger } = createAutomationInteractions({ engine, bus: eventBus });
  const broadcast = vi.fn();
  eventBus.on(WS_STATE_CHANGE, broadcast);
  onTestFinished(() => { eventBus.off(WS_STATE_CHANGE, broadcast); });
  trigger("status", { value: 5 });
  await idle();
  expect(registry.getById("service-trigger")).toBeUndefined();
  expect(db.prepare("SELECT count(*) FROM device_history WHERE device_id = 'service-trigger'").pluck().get()).toBe(0);
  expect(broadcast).not.toHaveBeenCalled();

  // A real sensor can already own the synthetic ID. Its MQTT reports still
  // qualify, even when the topic also matches the named service trigger.
  const sensor = registry.upsert({
    deviceId: "service-trigger", deviceType: "sensor", topic: "service/trigger/status", state: {}, timestamp: Date.now(),
  });
  broadcast.mockClear();
  await read("service/trigger/status", 6);
  trigger("status", { value: 7 });
  await idle();

  expect(site.mock.calls.slice(4).map(([c]) => c.state)).toEqual([
    expect.objectContaining({ triggerName: "status", payload: { value: 5 } }),
    { value: 6 },
    expect.objectContaining({ triggerName: "status", payload: { value: 7 } }),
  ]);
  expect(condition.mock.calls.map(([c]) => c.state.value)).toEqual([1, 2, 4, 6]);
  expect(scoped.mock.calls.map(([c]) => c.state.value)).toEqual([1, 2, 4, 6]);
  expect(registry.getById(sensor.id)?.state).toEqual({ value: 6 });
  expect(broadcast).toHaveBeenCalledOnce();
}, 15000);
