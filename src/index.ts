// src/index.ts — Aeolus backend entry point

import express from "express";
import { createServer } from "node:http";
import path from "node:path";
import { config } from "./config.js";
import logger from "./logger.js";
import { getDatabase, closeDatabase } from "./db/database.js";
import { eventBus, DEVICE_STATE_CHANGE } from "./core/event-bus.js";
import { isServiceTrigger } from "./core/event-metadata.js";
import type { NormalizedEvent } from "./core/types.js";
import { DeviceRegistry } from "./core/device-registry.js";
import { createPrivateTopicStore } from "./mqtt/private-topic-store.js";
import { WsServer } from "./websocket/ws-server.js";
import { createDashboardMappings } from "./websocket/dashboard-mappings.js";
import { createDeviceRoutes } from "./api/routes/device.routes.js";
import { createCommandRoutes } from "./api/routes/command.routes.js";
import { createStateRoutes } from "./api/routes/state.routes.js";
import { createHealthRoutes } from "./api/routes/health.routes.js";
import { createProxyTrust, untrustedForwardingNotice } from "./api/proxy-trust.js";
import { installMachineAccess, startMachineAccess } from "./access/service.js";
import { createMqttRoutes } from "./api/routes/mqtt.routes.js";
import { createAutomationRoutes, automationExists } from "./api/routes/automation.routes.js";
import { loadUiRules } from "./automations/stored-rule-registration.js";
import { createConnectorRoutes } from "./api/routes/connector.routes.js";
import { createResourceOwnershipStore } from "./auth/resource-ownership-store.js";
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
import { ensureBackendCredential } from "./auth/mqtt-credential-service.js";
import { createSystemRoutes } from "./api/routes/system.routes.js";
import { createProjectApiRoutes } from "./api/routes/project-api.routes.js";
import { createProjectApiStore } from "./project-api/publication-store.js";
import { createApiAccessStore } from "./project-api/access-store.js";
import { automationStateReader, createDisabledExposedApiRouter, createExposedApiRouter } from "./project-api/exposed-router.js";
import { createRequestLimiter } from "./project-api/request-limits.js";
import { resolveTryTarget } from "./project-api/try-request.js";
import { createAutomationPackageRoutes, createProjectPackageRoutes } from "./api/routes/project-package.routes.js";
import { createDeploymentRoutes } from "./api/routes/deployment.routes.js";
import { createEventSubscriptionRoutes } from "./api/routes/event-subscription.routes.js";
import { createEventContractsRoutes } from "./api/routes/event-contracts.routes.js";
import { reconcileEventSubscriptions } from "./event-subscriptions/re-evaluation.js";
import { createLayoutRoutes } from "./api/routes/layout.routes.js";
import { createDataStoreRoutes } from "./api/routes/data-store.routes.js";
import { createSharedStateRoutes } from "./api/routes/shared-state.routes.js";
import { createProvisioningRoutes } from "./api/routes/provisioning.routes.js";
import { StateHistory } from "./core/state-history.js";
import { metricsService } from "./metrics/metrics-service.js";
import { metricsMiddleware } from "./metrics/metrics-middleware.js";
import { createPrometheusMetricsRoute, createMetricsSummaryRoute } from "./api/routes/metrics.routes.js";
import { configuredMetricsToken } from "./metrics/metrics-auth.js";
import { MetricsHistoryService } from "./metrics/metrics-history-service.js";
import { openInstallationSecrets, reportMachineAccess } from "./bootstrap/installation.js";
import { createMessaging, createProvisioning, applyRestoredRevocations } from "./bootstrap/messaging.js";
import { createCommandPipeline } from "./bootstrap/commands.js";
import { createStorage } from "./bootstrap/storage.js";
import { createAutomationRuntime } from "./bootstrap/automation-runtime.js";
import { installShutdown } from "./bootstrap/shutdown.js";

const startTime = Date.now();

async function main(): Promise<void> {
  logger.info("Starting Aeolus...");

  // Database
  const db = getDatabase();
  const { connectorSecretFields, secrets } = openInstallationSecrets(db);
  // Machine-access journal, after settling the keyring and before any
  // route is mounted: verify the journal against the database, replay withdrawals the
  // database missed, and suspend machine access if it cannot be trusted. Project API
  // requests are served only after this has decided.
  const machineAccessService = startMachineAccess(db, {
    secretsDir: secrets.paths.dir,
    keyringFile: secrets.paths.keyringFile,
    keyring: secrets.keyring,
  });
  installMachineAccess(machineAccessService);
  reportMachineAccess(machineAccessService);

  const registry = new DeviceRegistry(db, eventBus);
  registry.loadFromDb();
  const stateHistory = new StateHistory(db, config.stateHistoryMax, config.historyRecordInterval);

  await ensureBackendCredential();
  const messaging = createMessaging(db, registry);
  const { mqttService, ackTopicFilter, commandHistoryStore } = messaging;
  const provisioning = createProvisioning(mqttService);
  const { provisioningService, brokerManagementAvailable } = provisioning;
  if (brokerManagementAvailable) {
    await provisioningService.initialize();
  } else {
    logger.info("MQTT broker management unavailable in this runtime (live broker paths not configured)");
  }
  applyRestoredRevocations(provisioning, machineAccessService.startupOutcome().revokedMqttUsernames);

  const commands = createCommandPipeline(db, registry, connectorSecretFields, messaging);
  const {
    connectorRegistry, connectorManager, commandService, conditionRegistry,
    deviceExposureResolver, collectionOwnershipStore, automationScopeResolver,
  } = commands;
  await connectorManager.restoreFromStore();

  // The engine checks the live inventory synchronously. Register this listener
  // first so a tab's device filter can match the first reading from a new device.
  eventBus.on(DEVICE_STATE_CHANGE, (event: NormalizedEvent) => {
    if (isServiceTrigger(event)) return;
    const device = registry.upsert(event);
    stateHistory.record(device.id, event.state, event.timestamp);
  });

  const storage = createStorage(db);
  const { executionLog, stateStore, sharedStateStore, dataStore, retentionSettings, housekeeping } = storage;
  const { engine, activation, deployments, roleBindings, networking, trustedEventDispatcher } = createAutomationRuntime({
    db, registry, machineAccessService, commands, messaging, storage,
  });

  // F3-E2 (§6a step 3): the journal was verified and replayed above; end every event approval
  // that no longer matches the active deployments, journaled, before anything registers.
  reconcileEventSubscriptions(db);
  loadUiRules(engine, db, registry, commandService, conditionRegistry, deployments, activation);
  trustedEventDispatcher.enable();

  // Initialize MetricsService
  metricsService.initialize({
    eventBus,
    getDeviceCount: () => registry.getAll().length,
    getRuleCount: () => engine.ruleCount,
  });

  // Initialize MetricsHistoryService (after DataStore and MetricsService)
  const metricsHistoryService = new MetricsHistoryService({
    dataStore,
    registry: metricsService.getRegistry(),
    logger,
  });
  // Snapshot pending measurements, prune expired rows, then write the history.
  metricsHistoryService.start(housekeeping.start);

  // Connect MQTT — never blocks startup. If the broker is unavailable at boot
  // (a common Compose/boot race), the service enters a background reconnection
  // loop and recovers automatically once the broker is reachable, rather than
  // leaving a healthy-looking backend permanently MQTT-disconnected.
  await mqttService.connectWithRetry();

  // Express app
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
  // granted to exactly one collaborator — the CommandService in createCommandPipeline.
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
    networking,
    retention: { settings: retentionSettings, applyNow: () => { housekeeping.runOnce(); } },
  }));
  app.use("/api/layout", createLayoutRoutes(db, permissionResolver, {
    registry, exposure: deviceExposureResolver, publicDemo: config.publicDemo.enabled,
  }));
  const storageShutdown = new AbortController();
  app.use("/api/data-store", createDataStoreRoutes(dataStore, permissionResolver, collectionOwnershipStore, storageShutdown.signal));
  // Shared State is mounted separately from the historical Data Store because it
  // is a separate concept, not a storage mode of it (ADR-0016). The older
  // /api/data-store/buckets/* paths remain as deprecated aliases over this store.
  app.use("/api/shared-state", createSharedStateRoutes(sharedStateStore));

  app.use(errorHandler);

  // HTTP + WebSocket server
  const server = createServer(app);

  const mappings = createDashboardMappings({
    deviceExposureResolver, ownershipStore, collectionOwnershipStore, privateTopicStore,
  });
  const wsServer = new WsServer(server, registry, eventBus, mappings, deviceExposureResolver);

  server.listen({ port: config.port, ...(config.listenHost ? { host: config.listenHost } : {}) }, () => {
    logger.info(
      { port: config.port, mqtt: mqttService.isConnected() ? "connected" : "disconnected" },
      `Aeolus running on port ${config.port}`
    );
  });

  installShutdown({
    server,
    stopAdmission: () => engine.dispose(),
    storageShutdown,
    closeWebSockets: () => wsServer.closeAll(),
    // Shut down producers before flushing the registry. SQLite closes last.
    cleanup: [
      ["metrics history", () => metricsHistoryService.dispose()],
      ["data store", () => dataStore.dispose()],
      ["housekeeping", () => housekeeping.stop()],
      ["connectors", () => connectorManager.disposeAll()],
      ["device registry", () => registry.dispose()],
      ["metrics", () => metricsService.dispose()],
      ["MQTT", () => mqttService.disconnect()],
      ["database", closeDatabase],
    ],
  });
}

main().catch((err) => {
  logger.error(err, "Fatal error during startup");
  process.exit(1);
});
