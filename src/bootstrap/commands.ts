import logger from "../logger.js";
import { eventBus } from "../core/event-bus.js";
import { ConnectorRegistry } from "../connectors/connector-registry.js";
import { ConnectorManager } from "../connectors/connector-manager.js";
import { ConnectorStore } from "../connectors/connector-store.js";
import { BUNDLED_CONNECTOR_MODULES } from "../connectors/bundled.js";
import { migrateLegacyHueCredentials } from "../connectors/migrate-legacy-hue.js";
import { CommandService, handlePublish, handleToggle, handleDeviceAction, handleLog, handleDelay, handleWebhook } from "../automations/command-service.js";
import { createBuiltinConditionRegistry } from "../automations/condition-registry.js";
import { currentExecutionContext } from "../automations/execution-context.js";
import { createCollectionOwnershipStore } from "../auth/collection-ownership-store.js";
import { createDeviceExposureResolver } from "../auth/device-exposure-resolver.js";
import { createAutomationScopeResolver } from "../automations/automation-scope-resolver.js";
import type { Database } from "better-sqlite3";
import type { DeviceRegistry } from "../core/device-registry.js";
import type { SecretFieldLookup } from "../secrets/secret-store.js";
import type { createMessaging } from "./messaging.js";

type Messaging = ReturnType<typeof createMessaging>;

/** Wire each dispatch dependency before restoring any stored connector. */
export function createCommandPipeline(
  db: Database,
  registry: DeviceRegistry,
  connectorSecretFields: SecretFieldLookup,
  { mqttService, pendingCommandTracker, commandHistoryStore }: Pick<Messaging, "mqttService" | "pendingCommandTracker" | "commandHistoryStore">,
) {
  const connectorStore = new ConnectorStore(db, connectorSecretFields);
  const connectorRegistry = new ConnectorRegistry();
  const connectorManager = new ConnectorManager(connectorRegistry, connectorStore, registry, eventBus);

  for (const mod of BUNDLED_CONNECTOR_MODULES) connectorRegistry.register(mod);

  migrateLegacyHueCredentials(connectorStore);

  // Automation authorization scope. Resolves each automation's runtime authority
  // (unrestricted for admin-authored rules; scoped to the owning tab's devices
  // and collections for non-admin-authored rules). Shared by the CommandService
  // (dispatch enforcement) and the Sandbox (device/Data Store injection). The
  // device-exposure resolver and collection-ownership store are also reused by
  // the HTTP and WebSocket permission checks in the entry point.
  const collectionOwnershipStore = createCollectionOwnershipStore();
  const deviceExposureResolver = createDeviceExposureResolver(registry);
  const automationScopeResolver = createAutomationScopeResolver(
    deviceExposureResolver,
    collectionOwnershipStore,
  );

  const commandService = new CommandService({
    mqttService,
    connectorManager,
    logger,
    deviceRegistry: registry,
    pendingCommandTracker,
    scopeResolver: automationScopeResolver,
    commandHistoryStore,
    // Narrow, read-only view of the active automation execution (design §2.3).
    // Reads the execution-context ALS set by the AutomationEngine; commands
    // outside an automation see undefined. CommandService never couples to the
    // automation runtime.
    executionContext: { current: () => currentExecutionContext() },
  });

  // Register built-in action handlers
  commandService.registerHandler("publish", handlePublish);
  commandService.registerHandler("toggle", handleToggle);
  commandService.registerHandler("device_action", handleDeviceAction);
  commandService.registerHandler("log", handleLog);
  commandService.registerHandler("delay", handleDelay);
  commandService.registerHandler("webhook", handleWebhook);

  // Condition Registry — register built-in condition factories
  const conditionRegistry = createBuiltinConditionRegistry();

  // Wire registries into ConnectorManager so contributed handlers are registered on restore
  connectorManager.setRegistries(commandService, conditionRegistry);
  // Wire the live MqttService into ConnectorManager so ActionRouter can publish MQTT
  // device commands. Without this, generic MQTT device dispatch reports "broker not
  // connected" even while mqttService is connected (pre-promotion-release-gates gate 3).
  connectorManager.setMqttService(mqttService);
  return {
    connectorRegistry, connectorManager, collectionOwnershipStore, deviceExposureResolver,
    automationScopeResolver, commandService, conditionRegistry,
  };
}
