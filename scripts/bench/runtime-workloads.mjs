import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { createDeviceExposureResolver } from "../../src/auth/device-exposure-resolver.ts";
import { CommandHistoryStore } from "../../src/automations/command-history-store.ts";
import { CommandService, restSource } from "../../src/automations/command-service.ts";
import { Sandbox } from "../../src/automations/sandbox.ts";
import { DeviceRegistry } from "../../src/core/device-registry.ts";
import { DataStore } from "../../src/data-store/data-store.ts";
import logger from "../../src/logger.ts";
import { readTabInventory } from "../../src/tabs/tab-inventory.ts";
import { fanout } from "./socket-fanout.mjs";
import { measure } from "./measurements.mjs";

export async function runWorkloads(db, samples, timings) {
  const bus = new EventEmitter();
  const registry = new DeviceRegistry(db, bus);
  const exposure = createDeviceExposureResolver(registry, db);
  const store = new DataStore(db, bus);
  const add = i => registry.registerDevice({
    id: `unit-${i}`, name: `Sensor ${i}`, state: { level: i }, lastSeen: 1,
    type: "sensor", capabilities: [], integration: "mqtt", topic: `bench/${i}`,
  });
  try {
    db.exec(`
      INSERT INTO tabs(id, name, "order", created_at) VALUES ('water', 'Water', 0, 1);
      INSERT INTO panes(id, tab_id, pane_type, created_at) VALUES ('panel', 'water', 'sensor-panel', 1);
      INSERT INTO groups(id, name, created_at) VALUES ('reader', 'Reader', 1), ('other', 'Other', 1);
      INSERT INTO group_tab_assignments(group_id, tab_id, permission) VALUES ('reader', 'water', 'read');
      INSERT INTO users(id, username, password_hash, role, group_id, created_at) VALUES
        ('reader', 'reader', 'unused', 'user', 'reader', 1), ('other', 'other', 'unused', 'user', 'other', 1);
    `);
    add(0);
    const history = new CommandHistoryStore(db);
    let dispatched = 0;
    const commands = new CommandService({
      logger, commandHistoryStore: history, deviceRegistry: registry,
      mqttService: { isConnected: () => false },
      connectorManager: { getAcknowledgementCapability: () => ({ supported: false }) },
    });
    // Only a synthetic handler is registered. No live connector or MQTT service exists.
    commands.registerHandler("device_action", async () => { dispatched++; });
    const sandbox = new Sandbox({ commandService: commands, deviceRegistry: registry });
    const context = { deviceId: "unit-0", topic: "bench/0", state: { level: 0 }, timestamp: 1 };
    timings.logicRun = await measure(samples, () => sandbox.execute(
      'if (devices.list().length !== 1) throw new Error("Missing sensor");', context, "bench",
    ), result => assert.equal(result.success, true, "Automation Logic could not run. Check the native isolated-vm build."));
    assert.equal(dispatched, 0);
    timings.dispatch = await measure(samples, () => commands.execute(
      { type: "device_action", target: "unit-0", params: {} }, restSource(), undefined, "dispatch",
    ), (result, i) => {
      assert.equal(result.success, true);
      assert.equal(dispatched, i + 1, "Unexpected dispatch count");
      assert.deepEqual(history.get(result.commandId).transitions.map(t => t.toState), ["REQUESTED", "DISPATCHED"]);
    });

    for (const clients of [1, 5, 20]) {
      timings[`websocket${clients}`] = await fanout({ db, registry, exposure, samples, clients });
    }
    store.enable({ enabled: true, maxStorageMb: 10, maxRecordsPerCollection: 5000, maxCollections: 5 });
    const write = i => store.write("tank", { level: i }, { timestamp: i + 1 });
    db.transaction(() => {
      for (let i = 0; i < 1000; i++) write(i);
    })();
    timings.historyRead = await measure(samples, () => store.query("tank", { limit: 100 }), page => {
      assert.equal(page.total, 1000);
      assert.equal(page.records.length, 100);
      assert.equal(page.records[0].payload.level, 999);
    });
    timings.historyWrite = await measure(samples, i => write(i + 1000), (_, i) => {
      const page = store.query("tank", { limit: 1 });
      assert.equal(page.total, 1001 + i);
      assert.equal(page.records[0].payload.level, 1000 + i);
    });

    for (const count of [100, 500, 1000]) {
      db.transaction(() => {
        for (let i = registry.getAll().length; i < count; i++) add(i);
      })();
      timings[`inventory${count}`] = await measure(samples, () => readTabInventory(db, { registry, exposure }), inventory => {
        assert.equal(inventory.devices.length, count);
        assert.ok(inventory.devices.every(d => d.tabIds.length === 1 && d.tabIds[0] === "water"));
      });
    }
  } finally {
    store.dispose();
    registry.dispose();
  }
}
