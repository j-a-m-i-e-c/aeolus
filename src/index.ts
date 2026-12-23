// src/index.ts — Aeolus backend entry point

import express from "express";
import cookieParser from "cookie-parser";
import { createServer } from "node:http";
import path from "node:path";
import { config } from "./config.js";
import logger from "./logger.js";
import { getDatabase, closeDatabase } from "./db/database.js";
import { eventBus, DECLARED_EVENT_OUTCOME, EVENT_DISPATCH_OUTCOME, EVENT_BROKER_COPY_FAILED, DEVICE_STATE_CHANGE, AUTOMATION_STATE_CHANGE, WS_STATE_CHANGE, MQTT_RAW_MESSAGE, AUTOMATION_FIRED, AUTOMATION_COMPLETED, DATA_STORE_WRITE, DATA_STORE_COLLECTION_DELETED, COMMAND_LIFECYCLE_TRANSITION, AUTOMATION_EVENT, SHARED_STATE_CHANGE, CONFIGURATION_INVALIDATED } from "./core/event-bus.js";
import { DeviceRegistry } from "./core/device-registry.js";
import { MqttService } from "./mqtt/mqtt-service.js";
import { createPrivateTopicStore } from "./mqtt/private-topic-store.js";
import { AutomationEngine } from "./automations/automation-engine.js";
import { ConnectorRegistry } from "./connectors/connector-registry.js";
import { ConnectorManager } from "./connectors/connector-manager.js";
import { ConnectorStore } from "./connectors/connector-store.js";
import { BUNDLED_CONNECTOR_MODULES, secretFieldLookup } from "./connectors/bundled.js";
import { migrateLegacyHueCredentials } from "./connectors/migrate-legacy-hue.js";
import { CommandService, handlePublish, handleToggle, handleDeviceAction, handleLog, handleDelay, handleWebhook } from "./automations/command-service.js";
import { ConditionRegistry } from "./automations/condition-registry.js";
import { ExecutionLog } from "./automations/execution-log.js";
import { ExecutionRecorder } from "./automations/execution-recorder.js";
import { CommandResultCollector } from "./automations/command-result-collector.js";
import { PendingCommandTracker } from "./automations/pending-command-tracker.js";
import { CommandHistoryStore } from "./automations/command-history-store.js";
import { buildCommandEvidence, describeRung } from "./automations/command-lifecycle.js";
import { currentExecutionContext } from "./automations/execution-context.js";
import { AutomationEventService } from "./automations/automation-event-service.js";
import { Sandbox } from "./automations/sandbox.js";
import { AutomationStateStore } from "./automations/automation-state-store.js";
import { WsServer } from "./websocket/ws-server.js";
import type { WsEventMapping, BroadcastEnvelope } from "./websocket/ws-server.js";
import { createDeviceRoutes } from "./api/routes/device.routes.js";
import { createCommandRoutes } from "./api/routes/command.routes.js";
import { createStateRoutes } from "./api/routes/state.routes.js";
import { createHealthRoutes } from "./api/routes/health.routes.js";
import { createProxyTrust, untrustedForwardingNotice } from "./api/proxy-trust.js";
import { SecretsUnavailableError } from "./secrets/errors.js";
import { startSecrets } from "./secrets/startup.js";
import { installMachineAccess, startMachineAccess } from "./access/service.js";
import { createMqttRoutes } from "./api/routes/mqtt.routes.js";
import { createAutomationRoutes, loadUiRules, automationExists, registerUiRule } from "./api/routes/automation.routes.js";
import { createActivationService, type EmissionEligibility, type EmittingRun } from "./project-deployments/activation-service.js";
import { createConnectorRoutes } from "./api/routes/connector.routes.js";
import { createResourceOwnershipStore } from "./auth/resource-ownership-store.js";
import { createCollectionOwnershipStore } from "./auth/collection-ownership-store.js";
import { createDataStoreVisibility } from "./websocket/data-store-visibility.js";
import { createDeviceExposureResolver } from "./auth/device-exposure-resolver.js";
import { createAutomationScopeResolver } from "./automations/automation-scope-resolver.js";
import { createPermissionResolver } from "./auth/permission-resolver.js";
import { requireDevicePermission, requireAutomationPermission } from "./auth/auth-middleware.js";
import type { PermissionLevel } from "./auth/permission-service.js";

import { requestLogger } from "./api/middleware/request-logger.js";
import { urlCredentialGuard } from "./api/middleware/url-credential-guard.js";
import { errorHandler } from "./api/middleware/error-handler.js";
import { corsMiddleware } from "./api/middleware/cors-config.js";
import { apiRateLimiter } from "./api/middleware/rate-limiter.js";
import { authenticate } from "./auth/auth-middleware.js";
import { createPublicDemoGuard } from "./demo/public-demo-guard.js";
import { createDemoScrubMiddleware } from "./demo/demo-scrub.js";
import { createDemoRuleAccessReader } from "./demo/demo-rule-access.js";
import { createAuthRoutes } from "./api/routes/auth.routes.js";
import { ensureBackendCredential, regeneratePasswordFile } from "./auth/mqtt-credential-service.js";

import { createSystemRoutes } from "./api/routes/system.routes.js";
import { createProjectApiRoutes } from "./api/routes/project-api.routes.js";
import { createProjectApiStore } from "./project-api/publication-store.js";
import { createApiAccessStore } from "./project-api/access-store.js";
import { automationStateReader, createDisabledExposedApiRouter, createExposedApiRouter } from "./project-api/exposed-router.js";
import { createRequestLimiter } from "./project-api/request-limits.js";
import { resolveTryTarget } from "./project-api/try-request.js";
import { createAutomationPackageRoutes, createProjectPackageRoutes } from "./api/routes/project-package.routes.js";
import { createRoleBindings } from "./project-package/role-bindings.js";
import { createDeploymentStore } from "./project-deployments/deployment-store.js";
import { createDeploymentRoutes } from "./api/routes/deployment.routes.js";
import { createEventSubscriptionRoutes } from "./api/routes/event-subscription.routes.js";
import { createEventContractsRoutes } from "./api/routes/event-contracts.routes.js";
import type { AdmitResult } from "./automations/execution-gate.js";
import type { Rule } from "./core/types.js";
import { TrustedEventDispatcher } from "./automations/trusted-event-dispatcher.js";
import { EventRateLimiter } from "./automations/event-rate-limiter.js";
import { reconcileEventSubscriptions } from "./event-subscriptions/re-evaluation.js";
import { createLayoutRoutes } from "./api/routes/layout.routes.js";
import { createDataStoreRoutes } from "./api/routes/data-store.routes.js";
import { createSharedStateRoutes } from "./api/routes/shared-state.routes.js";
import { createProvisioningRoutes } from "./api/routes/provisioning.routes.js";
import { StateHistory } from "./core/state-history.js";
import { createHousekeeping } from "./core/housekeeping.js";
import { createRetentionSettings } from "./core/retention-settings.js";
import { DataStore } from "./data-store/data-store.js";
import { SharedStateStore } from "./shared-state/shared-state-store.js";
import { MosquittoConfigWriter } from "./mqtt/mosquitto-config-writer.js";
import { MosquittoReloader } from "./mqtt/mosquitto-reloader.js";
import { BrokerVerifier } from "./mqtt/broker-verifier.js";
import { MqttProvisioningService } from "./mqtt/mqtt-provisioning-service.js";
import { metricsService } from "./metrics/metrics-service.js";
import { metricsMiddleware } from "./metrics/metrics-middleware.js";
import { createPrometheusMetricsRoute, createMetricsSummaryRoute } from "./api/routes/metrics.routes.js";
import { configuredMetricsToken } from "./metrics/metrics-auth.js";
import { MetricsHistoryService } from "./metrics/metrics-history-service.js";


const startTime = Date.now();

async function main(): Promise<void> {
  logger.info("Starting Aeolus...");

  // 1. Database
  const db = getDatabase();

  // 1b. Keyring and stored secrets (H2): find the keyring, or create one only for a
  // database that has never had one; encrypt any plaintext secrets; then every secret
  // read and write goes through the keyring. A database bound to a missing or different
  // keyring, or holding plaintext after encryption, must not start (fail closed).
  const connectorSecretFields = secretFieldLookup(BUNDLED_CONNECTOR_MODULES);
  let secrets: ReturnType<typeof startSecrets>;
  try {
    secrets = startSecrets(db, config.dbPath, connectorSecretFields);
    logger.info(
      { keyring: secrets.paths.keyringFile, installationId: secrets.keyring.installationId, keys: secrets.keyring.keys.map((key) => key.id), outcome: secrets.outcome },
      secrets.outcome === "create-keyring-and-bind"
        ? "Created a new keyring for this installation. Back it up separately from the database: aeolus-secrets backup"
        : "Keyring loaded",
    );
    if (secrets.rotation.action === "completed") {
      logger.warn(
        { fromKeyId: secrets.rotation.fromKeyId, toKeyId: secrets.rotation.toKeyId },
        "Completed an interrupted key rotation after verifying every stored secret under the new key. Back up the keyring: aeolus-secrets backup",
      );
    } else if (secrets.rotation.action === "pending-unused") {
      logger.warn(
        { pendingKeyId: secrets.rotation.pendingKeyId },
        "A key rotation was interrupted before re-encryption; the previous key stays active. Stop the backend and run aeolus-secrets rotate to finish it",
      );
    }
    const { migration } = secrets;
    if (migration.outcome === "migrated") {
      logger.warn(
        { settings: migration.encrypted.settings, connectorFields: migration.encrypted.connectorFields, cleaned: migration.cleaned },
        "Encrypted the stored secrets. Older database backups, snapshots and copies still hold them in plaintext; see docs/reference/operations.md (Secrets at rest)",
      );
      if (migration.plaintextCopies.length > 0) {
        logger.warn({ files: migration.plaintextCopies }, "These older copies beside the database predate encryption and may hold plaintext secrets. They were not deleted");
      }
    }
    if (migration.clearedPlaceholders.length > 0) {
      logger.warn({ locations: migration.clearedPlaceholders }, "A connector stored the placeholder ******** instead of its secret; it was cleared. Enter the secret again in the dashboard");
    }
    if (!migration.cleaned) logger.warn("The post-encryption VACUUM and WAL truncation did not complete; it is retried at the next start");
    if (migration.unknownConnectorTypes > 0) {
      logger.warn({ count: migration.unknownConnectorTypes }, "Connector instances of unregistered types were not examined for secrets");
    }
  } catch (error) {
    if (error instanceof SecretsUnavailableError) logger.fatal({ error: error.message }, "Refusing to start: stored secrets are unavailable");
    throw error;
  }

  // 1c. Machine-access journal (H3a), after H2 has settled the keyring and before any
  // route is mounted: verify the journal against the database, replay withdrawals the
  // database missed, and suspend machine access if it cannot be trusted. Project API
  // requests are served only after this has decided.
  const machineAccessService = startMachineAccess(db, {
    secretsDir: secrets.paths.dir,
    keyringFile: secrets.paths.keyringFile,
    keyring: secrets.keyring,
  });
  installMachineAccess(machineAccessService);
  {
    const status = machineAccessService.status();
    if (status.suspended) {
      logger.error(
        { reason: status.reason, credentials: status.invalidates.credentials, grants: status.invalidates.grants, eventApprovals: status.invalidates.eventApprovals },
        "Machine access is suspended: Project API callers get 503 until an admin runs access recovery (Endpoints, or aeolus-secrets access-recovery)",
      );
    } else {
      logger.info("Machine-access journal verified");
    }
    if (machineAccessService.startupOutcome().restoreDetected) {
      logger.error("A restored database was detected: account, password, session and credential withdrawals made after the backup were applied again (H3b)");
    }
  }

  // 2. Device Registry
  const registry = new DeviceRegistry(db, eventBus);
  registry.loadFromDb();

  // 2b. State History
  const stateHistory = new StateHistory(db, config.stateHistoryMax, config.historyRecordInterval);

  // 2c. Ensure backend MQTT credential exists (for future use when anonymous is disabled)
  await ensureBackendCredential();

  // 3. MQTT Service
  // Single source for the acknowledgement response-topic space. The raw-publish
  // policy derives its reserved system prefix from this same value so the denied
  // namespace cannot drift from the forged-ack surface the ingestion path trusts.
  const ackTopicFilter = "aeolus/acks/#";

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
    onTransition: (ev) => {
      if (!ev.commandId) return;
      try {
        // An ack proves the device received the command, so if the durable
        // record is still at REQUESTED (the ack raced ahead of the CommandService
        // DISPATCHED write), record the implied DISPATCHED first so ACKNOWLEDGED
        // is a valid transition regardless of ordering (Req 3.5). The store's
        // idempotency guard drops any duplicate DISPATCHED written later.
        if (commandHistoryStore.currentState(ev.commandId) === "REQUESTED") {
          commandHistoryStore.transition({
            commandId: ev.commandId,
            toState: "DISPATCHED",
            timestamp: ev.timestamp,
            terminal: false,
            details: buildCommandEvidence({
              reason: "Inferred from the device's reply, which arrived before the dispatch was recorded",
            }),
          });
        }
        commandHistoryStore.transition({
          commandId: ev.commandId,
          toState: ev.toState,
          timestamp: ev.timestamp,
          terminal: false,
          details: buildCommandEvidence({ reason: describeRung(ev.toState) }),
        });
      } catch (err) {
        logger.error(
          { commandId: ev.commandId, error: (err as Error).message },
          "Failed to persist intermediate command transition",
        );
      }
    },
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

  // 3b. MQTT Provisioning Service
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
  if (brokerManagementAvailable) {
    await provisioningService.initialize();
  } else {
    logger.info("MQTT broker management unavailable in this runtime (live broker paths not configured)");
  }
  // H3b: device credentials the journal removed again from a restored database. The
  // password file was rebuilt above from the replayed database; the broker refuses them
  // only once it has reloaded it, which this does not confirm.
  {
    const revoked = machineAccessService.startupOutcome().revokedMqttUsernames;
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

  // 4. Connector Framework (needed before CommandService)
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
  // the resource-level authorization wiring below.
  const collectionOwnershipStore = createCollectionOwnershipStore();
  const deviceExposureResolver = createDeviceExposureResolver(registry);
  const automationScopeResolver = createAutomationScopeResolver(
    deviceExposureResolver,
    collectionOwnershipStore,
  );

  // 5. Command Service, Execution Log, and Sandbox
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
  const conditionRegistry = new ConditionRegistry();
  conditionRegistry.registerCondition("value_above", (v) => (context) => Number((context.state as Record<string, unknown>).value) > Number(v));
  conditionRegistry.registerCondition("value_below", (v) => (context) => Number((context.state as Record<string, unknown>).value) < Number(v));
  conditionRegistry.registerCondition("equals", (v) => (context) => String((context.state as Record<string, unknown>).value) === v);

  // Wire registries into ConnectorManager so contributed handlers are registered on restore
  connectorManager.setRegistries(commandService, conditionRegistry);
  // Wire the live MqttService into ConnectorManager so ActionRouter can publish MQTT
  // device commands. Without this, generic MQTT device dispatch reports "broker not
  // connected" even while mqttService is connected (pre-promotion-release-gates gate 3).
  connectorManager.setMqttService(mqttService);
  await connectorManager.restoreFromStore();

  const executionLog = new ExecutionLog(200, db);

  const stateStore = new AutomationStateStore(db);
  stateStore.loadFromDb();

  // 6b. Shared State — durable current values shared between automations
  // (ADR-0016). Constructed BEFORE the Data Store and independently of it: Shared
  // State is a core state facility, so it must be available whether or not the
  // operator has enabled historical Collections.
  const sharedStateStore = new SharedStateStore(db, eventBus);

  // 6c. Data Store — optional historical Collections. Receives the Shared State
  // store so its deprecated bucket aliases delegate to the one authoritative
  // implementation instead of holding a second copy.
  const dataStore = new DataStore(db, eventBus, undefined, sharedStateStore);
  if (dataStore.isEnabled()) {
    dataStore.startRetentionTimer();
  }

  // History retention (src/core/housekeeping.ts), using the periods an admin sets on
  // the System page (execution logs default to 7 days). Command evidence is never
  // pruned. Runs at startup, every six hours, and on an admin retention change.
  // It also covers Data Store retention if the store was enabled after boot.
  const retentionSettings = createRetentionSettings(db);
  const housekeeping = createHousekeeping({
    executionLog,
    retention: () => retentionSettings.get(),
    dataStore,
    logger,
  });
  housekeeping.start();

  // 7. Automation Engine (with sandbox, command service, collector, and the
  // single Execution_Owner that records history/metrics/completion/audit).
  // `collector` is created earlier (it also backs the execution-context provider).

  // Safe automation-to-automation event emitter over the reserved MQTT namespace
  // (phase-1 Req 6). Publishes only inside aeolus/events/<ruleId>/...; never a
  // Verified Command. Declared events (F3-E1) may be emitted only by the active,
  // running generation; the activation service below decides that. It is called only
  // while Logic runs, after `activation` is initialised.
  // F3-E2-C3: the trusted path. Only events.emit reaches the dispatcher; it delivers a declared
  // event to approved subscriptions in-process, never through the broker. It is enabled after
  // the journal, subscription reconciliation and registration below.
  const trustedEventDispatcher: TrustedEventDispatcher = new TrustedEventDispatcher({
    db,
    engine: {
      getRule: (id: string): Rule | undefined => engine.getRule(id),
      submitTrustedDelivery: (...args: Parameters<AutomationEngine["submitTrustedDelivery"]>): AdmitResult => engine.submitTrustedDelivery(...args),
    },
    // A restore lease holds the consumer from its start, before its drain pauses it.
    consumerState: (id) => (activation.restoring(id) ? "restoring" : activation.status(id)?.state ?? null),
    suspended: () => machineAccessService.suspended(),
    reevaluate: () => { reconcileEventSubscriptions(db); },
    count: (outcome) => eventBus.emit(EVENT_DISPATCH_OUTCOME, { outcome }),
  });
  const automationEventService = new AutomationEventService({
    mqttService, logger,
    emissionEligibility: (automationId: string, run: EmittingRun): EmissionEligibility =>
        activation.eventEmissionEligibility(automationId, run),
    dispatcher: trustedEventDispatcher,
    rateLimiter: new EventRateLimiter(),
    count: (outcome) => eventBus.emit(DECLARED_EVENT_OUTCOME, { outcome }),
    countBrokerFailure: (kind) => eventBus.emit(EVENT_BROKER_COPY_FAILED, { kind }),
  });

  // Package device-role bindings (F1): read by roles.device() and the enable guard.
  const roleBindings = createRoleBindings(db, (id) => registry.getById(id));
  // Deployment history (F2-D1, ADR-0028): every deployable save records its content.
  const deployments = createDeploymentStore(db);
  const sandbox = new Sandbox({ commandService, deviceRegistry: registry, stateStore, dataStore, sharedStateStore, collector, scopeResolver: automationScopeResolver, automationEventService, commandHistoryStore, roleBindings, onStateChange: (ruleId, key, value) => {
    eventBus.emit(AUTOMATION_STATE_CHANGE, { ruleId, key, value });
  } });

  const executionRecorder = new ExecutionRecorder({ eventBus, executionLog, logger });
  const engine = new AutomationEngine(eventBus, {
    sandbox,
    commandService: commandService,
    scopeResolver: automationScopeResolver,
    executionRecorder,
    collector,
  });
  // The one activation authority (F2-D2): startup and every route share it, so runtime
  // status is one view. Startup registers each enabled automation from its verified
  // active deployment; it fires nothing and replays nothing.
  const activation = createActivationService({
    db, engine, deployments,
    register: (row, generation, extras) => registerUiRule(engine, registry, commandService, row as Parameters<typeof registerUiRule>[3], conditionRegistry, generation, extras),
  });
  // F3-E2 (§6a step 3): the journal was verified and replayed above; end every event approval
  // that no longer matches the active deployments, journaled, before anything registers.
  reconcileEventSubscriptions(db);
  loadUiRules(engine, db, registry, commandService, conditionRegistry, deployments, activation);
  trustedEventDispatcher.enable();


  // 7b. Initialize MetricsService
  metricsService.initialize({
    eventBus,
    getDeviceCount: () => registry.getAll().length,
    getRuleCount: () => engine.ruleCount,
  });

  // 7c. Initialize MetricsHistoryService (after DataStore and MetricsService)
  const metricsHistoryService = new MetricsHistoryService({
    dataStore,
    registry: metricsService.getRegistry(),
    logger,
  });
  metricsHistoryService.start();

  // 7d. Wire MQTT events to device registry
  eventBus.on(DEVICE_STATE_CHANGE, (event) => {
    const device = registry.upsert(event);
    stateHistory.record(device.id, event.state, event.timestamp);
  });

  // 8. Connect MQTT — never blocks startup. If the broker is unavailable at boot
  // (a common Compose/boot race), the service enters a background reconnection
  // loop and recovers automatically once the broker is reachable, rather than
  // leaving a healthy-looking backend permanently MQTT-disconnected.
  await mqttService.connectWithRetry();

  // 9. Express app
  const app = express();
  app.disable("x-powered-by"); // Don't advertise the framework

  // Trust only an explicitly configured number of reverse-proxy hops. The
  // hosted public demo always has exactly one adjacent cloudflared hop. Normal
  // installs default to 0; operators serving Aeolus through one local Caddy/nginx
  // proxy can set TRUST_PROXY_HOPS=1 so secure-cookie detection and per-client
  // rate limiting use the forwarded request metadata safely.
  // A hop is trusted only if it is within the hop count AND comes from a trusted
  // address (src/api/proxy-trust.ts), so a client reaching the backend directly can
  // never set X-Forwarded-For or X-Forwarded-Proto. The hosted demo's tunnel reaches
  // the backend over its private bridge network, which has no published ports.
  const trustedProxyHops = config.publicDemo.enabled ? 1 : config.trustedProxyHops;
  const proxyTrust = createProxyTrust(
    trustedProxyHops,
    config.publicDemo.enabled && !process.env.TRUSTED_PROXY_ADDRESSES ? "loopback,uniquelocal" : config.trustedProxyAddresses,
  );
  app.set("trust proxy", proxyTrust.setting);
  app.use(untrustedForwardingNotice(proxyTrust));

  // Prometheus metrics endpoint (closed until METRICS_TOKEN is set) — BEFORE authenticate (uses its own bearer token auth)
  app.use(createPrometheusMetricsRoute(metricsService));
  if (configuredMetricsToken() === null) logger.info("Prometheus /metrics is disabled until METRICS_TOKEN is set");

  // CORS is for the dashboard. Machine callers of /api/exposed send no Origin and get no
  // CORS approval, preflight included (ADR-0027).
  app.use((req, res, next) => (req.path.startsWith("/api/exposed") ? next() : corsMiddleware(req, res, next)));
  app.use(express.json({ limit: "1mb" }));
  app.use(cookieParser());
  app.use(requestLogger);
  // After the logger, so a refused request is still logged (by path only).
  app.use(urlCredentialGuard);

  // Global API rate limiter (per-IP). The login route adds its own stricter limiter.
  app.use(apiRateLimiter);

  // HTTP metrics middleware — records request duration for all subsequent routes
  app.use(metricsMiddleware());

  // Published Project APIs (ADR-0027): machine API keys, never dashboard sessions, so
  // mounted before authenticate. Terminal, so nothing falls through to dashboard routes.
  // Not served at all in public-demo mode.
  const projectApis = createProjectApiStore(db);
  const projectApiAccess = createApiAccessStore(db);
  app.use("/api/exposed", config.publicDemo.enabled
    ? createDisabledExposedApiRouter()
    : createExposedApiRouter({
        publications: projectApis,
        access: projectApiAccess,
        machineAccessSuspended: () => machineAccessService.suspended(),
        stateFor: automationStateReader(stateStore),
        limiter: createRequestLimiter({ perMinute: config.exposedApi.requestsPerMinute, concurrentPerClient: config.exposedApi.concurrentPerClient }),
        requireHttps: config.exposedApi.requireHttps,
        logger,
      }));

  app.use(authenticate);

  // Public demo capability envelope (public-demo-mode spec). Inert unless
  // AEOLUS_PUBLIC_DEMO is on AND the session is a public-demo token. Placed after
  // `authenticate` and before all route mounts so an allowlisted demo request
  // still passes through its route's normal resource authorization — the guard
  // is strictly additive and can only further restrict.
  app.use(
    createPublicDemoGuard({
      getDemoRuleAccess: createDemoRuleAccessReader(db),
      stateStore,
    }),
  );

  // Response-masking for public-demo sessions. Demo sessions are granted
  // read-only visibility into admin surfaces (guard allowlist +
  // requireAdmin relaxation); this masks sensitive fields (host/network
  // identifiers, credentials, usernames, log contents) before the response is
  // serialised. Inert for every non-demo session. Mounted directly after the
  // guard so it wraps `res.json` before any route handler runs.
  app.use(createDemoScrubMiddleware());

  // Resource-level authorization wiring. A single ownership store (automations),
  // a live device-exposure resolver, and a permission resolver that routes
  // exposing-tab resolution by resource kind. The middleware factories are built
  // once with the shared resolver and the appropriate server-side existence
  // predicate so route files stay declarative.
  const ownershipStore = createResourceOwnershipStore();
  // `collectionOwnershipStore` and `deviceExposureResolver` are created earlier
  // (they also back the automation scope resolver) and reused here.
  const permissionResolver = createPermissionResolver(ownershipStore, deviceExposureResolver);
  // Admin-managed private MQTT topic filters — gate the public raw-MQTT feed.
  const privateTopicStore = createPrivateTopicStore();
  const requireDevice = (level: PermissionLevel) =>
    requireDevicePermission(level, {
      resolver: permissionResolver,
      exists: (id) => registry.getById(id) !== undefined,
    });
  const requireAutomation = (level: PermissionLevel) =>
    requireAutomationPermission(level, {
      resolver: permissionResolver,
      exists: (id) => automationExists(db, id),
    });

  app.use("/api/auth", createAuthRoutes());
  // The device-action route is a Command_Source: it routes commands through the
  // CommandService (the single physical-command boundary) and is NOT handed a
  // ConnectorManager reference. The action catalog is served through a bound,
  // read-only getActionCatalog accessor only (unified-command-boundary, Req
  // 1.1, 2.2, 2.6, 2.7, 2.8). The ConnectorManager.executeAction() reference is
  // granted to exactly one collaborator — the CommandService deps object above.
  app.use(
    "/api/devices",
    createDeviceRoutes(
      registry,
      commandService,
      (id) => connectorManager.getActionCatalog(id),
      requireDevice,
      permissionResolver,
      stateHistory,
      (id, observationAvailable) => connectorManager.getCompletionTierCapability(id, observationAvailable),
    ),
  );
  app.use("/api/state", createStateRoutes(registry, permissionResolver));
  if (config.e2eDisposable) {
    logger.warn("AEOLUS_E2E=true: /api/health marks this installation as disposable, so the E2E suite may replace its layout and data. Never set it on a real installation.");
  }
  app.use("/api/health", createHealthRoutes(mqttService, registry, engine, startTime, { e2eDisposable: config.e2eDisposable }));
  const mqttPublishPolicy = {
    userNamespacePrefix: config.mqttPublish.userNamespacePrefix,
    // Derive the reserved prefix from the ack filter (strip the trailing "/#").
    reservedSystemPrefixes: [ackTopicFilter.replace(/\/#$/, "/")],
    maxPayloadBytes: config.mqttPublish.maxPayloadBytes,
  };
  app.use("/api/mqtt", createMqttRoutes(mqttService, mqttPublishPolicy, privateTopicStore));
  app.use(
    "/api/mqtt/provisioning",
    createProvisioningRoutes(provisioningService, { brokerManagementAvailable }),
  );
  const sandboxTypesPath = path.resolve(import.meta.dirname, "automations/sandbox-types.d.ts");
  // Project API management (ADR-0027): real admins only.
  // Test requests from the Endpoints UI go back through this server's own /api/exposed
  // router, so they meet exactly what a client would.
  // The Endpoints test request (H4): loopback in LAN mode; with EXPOSED_API_REQUIRE_HTTPS,
  // the operator's HTTPS URL through the proxy, or unavailable with an actionable message.
  const projectApiTryTarget = resolveTryTarget({
    port: config.port, requireHttps: config.exposedApi.requireHttps,
    testUrl: config.exposedApi.testUrl, testCaFile: config.exposedApi.testCaFile,
  });
  if (projectApiTryTarget.kind === "unavailable") logger.warn({ reason: projectApiTryTarget.message }, "The Endpoints test request is unavailable");
  app.use("/api/project-apis", createProjectApiRoutes(db, projectApis, projectApiAccess, {
    tryTarget: projectApiTryTarget,
    publicDemo: config.publicDemo.enabled,
    machineAccess: machineAccessService,
  }));
  // Portable Automation Projects (F1): package metadata and export beside the automation
  // routes; inspect and the inert Library, admin only. None of it registers or runs anything.
  app.use("/api/automations", createAutomationPackageRoutes({ db, requireAutomation, roleBindings, scopeOf: (id) => automationScopeResolver.resolve(id), devices: () => registry.getAll(), activation, publicDemo: config.publicDemo.enabled }));
  app.use("/api/automations", createDeploymentRoutes({ db, deployments, requireAutomation, roleBindings, activation, publicDemo: config.publicDemo.enabled }));
  app.use("/api", createEventSubscriptionRoutes({ db, publicDemo: config.publicDemo.enabled, diagnostics: (id) => trustedEventDispatcher.diagnostics(id) }));
  // F3-E3: check a draft contracts/events.json in the editor. Pure: nothing read or written.
  app.use("/api/event-contracts", createEventContractsRoutes());
  app.use("/api/project-packages", createProjectPackageRoutes({
    db,
    devices: () => registry.getAll(),
    connectorKnown: (connectorType) => connectorRegistry.getModule(connectorType) !== undefined,
    roleBindings,
    activation,
    publicDemo: config.publicDemo.enabled,
  }));
  app.use("/api/automations", createAutomationRoutes(engine, db, registry, commandService, executionLog, sandboxTypesPath, requireAutomation, permissionResolver, connectorRegistry, stateStore, conditionRegistry, commandHistoryStore, projectApis, roleBindings, deployments, activation));
  app.use("/api/connectors", createConnectorRoutes(connectorManager, connectorRegistry));
  app.use("/api/metrics", createMetricsSummaryRoute(metricsService));
  app.use("/api/commands", createCommandRoutes(commandHistoryStore));
  app.use("/api/system", createSystemRoutes({
    retention: { settings: retentionSettings, applyNow: () => { housekeeping.runOnce(); } },
  }));
  app.use("/api/layout", createLayoutRoutes(db, permissionResolver));
  app.use("/api/data-store", createDataStoreRoutes(dataStore, permissionResolver, collectionOwnershipStore));
  // Shared State is mounted separately from the historical Data Store because it
  // is a separate concept, not a storage mode of it (ADR-0016). The older
  // /api/data-store/buckets/* paths remain as deprecated aliases over this store.
  app.use("/api/shared-state", createSharedStateRoutes(sharedStateStore));

  app.use(errorHandler);


  // 10. HTTP + WebSocket server
  const server = createServer(app);

  // Server-derived broadcast visibility. Producers never decorate events with a
  // visibility field; these resolvers compute authorization scope from resource
  // identity using the same authoritative resolvers as the REST layer. Anything
  // without a resource→tab mapping is admin-only (fail-closed).
  const stringField = (data: unknown, field: string): string | null => {
    if (data && typeof data === "object" && field in data) {
      const value = (data as Record<string, unknown>)[field];
      return typeof value === "string" ? value : null;
    }
    return null;
  };
  // A device event is visible on exactly the tabs whose panes expose the device.
  // No exposing tabs (unknown/unplaced device) ⇒ empty scope ⇒ admin-only.
  const deviceVisibility = (data: unknown): BroadcastEnvelope => {
    const deviceId = stringField(data, "deviceId");
    if (!deviceId) return { visibility: "admin" };
    return { visibility: "tabs", tabIds: deviceExposureResolver.getExposingTabs(deviceId) };
  };
  // An automation event is visible on the tabs that own/expose the automation.
  const automationVisibility = (data: unknown): BroadcastEnvelope => {
    const ruleId = stringField(data, "ruleId");
    if (!ruleId) return { visibility: "admin" };
    return { visibility: "tabs", tabIds: ownershipStore.getExposingTabs(ruleId) };
  };
  // Configuration invalidations carry no document content. Layout revision
  // notices are safe for every authenticated client; an automation invalidation
  // follows the automation's existing tab scope. The REST refetch remains the
  // source of truth and applies the caller's normal authorization filters.
  const configurationVisibility = (data: unknown): BroadcastEnvelope => {
    const resource = stringField(data, "resource");
    if (resource === "layout") return { visibility: "public" };
    if (resource === "automation") {
      const id = stringField(data, "id");
      if (!id) return { visibility: "admin" };
      if (data && typeof data === "object" && (data as Record<string, unknown>).deleted === true) {
        // The FK assignments disappear with a deletion, so the route captures
        // their server-derived tab IDs immediately before deleting the row.
        const tombstoneTabs = (data as Record<string, unknown>).tabIds;
        if (Array.isArray(tombstoneTabs) && tombstoneTabs.every((value) => typeof value === "string")) {
          return { visibility: "tabs", tabIds: tombstoneTabs as string[] };
        }
      }
      return { visibility: "tabs", tabIds: ownershipStore.getExposingTabs(id) };
    }
    return { visibility: "admin" };
  };
  const configurationPayload = (data: unknown): unknown => {
    if (!data || typeof data !== "object") return data;
    const { tabIds: _serverOnlyTabIds, ...clientData } = data as Record<string, unknown>;
    return clientData;
  };
  // The raw MQTT feed is a discovery/debugging firehose: its value is showing
  // topics BEFORE anything consumes them (building an automation, onboarding a
  // device), so it is public by default rather than tab-scoped. Admins can carve
  // out sensitive topics via the private-topic filters; a message matching one
  // is withheld from non-admins (admin-only) while everything else stays public.
  const mqttVisibility = (data: unknown): BroadcastEnvelope => {
    const topic = stringField(data, "topic");
    if (topic && privateTopicStore.isPrivate(topic)) {
      return { visibility: "admin" };
    }
    return { visibility: "public" };
  };
  // A Data Store event is visible on the tabs whose data-collection panes surface
  // the collection. No surfacing pane ⇒ empty scope ⇒ admin-only (fail-closed).
  const dataStoreVisibility = createDataStoreVisibility(collectionOwnershipStore);

  const WS_MAPPINGS: WsEventMapping[] = [
    { eventName: CONFIGURATION_INVALIDATED, messageType: "configuration-invalidated", visibility: configurationVisibility, payload: configurationPayload },
    { eventName: WS_STATE_CHANGE, messageType: "state-change", visibility: deviceVisibility },
    // The raw MQTT feed is a discovery firehose — visible to all authenticated
    // clients so it stays useful for building automations and onboarding.
    { eventName: MQTT_RAW_MESSAGE, messageType: "mqtt-message", visibility: mqttVisibility },
    { eventName: AUTOMATION_FIRED, messageType: "automation-fired", visibility: automationVisibility },
    { eventName: AUTOMATION_COMPLETED, messageType: "automation-completed", visibility: automationVisibility },
    { eventName: AUTOMATION_STATE_CHANGE, messageType: "automation-state", visibility: automationVisibility },
    // Data Store events are scoped to the tabs whose data-collection panes
    // surface the collection; a collection no pane surfaces stays admin-only.
    { eventName: DATA_STORE_WRITE, messageType: "data-store-write", visibility: dataStoreVisibility },
    { eventName: DATA_STORE_COLLECTION_DELETED, messageType: "data-store-collection-deleted", visibility: dataStoreVisibility },
    // A command lifecycle transition is visible on the tabs that expose the
    // automation which issued it — the same scope as that automation's state and
    // execution history, resolved by the same resolver.
    //
    // This was admin-only while nothing rendered it, which was the right default
    // for an unconsumed event. A pane now shows its own commands climbing the
    // evidence stages as they happen (showcase-cleanup §2.8), so the scope has to
    // be decided rather than left fail-closed.
    //
    // It discloses nothing new at that scope. The payload carries a device *id*,
    // an action type and a lifecycle state; a client who can reach the exposing tab
    // already reads that automation's projected state, its execution history with
    // per-action targets, and the exposed devices themselves. What it does not carry
    // is a device name, a payload, or a condition value.
    //
    // A command with no `ruleId` — REST or system origin — has no automation and
    // therefore no exposing tab, so `automationVisibility` returns admin-only.
    // That is the correct answer, not a gap: such a command belongs to no pane.
    { eventName: COMMAND_LIFECYCLE_TRANSITION, messageType: "command-lifecycle", visibility: automationVisibility },
    // Still admin-only: no consumer, so scoping it would be speculative work on a
    // security-sensitive path.
    { eventName: AUTOMATION_EVENT, messageType: "automation-event" },
    // Shared State changes reach the dashboard so the Shared State browser shows
    // current values live. Admin-only by omitting a visibility resolver, matching
    // the Shared State REST surface: it is global state with no bucket-to-tab
    // ownership model, so there is no scope at which to expose it to a non-admin.
    //
    // This is a WebSocket broadcast to authorised dashboard clients, NOT an MQTT
    // publish. Shared State never reaches the broker (ADR-0016).
    { eventName: SHARED_STATE_CHANGE, messageType: "shared-state-change" },
  ];

  const wsServer = new WsServer(server, registry, eventBus, WS_MAPPINGS, deviceExposureResolver);

  server.listen({ port: config.port, ...(config.listenHost ? { host: config.listenHost } : {}) }, () => {
    logger.info(
      { port: config.port, mqtt: mqttService.isConnected() ? "connected" : "disconnected" },
      `Aeolus running on port ${config.port}`
    );
  });

  // 11. Graceful shutdown
  let shuttingDown = false;

  const shutdown = async () => {
    if (shuttingDown) return;
    shuttingDown = true;

    logger.info("Shutting down Aeolus...");

    // Force exit after 5 seconds if cleanup hangs
    const forceExitTimeout = setTimeout(() => {
      logger.warn("Shutdown timeout reached (5s), forcing exit");
      process.exit(0);
    }, 5000);
    forceExitTimeout.unref();

    try {
      // 1. Stop automation admission before waiting for open HTTP requests.
      // Queued manual runs settle now, including callers waiting on those requests.
      engine.dispose();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });

      // 2. Close WebSocket connections (send close frames)
      wsServer.closeAll();

      // 3. Stop retention timers, polling intervals and connectors
      await metricsHistoryService.dispose();
      dataStore.dispose();
      housekeeping.stop();
      await connectorManager.disposeAll();

      // 4. Dispose the registry
      registry.dispose();

      // 4b. Dispose MetricsService
      metricsService.dispose();

      // 5. Disconnect MQTT cleanly
      await mqttService.disconnect();

      // 6. Close database connection
      closeDatabase();
    } catch (err) {
      logger.error({ error: (err as Error).message }, "Error during shutdown cleanup");
    } finally {
      clearTimeout(forceExitTimeout);
      process.exit(0);
    }
  };

  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}

main().catch((err) => {
  logger.error(err, "Fatal error during startup");
  process.exit(1);
});
