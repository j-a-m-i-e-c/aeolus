import { config } from "../config.js";
import logger from "../logger.js";
import { eventBus, DECLARED_EVENT_OUTCOME, EVENT_DISPATCH_OUTCOME, EVENT_BROKER_COPY_FAILED, AUTOMATION_STATE_CHANGE } from "../core/event-bus.js";
import { AutomationEngine } from "../automations/automation-engine.js";
import { ExecutionRecorder } from "../automations/execution-recorder.js";
import { AutomationEventService } from "../automations/automation-event-service.js";
import { Sandbox } from "../automations/sandbox.js";
import { createStoredRuleActivation } from "../automations/stored-rule-registration.js";
import type { EmissionEligibility, EmittingRun } from "../project-deployments/activation-service.js";
import { createAutomationNetworking } from "../security/automation-networking.js";
import { createRoleBindings } from "../project-package/role-bindings.js";
import { createDeploymentStore } from "../project-deployments/deployment-store.js";
import type { AdmitResult } from "../automations/execution-gate.js";
import type { Rule } from "../core/types.js";
import { TrustedEventDispatcher } from "../automations/trusted-event-dispatcher.js";
import { EventRateLimiter } from "../automations/event-rate-limiter.js";
import { reconcileEventSubscriptions } from "../event-subscriptions/re-evaluation.js";
import type { Database } from "better-sqlite3";
import type { DeviceRegistry } from "../core/device-registry.js";
import type { MachineAccessService } from "../access/service.js";
import type { createCommandPipeline } from "./commands.js";
import type { createMessaging } from "./messaging.js";
import type { createStorage } from "./storage.js";

interface Dependencies {
  db: Database;
  registry: DeviceRegistry;
  machineAccessService: Pick<MachineAccessService, "suspended">;
  commands: Pick<ReturnType<typeof createCommandPipeline>, "commandService" | "conditionRegistry" | "automationScopeResolver">;
  messaging: Pick<ReturnType<typeof createMessaging>, "mqttService" | "collector" | "commandHistoryStore">;
  storage: Pick<ReturnType<typeof createStorage>, "stateStore" | "dataStore" | "sharedStateStore" | "executionLog">;
}

/** Construct a single runtime and activation authority. The caller reconciles
 * subscriptions and loads saved projects before enabling trusted dispatch. */
export function createAutomationRuntime({ db, registry, machineAccessService, commands, messaging, storage }: Dependencies) {
  const { commandService, conditionRegistry, automationScopeResolver } = commands;
  const { mqttService, collector, commandHistoryStore } = messaging;
  const { stateStore, dataStore, sharedStateStore, executionLog } = storage;

  // Safe automation-to-automation event emitter over the reserved MQTT namespace
  // (phase-1 Req 6). Publishes only inside aeolus/events/<ruleId>/...; never a
  // Verified Command. Declared events (F3-E1) may be emitted only by the active,
  // running generation; the activation service below decides that. It is called only
  // while Logic runs, after `activation` is initialised.
  // F3-E2-C3: the trusted path. Only events.emit reaches the dispatcher; it delivers a declared
  // event to approved subscriptions in-process, never through the broker. It is enabled after
  // the journal, subscription reconciliation and project registration.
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
  const networking = createAutomationNetworking(db, config.publicDemo.enabled);
  const sandbox = new Sandbox({
    networking, commandService, deviceRegistry: registry, stateStore, dataStore, sharedStateStore,
    collector, scopeResolver: automationScopeResolver, automationEventService, commandHistoryStore, roleBindings,
    onStateChange: (ruleId, key, value) => {
      eventBus.emit(AUTOMATION_STATE_CHANGE, value === undefined
        ? { ruleId, key, deleted: true }
        : { ruleId, key, value });
    },
  });

  const executionRecorder = new ExecutionRecorder({ eventBus, executionLog, logger });
  const engine = new AutomationEngine(eventBus, {
    sandbox,
    commandService,
    scopeResolver: automationScopeResolver,
    executionRecorder,
    collector,
  });
  // The one activation authority (F2-D2): startup and every route share it, so runtime
  // status is one view. Startup registers each enabled automation from its verified
  // active deployment; it fires nothing and replays nothing.
  const activation = createStoredRuleActivation({ db, engine, deployments, commandService, conditionRegistry });
  return { engine, activation, roleBindings, deployments, networking, trustedEventDispatcher };
}
