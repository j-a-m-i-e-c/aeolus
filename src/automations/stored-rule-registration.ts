// Registration is shared by startup and live activation. The activation service
// verifies the deployment and owns reconciliation, the engine owns execution.
import type { Database as DatabaseType } from "better-sqlite3";
import type { DeviceRegistry } from "../core/device-registry.js";
import type { AutomationTriggerType, EventContext, Rule } from "../core/types.js";
import logger from "../logger.js";
import { createActivationService, type ActivationService, type RegistrationExtras } from "../project-deployments/activation-service.js";
import type { DeploymentStore } from "../project-deployments/deployment-store.js";
import type { AutomationEngine } from "./automation-engine.js";
import type { ActionDescriptor, CommandService } from "./command-service.js";
import type { ConditionRegistry } from "./condition-registry.js";

export interface StoredRule {
  id: string;
  name: string;
  trigger_topic: string;
  condition_type: string | null;
  condition_value: string | null;
  action_type: string;
  action_target: string;
  action_params: string;
  rule_type: "form" | "script";
  script_source: string | null;
  compiled_js: string | null;
  structured_metadata: string | null;
  ui_source: string | null;
  compiled_ui: string | null;
  trigger_type: string | null;
  cron_expression: string | null;
  authored_unrestricted: number;
  owner_tab_id: string | null;
  enabled: number;
  created_at: number;
  revision: number;
}

interface RegistrationDeps {
  engine: AutomationEngine;
  commandService: Pick<CommandService, "execute">;
  conditionRegistry?: Pick<ConditionRegistry, "buildCondition">;
}

export function createStoredRuleActivation(options: RegistrationDeps & {
  db: DatabaseType;
  deployments?: Pick<DeploymentStore, "capture">;
}): ActivationService {
  const { db, engine, deployments } = options;
  return createActivationService<StoredRule>({
    db, engine, deployments,
    register: (row, generation, extras) => registerStoredRule(options, row, generation, extras),
  });
}

function savedCondition(stored: StoredRule, registry: RegistrationDeps["conditionRegistry"]): Rule["condition"] {
  // Clearing the type explicitly removes the condition, even if a previous
  // value remains. A declared condition must never become unconditional.
  if (!stored.condition_type) return undefined;
  try {
    const predicate = registry?.buildCondition(stored.condition_type, stored.condition_value);
    if (typeof predicate === "function") return predicate;
  } catch {
    // Registration errors are shown to readers. Never expose a connector's error.
  }
  throw new Error("The saved condition is unavailable. Check its settings and connector, then disable and re-enable this automation.");
}

function registerStoredRule(
  { engine, commandService, conditionRegistry }: RegistrationDeps,
  stored: StoredRule,
  deploymentGeneration?: number,
  extras?: Partial<RegistrationExtras>,
): void {
  const eventContracts = extras?.eventContracts;
  const activation = extras?.activationId !== undefined ? { activationId: extras.activationId } : {};
  // If trigger_topic is empty, the rule is manual-only — still register it
  // so it's accessible via getRule() for the /fire endpoint, but it will
  // never match any incoming event topic (empty string won't match).
  const effectiveTopic = stored.trigger_topic || "";

  // Determine trigger type and cron expression
  const triggerType = (stored.trigger_type as AutomationTriggerType) || "mqtt";
  const cronExpression = stored.cron_expression || undefined;

  const condition = savedCondition(stored, conditionRegistry);

  if (stored.rule_type === "script" && stored.compiled_js) {
    // Script rule — action runs compiled JS through the Sandbox
    const compiledJs = stored.compiled_js;
    const action = async (_context: EventContext) => {
      // AutomationEngine dispatches compiled_js through the sandbox.
      logger.info({ ruleId: stored.id, name: stored.name }, "Script rule triggered (sandbox dispatch pending engine wiring)");
    };

    // Register with compiled_js attached so AutomationEngine can detect script rules
    const rule: Rule = {
      id: stored.id,
      topic: effectiveTopic,
      name: stored.name,
      condition,
      action,
      compiled_js: compiledJs,
      triggerType,
      cronExpression,
      ...(deploymentGeneration !== undefined ? { deploymentGeneration } : {}),
      ...(eventContracts ? { eventContracts } : {}),
      ...activation,
    };
    engine.register(rule);
  } else {
    // Form rule — dispatch through CommandService without a requested tier, so the
    // boundary resolves the highest tier the TARGET DEVICE can actually prove.
    const params = JSON.parse(stored.action_params);
    const action = async (_context: EventContext) => {
      const descriptor: ActionDescriptor = {
        type: stored.action_type,
        target: stored.action_target,
        params,
      };
      return commandService.execute(descriptor, stored.id);
    };

    engine.register({
      id: stored.id,
      topic: effectiveTopic,
      name: stored.name,
      condition,
      action,
      triggerType,
      cronExpression,
    });
  }
}

/** Compatibility entry point for callers registering a single stored rule. */
export function registerUiRule(
  engine: AutomationEngine,
  _registry: DeviceRegistry,
  commandService: CommandService,
  stored: StoredRule,
  conditionRegistry?: ConditionRegistry,
  deploymentGeneration?: number,
  extras?: Partial<RegistrationExtras>,
): void {
  registerStoredRule({ engine, commandService, conditionRegistry }, stored, deploymentGeneration, extras);
}

/**
 * Startup: register every enabled automation from its verified active deployment
 * (F2-D2). Fires nothing and replays nothing. Pass `activation` to share runtime status
 * with the routes; otherwise one is built for this engine.
 */
export function loadUiRules(
  engine: AutomationEngine,
  db: DatabaseType,
  _registry: DeviceRegistry,
  commandService: CommandService,
  conditionRegistry?: ConditionRegistry,
  deployments?: Pick<DeploymentStore, "capture">,
  activation?: ActivationService,
): void {
  const service = activation ?? createStoredRuleActivation({ db, engine, deployments, commandService, conditionRegistry });
  service.startup();
}
