import path from "node:path";
import { config } from "../config.js";
import logger from "../logger.js";
import { eventBus, COMMAND_LIFECYCLE_TRANSITION } from "../core/event-bus.js";
import { ACK_TOPIC_FILTER } from "../mqtt/command-routing.js";
import { MqttService } from "../mqtt/mqtt-service.js";
import { CommandResultCollector } from "../automations/command-result-collector.js";
import { PendingCommandTracker } from "../automations/pending-command-tracker.js";
import { CommandHistoryStore } from "../automations/command-history-store.js";
import { regeneratePasswordFile } from "../auth/mqtt-credential-service.js";
import { MosquittoConfigWriter } from "../mqtt/mosquitto-config-writer.js";
import { MosquittoReloader } from "../mqtt/mosquitto-reloader.js";
import { BrokerVerifier } from "../mqtt/broker-verifier.js";
import { MqttProvisioningService } from "../mqtt/mqtt-provisioning-service.js";
import type { Database } from "better-sqlite3";
import type { DeviceRegistry } from "../core/device-registry.js";

/** The tracker used on dispatch must also receive observations from MQTT. */
export function createMessaging(db: Database, registry: DeviceRegistry) {
  // Single source for the acknowledgement response-topic space. The raw-publish
  // policy derives its reserved system prefix from this same value so the denied
  // namespace cannot drift from the forged-ack surface the ingestion path trusts.
  const ackTopicFilter = ACK_TOPIC_FILTER;

  // Durable command history (phase-1). Sole owner of command_records /
  // command_transitions. The tracker below stays DB-free and reports transitions
  // through the composition adapter, which owns the store write.
  const commandHistoryStore = new CommandHistoryStore(db, (event) => {
    // Forwarded only after the durable write commits (Req 7.5); the WS server
    // maps it to the "command-lifecycle" client message.
    eventBus.emit(COMMAND_LIFECYCLE_TRANSITION, event);
  });

  // Restart reconciliation: a command still non-terminal in durable history
  // cannot have a live in-memory tracker entry after a restart. Mark such
  // records terminally FAILED/interrupted — never replay a physical command.
  // Runs after migrations (already applied by getDatabase) and before serving.
  // Idempotent across repeated startups.
  const reconciledInterrupted = commandHistoryStore.reconcileInterrupted(Date.now());
  if (reconciledInterrupted > 0) {
    logger.warn(
      { reconciledInterrupted },
      "Reconciled interrupted commands from a prior run (no physical replay)",
    );
  }

  // Per-execution Command_Result sink; also the source of the active execution
  // context that stamps command provenance. Created early so CommandService can
  // read it through the narrow ExecutionContextProvider boundary (design §2.3).
  const collector = new CommandResultCollector();

  // Tracker correlates MQTT acknowledgements/observations back to dispatched
  // commands; injected into both the CommandService (register) and the MQTT
  // ingestion path (route/observeState). Its intermediate ACKNOWLEDGED milestone
  // is persisted via this composition adapter (the tracker never touches SQLite).
  const pendingCommandTracker = new PendingCommandTracker({
    onTransition: (ev) => commandHistoryStore.recordIntermediate(ev),
  });

  const mqttService = new MqttService(
    {
      brokerUrl: config.mqttBrokerUrl,
      topics: config.mqttTopics,
      ackTopicFilter,
      discoveryIgnoredTopicSuffixes: config.mqttDiscoveryIgnoredTopicSuffixes,
      // Reserved Automation Event namespace (phase-1 Req 6.1, 6.7). Ingested as
      // versioned envelopes, never device discovery.
      automationEventTopicFilter: "aeolus/events/#",
    },
    eventBus,
    { deviceRegistry: registry, ackRouter: pendingCommandTracker },
  );
  return { mqttService, pendingCommandTracker, commandHistoryStore, collector, ackTopicFilter };
}

export function createProvisioning(mqttService: MqttService) {
  // In a shared-volume deployment the broker config lives on a volume mounted
  // into both the backend and the broker at the same path; MQTT_CONFIG_FILE
  // points the writer at it (and MQTT_PASSWORD_FILE at the shared password file).
  const projectDir = process.env.AEOLUS_PROJECT_DIR || process.cwd();
  const configWriter = new MosquittoConfigWriter({
    configPath:
      process.env.MQTT_CONFIG_FILE || path.resolve(projectDir, "mosquitto", "mosquitto.conf"),
  });
  const reloader = new MosquittoReloader();
  const brokerVerifier = new BrokerVerifier({
    brokerUrl: config.mqttBrokerUrl,
    budgetMs: config.mqttProvisioningVerify.budgetMs,
    pollIntervalMs: config.mqttProvisioningVerify.pollIntervalMs,
    connectTimeoutMs: config.mqttProvisioningVerify.connectTimeoutMs,
  });
  // Managed MQTT security is a supported capability, not a feature flag. The
  // standard Compose deployment always supplies both live broker paths. A raw
  // source-run intentionally does not: without a shared broker config/password
  // path there is nothing safe or useful for Aeolus to manage.
  const brokerManagementAvailable = Boolean(
    process.env.MQTT_CONFIG_FILE && process.env.MQTT_PASSWORD_FILE,
  );
  const provisioningService = new MqttProvisioningService(mqttService, configWriter, reloader, {
    verifier: brokerVerifier,
    enabled: brokerManagementAvailable,
  });
  return { provisioningService, brokerManagementAvailable };
}

/** Managed provisioning already rebuilt the password file. Otherwise rebuild
 * it here. A broker reload is still required to enforce revoked credentials. */
export function applyRestoredRevocations(
  { provisioningService, brokerManagementAvailable }: ReturnType<typeof createProvisioning>,
  revoked: readonly string[],
) {
  if (revoked.length > 0) {
    if (!brokerManagementAvailable) regeneratePasswordFile();
    const level = provisioningService.getStatus().level;
    logger.warn(
      { usernames: revoked, level, reloadStrategy: process.env.MQTT_RELOAD_STRATEGY ?? "none" },
      level === "open"
        ? "MQTT device credentials revoked after the database backup were removed again, but the broker is in open mode and checks no password"
        : "MQTT device credentials revoked after the database backup were removed again and the broker password file rewritten without them; the broker refuses them once it has reloaded the file",
    );
  }
}
