import { EventEmitter } from "node:events";
import Database from "better-sqlite3";
import { onTestFinished, vi } from "vitest";
import { AutomationStateStore } from "../automations/automation-state-store.js";
import { CommandService } from "../automations/command-service.js";
import { ConnectorManager } from "../connectors/connector-manager.js";
import { ConnectorRegistry } from "../connectors/connector-registry.js";
import { ConnectorStore } from "../connectors/connector-store.js";
import { DeviceRegistry } from "../core/device-registry.js";
import { StateHistory } from "../core/state-history.js";
import { initSchema } from "../db/database.js";
import logger from "../logger.js";
import { MqttService } from "../mqtt/mqtt-service.js";
import { createTestAutomationEngine, type TestAutomationEngine } from "./automation-factory.js";

interface RouteServices extends TestAutomationEngine {
  db: Database.Database;
  registry: DeviceRegistry;
  mqtt: MqttService;
  modules: ConnectorRegistry;
  manager: ConnectorManager;
  commands: CommandService;
  history: StateHistory;
}

// Small route tests can spy on real methods without starting the app. Nothing
// connects to a broker, registers a command handler or loads a connector.
export function createRouteServices(): RouteServices {
  const db = new Database(":memory:");
  const bus = new EventEmitter();
  const registry = new DeviceRegistry(db, bus);
  const mqtt = new MqttService({ brokerUrl: "mqtt://unused.invalid", topics: [] }, bus);
  const modules = new ConnectorRegistry();
  const manager = new ConnectorManager(modules, new ConnectorStore(db, () => []), registry, bus);
  const commands = new CommandService({ mqttService: mqtt, connectorManager: manager, deviceRegistry: registry, logger });
  const { engine, executionLog } = createTestAutomationEngine(bus);

  onTestFinished(() => {
    engine.dispose();
    registry.dispose();
    db.close();
  });
  return { db, registry, mqtt, modules, manager, commands, engine, executionLog, history: new StateHistory(db) };
}

/** The device router reads the real service interfaces, with no device I/O. */
export function mockDeviceServices(services: RouteServices) {
  const { registry, commands, history } = services;
  return {
    registry: {
      getAll: vi.spyOn(registry, "getAll").mockReturnValue([]),
      getById: vi.spyOn(registry, "getById").mockReturnValue(undefined),
      setReportingTimeout: vi.spyOn(registry, "setReportingTimeout").mockImplementation(() => {
        throw new Error("Unexpected reporting timeout update");
      }),
    },
    commands: {
      execute: vi.spyOn(commands, "execute").mockResolvedValue({ success: true, lifecycleState: "DISPATCHED" }),
    },
    history: {
      getHistory: vi.spyOn(history, "getHistory").mockReturnValue([]),
      getHistoryRange: vi.spyOn(history, "getHistoryRange").mockReturnValue([]),
      clearDevice: vi.spyOn(history, "clearDevice").mockReturnValue(0),
      clearAll: vi.spyOn(history, "clearAll").mockReturnValue(0),
    },
  };
}

interface AutomationServices extends RouteServices {
  stateStore: AutomationStateStore;
}

/** Keep state and execution history real. Registration and firing stop at the engine. */
export function createAutomationRouteServices(history: string[] = []): AutomationServices {
  const services = createRouteServices();
  const { db, engine, executionLog } = services;
  initSchema(db);
  const stateStore = new AutomationStateStore(db);
  vi.spyOn(stateStore, "getAll");
  vi.spyOn(stateStore, "set");
  vi.spyOn(stateStore, "delete");
  vi.spyOn(stateStore, "deleteAll");
  vi.spyOn(stateStore, "deleteRows");
  vi.spyOn(stateStore, "forgetDeleted");

  vi.spyOn(engine, "register").mockReturnValue(undefined);
  vi.spyOn(engine, "unregister").mockReturnValue(undefined);
  vi.spyOn(engine, "getRule").mockReturnValue(undefined);
  vi.spyOn(engine, "fire").mockResolvedValue({ executionId: "mock-exec-id", success: true, commandResults: [] });
  vi.spyOn(services.commands, "execute").mockImplementation(() => {
    throw new Error("Unexpected command in automation route test");
  });

  // The execution log reads newest first.
  for (let i = history.length - 1; i >= 0; i--) {
    executionLog.push({
      id: `log-${i + 1}`, ruleId: history[i], ruleName: history[i], ruleType: "form",
      triggerTopic: "sensor/temp", actions: [], duration: 1, timestamp: (history.length - i) * 1000, success: i === 0,
    });
  }
  vi.spyOn(executionLog, "getByRuleId");
  vi.spyOn(executionLog, "list");
  return { ...services, stateStore };
}

interface RuleRows {
  db: Database.Database;
  rows: Record<string, unknown>[];
  changes: number;
  lastRun(fragment: string): { sql: string; args: unknown[] } | undefined;
}

/**
 * Feed legacy rule rows and record attempted writes without persisting them.
 * Keep SQLite's transaction and statement interfaces. The project save suite
 * separately verifies persistence and rollback against the real schema.
 */
export function createRuleRows(): RuleRows {
  const db = new Database(":memory:");
  onTestFinished(() => { db.close(); });
  const runs: Array<{ sql: string; args: unknown[] }> = [];
  const rules: RuleRows = {
    db, rows: [], changes: 1,
    lastRun: fragment => runs.findLast(run => run.sql.includes(fragment)),
  };
  const prepare = db.prepare.bind(db);
  vi.spyOn(db, "prepare").mockImplementation(sql => {
    const statement = prepare("SELECT 1");
    vi.spyOn(statement, "all").mockImplementation(() => rules.rows);
    vi.spyOn(statement, "get").mockImplementation(id => rules.rows.find(row => row.id === id));
    vi.spyOn(statement, "run").mockImplementation((...args) => {
      runs.push({ sql, args });
      return { changes: rules.changes, lastInsertRowid: 0 };
    });
    return statement;
  });
  return rules;
}
