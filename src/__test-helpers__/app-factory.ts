import express, { type Express } from "express";
import type { Database as DatabaseType } from "better-sqlite3";
import type { EventEmitter } from "node:events";
import type { RequestHandler } from "express";
import jwt from "jsonwebtoken";
import cookieParser from "cookie-parser";
import { corsMiddleware } from "../api/middleware/cors-config.js";
import { requestLogger } from "../api/middleware/request-logger.js";
import { errorHandler } from "../api/middleware/error-handler.js";
import { createProxyTrust } from "../api/proxy-trust.js";
import { authenticate } from "../auth/auth-middleware.js";
import { metricsMiddleware } from "../metrics/metrics-middleware.js";
import { createAuthRoutes } from "../api/routes/auth.routes.js";
import { createHealthRoutes } from "../api/routes/health.routes.js";
import { createDeviceRoutes } from "../api/routes/device.routes.js";
import { createStateRoutes } from "../api/routes/state.routes.js";
import { createAutomationRoutes, registerUiRule } from "../api/routes/automation.routes.js";
import { createActivationService, type EmissionEligibility, type EmittingRun } from "../project-deployments/activation-service.js";
import { AutomationEventService } from "../automations/automation-event-service.js";
import { createAutomationPackageRoutes, createProjectPackageRoutes } from "../api/routes/project-package.routes.js";
import { createRoleBindings } from "../project-package/role-bindings.js";
import { createDeploymentStore, type DeploymentLimits } from "../project-deployments/deployment-store.js";
import { createDeploymentRoutes } from "../api/routes/deployment.routes.js";
import { createEventSubscriptionRoutes } from "../api/routes/event-subscription.routes.js";
import { createEventContractsRoutes } from "../api/routes/event-contracts.routes.js";
import type { AdmitResult } from "../automations/execution-gate.js";
import type { Rule } from "../core/types.js";
import { TrustedEventDispatcher } from "../automations/trusted-event-dispatcher.js";
import { EventRateLimiter, type EventRateLimiterOptions } from "../automations/event-rate-limiter.js";
import { reconcileEventSubscriptions } from "../event-subscriptions/re-evaluation.js";
import { machineAccess } from "../access/service.js";
import { createDataStoreRoutes } from "../api/routes/data-store.routes.js";
import { createLayoutRoutes } from "../api/routes/layout.routes.js";
import { createSystemRoutes } from "../api/routes/system.routes.js";
import { automationExists } from "../api/routes/automation.routes.js";
import { createResourceOwnershipStore } from "../auth/resource-ownership-store.js";
import { createCollectionOwnershipStore } from "../auth/collection-ownership-store.js";
import { createDeviceExposureResolver } from "../auth/device-exposure-resolver.js";
import { createAutomationScopeResolver } from "../automations/automation-scope-resolver.js";
import { createPermissionResolver } from "../auth/permission-resolver.js";
import { requireDevicePermission, requireAutomationPermission } from "../auth/auth-middleware.js";
import type { PermissionLevel } from "../auth/permission-service.js";
import { DeviceRegistry } from "../core/device-registry.js";
import { AutomationEngine } from "../automations/automation-engine.js";
import type { GateConfig } from "../automations/execution-gate.js";
import { CommandService, handlePublish, handleToggle, handleDeviceAction, handleLog, handleDelay, handleWebhook, type CommandServiceDeps } from "../automations/command-service.js";
import { CommandHistoryStore } from "../automations/command-history-store.js";
import { currentExecutionContext } from "../automations/execution-context.js";
import { createCommandRoutes } from "../api/routes/command.routes.js";
import { COMMAND_LIFECYCLE_TRANSITION, DECLARED_EVENT_OUTCOME, EVENT_BROKER_COPY_FAILED, EVENT_DISPATCH_OUTCOME } from "../core/event-bus.js";
import { ConditionRegistry } from "../automations/condition-registry.js";
import { ExecutionLog } from "../automations/execution-log.js";
import { AutomationStateStore } from "../automations/automation-state-store.js";
import { CommandResultCollector } from "../automations/command-result-collector.js";
import { Sandbox } from "../automations/sandbox.js";
import { DataStore } from "../data-store/data-store.js";
import { _resetSecretCache } from "../auth/token-service.js";
import { createPublicDemoGuard } from "../demo/public-demo-guard.js";
import { createDemoScrubMiddleware } from "../demo/demo-scrub.js";
import { createDemoRuleAccessReader } from "../demo/demo-rule-access.js";

// ─── Constants ───────────────────────────────────────────────────────────────

/**
 * Fixed JWT secret used for all test tokens.
 * Set as process.env.JWT_SECRET so the auth middleware verifies against it.
 */
export const TEST_JWT_SECRET = "aeolus-test-secret-do-not-use-in-production";

// ─── App Factory ─────────────────────────────────────────────────────────────

/**
 * Create a fully-wired Express app with all routes and middleware.
 * Uses the provided in-memory database for all persistence.
 *
 * Sets process.env.JWT_SECRET to a known test value so that tokens
 * generated by `createAuthToken()` are accepted by the auth middleware.
 */
export function createTestApp(
  db: DatabaseType,
  eventBus: EventEmitter,
  options?: {
    publicDemo?: boolean;
    deploymentLimits?: Partial<DeploymentLimits>;
    /** Declared-event rate limits and clock (F3-E2-C3); defaults to production's. */
    eventRateLimits?: EventRateLimiterOptions;
    /** Execution gate limits, so a test can fill the active slots and reach the queues. */
    gateConfig?: Partial<GateConfig>;
    /**
     * Run script Logic in a real isolated-vm sandbox wired to this app's command
     * service, state store, scope resolver and command history, as src/index.ts does,
     * and persist executions to `execution_history`. Off by default: most route tests
     * do not execute Logic.
     */
    runLogic?: boolean;
    /**
     * With runLogic: where events.emit sends the broker copy, such as a real MqttService
     * (the F3-E2-C4 load test). Absent, copies are recorded in app.locals.eventPublishes.
     */
    eventPublisher?: { publish(topic: string, payload: string): void };
    /** With runLogic: the event service's logger, such as the real one (the load test). Absent, silent. */
    eventServiceLogger?: unknown;
  },
): Express {
  // Set the JWT secret so the token service uses our known test secret
  process.env.JWT_SECRET = TEST_JWT_SECRET;
  _resetSecretCache();

  const app = express();

  // Mirror production's single-hop proxy trust for the hosted public demo so
  // IP-keyed limiters see the forwarded visitor address instead of the tunnel
  // container. Normal test apps retain Express' default trust-proxy behaviour.
  if (options?.publicDemo) app.set("trust proxy", createProxyTrust(1, "loopback,uniquelocal").setting);

  // ─── Core Middleware ─────────────────────────────────────────────────────

  app.use(corsMiddleware);
  app.use(express.json({ limit: "1mb" }));
  app.use(cookieParser());
  app.use(requestLogger);
  app.use(metricsMiddleware());
  app.use(provisionTokenAccounts(db));
  app.use(authenticate);

  // ─── Dependencies ────────────────────────────────────────────────────────

  const registry = new DeviceRegistry(db, eventBus);
  registry.loadFromDb();

  const dataStore = new DataStore(db, eventBus);

  // Automation authorization scope (shared by CommandService and — where wired —
  // the Sandbox). Built against the injected test `db`. Reused by the
  // resource-level authorization block below.
  const collectionOwnershipStore = createCollectionOwnershipStore(db);
  const deviceExposureResolver = createDeviceExposureResolver(registry, db);
  const automationScopeResolver = createAutomationScopeResolver(
    deviceExposureResolver,
    collectionOwnershipStore,
    db,
  );

  // Durable command history + execution-context provider so REST-issued device
  // commands produce queryable history in tests, mirroring production wiring.
  const commandHistoryStore = new CommandHistoryStore(db, (event) => {
    eventBus.emit(COMMAND_LIFECYCLE_TRANSITION, event);
  });

  const commandService = new CommandService({
    mqttService: createStubMqttService(),
    // CommandService may hold a ConnectorManager (routes must not). A minimal
    // stub lets device actions resolve so command history is exercised in tests.
    connectorManager: {
      getAcknowledgementCapability: () => undefined,
      executeAction: async () => ({ success: true }),
    },
    logger: createSilentLogger(),
    scopeResolver: automationScopeResolver,
    commandHistoryStore,
    executionContext: { current: () => currentExecutionContext() },
  } as unknown as CommandServiceDeps);
  commandService.registerHandler("publish", handlePublish);
  commandService.registerHandler("toggle", handleToggle);
  commandService.registerHandler("device_action", handleDeviceAction);
  commandService.registerHandler("log", handleLog);
  commandService.registerHandler("delay", handleDelay);
  commandService.registerHandler("webhook", handleWebhook);

  const conditionRegistry = new ConditionRegistry();
  conditionRegistry.registerCondition("value_above", (v) => (context) => Number((context.state as Record<string, unknown>).value) > Number(v));
  conditionRegistry.registerCondition("value_below", (v) => (context) => Number((context.state as Record<string, unknown>).value) < Number(v));
  conditionRegistry.registerCondition("equals", (v) => (context) => String((context.state as Record<string, unknown>).value) === v);

  const executionLog = options?.runLogic ? new ExecutionLog(200, db) : new ExecutionLog();
  const stateStore = new AutomationStateStore(db);
  stateStore.loadFromDb();

  // Shared by the sandbox and the engine, so sandbox-issued commands are attributed to
  // their execution, as in src/index.ts.
  const collector = new CommandResultCollector();
  // With runLogic, events.emit is wired too, as in src/index.ts: what it publishes is
  // recorded in app.locals.eventPublishes instead of reaching a broker.
  const eventPublishes: Array<{ topic: string; payload: string }> = [];
  // The trusted path (F3-E2-C3), as in src/index.ts, enabled at once. `brokerDown` makes the
  // recording broker throw, as a disconnected client does.
  const broker = { down: false };
  const trustedEventDispatcher: TrustedEventDispatcher = new TrustedEventDispatcher({
    db,
    engine: {
      getRule: (id: string): Rule | undefined => engine.getRule(id),
      submitTrustedDelivery: (...args: Parameters<AutomationEngine["submitTrustedDelivery"]>): AdmitResult => engine.submitTrustedDelivery(...args),
    },
    // A restore lease holds the consumer from its start, before its drain pauses it.
    consumerState: (id) => (activation.restoring(id) ? "restoring" : activation.status(id)?.state ?? null),
    suspended: () => machineAccess().suspended(),
    reevaluate: () => { reconcileEventSubscriptions(db); },
    count: (outcome) => eventBus.emit(EVENT_DISPATCH_OUTCOME, { outcome }),
  });
  trustedEventDispatcher.enable();
  const eventRateLimiter = new EventRateLimiter(options?.eventRateLimits);
  const automationEventService = options?.runLogic
    ? new AutomationEventService({
      mqttService: { publish: (topic: string, payload: string) => {
        if (broker.down) throw new Error("MQTT client is not connected");
        if (options?.eventPublisher) options.eventPublisher.publish(topic, payload);
        else eventPublishes.push({ topic, payload });
      } } as never,
      logger: (options?.eventServiceLogger ?? createSilentLogger()) as never,
      emissionEligibility: (automationId: string, run: EmittingRun): EmissionEligibility =>
        activation.eventEmissionEligibility(automationId, run),
      dispatcher: trustedEventDispatcher,
      rateLimiter: eventRateLimiter,
      count: (outcome) => eventBus.emit(DECLARED_EVENT_OUTCOME, { outcome }),
      countBrokerFailure: (kind) => eventBus.emit(EVENT_BROKER_COPY_FAILED, { kind }),
    })
    : undefined;
  const sandbox = options?.runLogic
    ? new Sandbox({ commandService, deviceRegistry: registry, stateStore, collector, scopeResolver: automationScopeResolver, commandHistoryStore, automationEventService })
    : undefined;
  const engine = new AutomationEngine(eventBus, { commandService: commandService, scopeResolver: automationScopeResolver, executionLog, collector, ...(sandbox ? { sandbox } : {}), ...(options?.gateConfig ? { gateConfig: options.gateConfig } : {}) });

  // Stub MQTT service for health route
  const stubMqttService = createStubMqttService();
  const startTime = Date.now();

  // ─── Resource-level authorization ──────────────────────────────────────────
  // Constructed against the injected test `db` so authorization reads the same
  // database as the rest of the app.
  const ownershipStore = createResourceOwnershipStore(db);
  // `deviceExposureResolver` is created earlier (it also backs the scope resolver).
  const permissionResolver = createPermissionResolver(ownershipStore, deviceExposureResolver, db);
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

  // ─── Public demo guard (opt-in; mirrors index.ts placement) ───────────────
  // Registered after `authenticate` (mounted above) and before the routes, so
  // it is additive. Inert for every non-demo session. Off unless requested, so
  // existing integration tests are unaffected.
  if (options?.publicDemo) {
    app.use(
      createPublicDemoGuard({
        enabled: true,
        getDemoRuleAccess: createDemoRuleAccessReader(db),
        stateStore,
      }),
    );
    app.use(createDemoScrubMiddleware({ enabled: true }));
  }

  // ─── Routes ──────────────────────────────────────────────────────────────

  app.use("/api/auth", createAuthRoutes());
  app.use("/api/devices", createDeviceRoutes(registry, commandService, () => [], requireDevice, permissionResolver));
  app.use("/api/state", createStateRoutes(registry, permissionResolver));
  app.use("/api/health", createHealthRoutes(stubMqttService as never, registry, engine, startTime));
  const roleBindings = createRoleBindings(db, (id) => registry.getById(id));
  // Deployment history only on a schema that has it (migration 026), as role bindings.
  const hasDeployments = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_deployments'").get() !== undefined;
  const deployments = hasDeployments ? createDeploymentStore(db, { limits: options?.deploymentLimits }) : undefined;
  // The one activation authority (F2-D2), shared by every route, as in src/index.ts.
  const activation = createActivationService({
    db, engine, deployments,
    register: (row, generation, extras) => registerUiRule(engine, registry, commandService, row as Parameters<typeof registerUiRule>[3], conditionRegistry, generation, extras),
  });
  app.use("/api/automations", createAutomationPackageRoutes({ db, requireAutomation, roleBindings, scopeOf: (id) => automationScopeResolver.resolve(id), devices: () => registry.getAll(), activation, publicDemo: options?.publicDemo }));
  if (deployments) app.use("/api/automations", createDeploymentRoutes({ db, deployments, requireAutomation, roleBindings, activation, publicDemo: options?.publicDemo }));
  // Event subscriptions (F3-E2), on databases with migration 029.
  if (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'project_event_subscriptions'").get()) {
    app.use("/api", createEventSubscriptionRoutes({ db, publicDemo: options?.publicDemo, diagnostics: (id) => trustedEventDispatcher.diagnostics(id) }));
  }
  app.use("/api/event-contracts", createEventContractsRoutes());
  app.use("/api/project-packages", createProjectPackageRoutes({ db, devices: () => registry.getAll(), connectorKnown: (type) => type === "aeolus-remote", roleBindings, activation, publicDemo: options?.publicDemo }));
  app.use("/api/automations", createAutomationRoutes(
    engine,
    db,
    registry,
    commandService,
    executionLog,
    "", // sandboxTypesPath — not needed for tests
    requireAutomation,
    permissionResolver,
    undefined, // connectorRegistry
    stateStore,
    conditionRegistry,
    commandHistoryStore,
    undefined, // projectApis
    // Databases from the legacy initSchema() have no package tables; production always migrates.
    db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'automation_role_bindings'").get() ? roleBindings : undefined,
    deployments,
    activation,
  ));
  app.use("/api/commands", createCommandRoutes(commandHistoryStore));
  app.use("/api/system", createSystemRoutes());
  app.use("/api/layout", createLayoutRoutes(db, permissionResolver));
  app.use("/api/data-store", createDataStoreRoutes(dataStore, permissionResolver, collectionOwnershipStore));

  // ─── Error Handler (must be last) ───────────────────────────────────────

  app.use(errorHandler);

  // For tests that must show something did not reach the engine or the registry.
  app.locals.engine = engine;
  app.locals.registry = registry;
  app.locals.commandService = commandService;
  app.locals.conditionRegistry = conditionRegistry;
  app.locals.roleBindings = roleBindings;
  app.locals.deployments = deployments;
  app.locals.activation = activation;
  app.locals.stateStore = stateStore;
  app.locals.executionLog = executionLog;
  app.locals.eventPublishes = eventPublishes;
  app.locals.trustedEventDispatcher = trustedEventDispatcher;
  app.locals.eventRateLimiter = eventRateLimiter;
  app.locals.broker = broker;

  return app;
}

// ─── Auth Token Factory ──────────────────────────────────────────────────────

/**
 * Test-only: create the dashboard account a test token names, when it does not exist.
 * `authenticate` refuses a token whose account is gone and takes the role and group
 * from the database (H3b), so tokens from createAuthToken() need a matching row. An
 * existing account is left as it is: its database role wins, as in production. Never
 * mounted outside tests.
 */
export function provisionTokenAccounts(db: DatabaseType): RequestHandler {
  return (req, _res, next) => {
    const header = req.headers.authorization;
    const claims = header?.startsWith("Bearer ") ? jwt.decode(header.slice(7)) : null;
    if (claims && typeof claims === "object" && typeof claims.userId === "string") ensureTestAccount(db, claims as Record<string, unknown>);
    next();
  };
}

/** Insert the account described by token claims unless one with that id exists. */
export function ensureTestAccount(db: DatabaseType, claims: { userId?: unknown; username?: unknown; role?: unknown; groupId?: unknown }): void {
  const id = String(claims.userId);
  if (db.prepare("SELECT 1 FROM users WHERE id = ?").get(id)) return;
  const role = claims.role === "admin" ? "admin" : "user";
  const groupId = typeof claims.groupId === "string" && db.prepare("SELECT 1 FROM groups WHERE id = ?").get(claims.groupId) ? claims.groupId : null;
  const username = typeof claims.username === "string" ? claims.username : id;
  const taken = db.prepare("SELECT 1 FROM users WHERE username = ?").get(username);
  db.prepare("INSERT INTO users (id, username, password_hash, role, group_id, created_at) VALUES (?, ?, 'x', ?, ?, ?)")
    .run(id, taken ? `${username}#${id}` : username, role, groupId, Date.now());
}
/**
 * Generate a valid JWT token for test requests.
 * The token is signed with TEST_JWT_SECRET and will be accepted
 * by the authenticate middleware when the test app is running.
 */
export function createAuthToken(options?: {
  userId?: string;
  username?: string;
  role?: "admin" | "user";
  groupId?: string | null;
  sessionType?: "normal" | "public-demo";
}): string {
  const payload: Record<string, unknown> = {
    userId: options?.userId ?? "test-user-id",
    username: options?.username ?? "testuser",
    role: options?.role ?? "admin",
    groupId: options?.groupId ?? null,
  };
  if (options?.sessionType && options.sessionType !== "normal") {
    payload.sessionType = options.sessionType;
  }
  return jwt.sign(payload, TEST_JWT_SECRET, { expiresIn: "15m" });
}

// ─── Internal Stubs ──────────────────────────────────────────────────────────

/** Minimal stub for MqttService used by health routes and CommandService */
function createStubMqttService() {
  return {
    isConnected: () => false,
    publish: () => {},
    subscribe: () => {},
    unsubscribe: () => {},
    connect: async () => {},
    disconnect: async () => {},
  };
}

/** Silent logger that swallows all output during tests */
function createSilentLogger() {
  const noop = () => {};
  return {
    info: noop,
    warn: noop,
    error: noop,
    debug: noop,
    trace: noop,
    fatal: noop,
    child: () => createSilentLogger(),
  };
}
