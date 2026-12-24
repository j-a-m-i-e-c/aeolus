// Resolve the reviewed trigger for authored rules, edits and Library installs.
import { isValidCron } from "../../automations/cron-utils.js";
import type { StoredRule } from "../../automations/stored-rule-registration.js";
import { AUTOMATION_TRIGGER_TYPES } from "../../core/types.js";
import { validateSharedStatePattern } from "../../shared-state/shared-state-limits.js";
import { BadRequestError } from "../middleware/error-handler.js";

export interface ResolvedTrigger {
  triggerType: string;
  effectiveTriggerTopic: string;
  effectiveCronExpression: string | null;
}

/**
 * Resolve and validate trigger configuration shared by create (POST) and
 * update (PUT). On update, pass `existing` so omitted fields fall back to the
 * stored rule's values. Throws BadRequestError on an invalid trigger type or
 * cron expression.
 */
export function resolveTriggerConfig(
  input: { rawTriggerType?: unknown; triggerTopic?: unknown; cronExpression?: unknown },
  existing?: StoredRule,
): ResolvedTrigger {
  const triggerType = (input.rawTriggerType as string) || existing?.trigger_type || "mqtt";
  if (!(AUTOMATION_TRIGGER_TYPES as readonly string[]).includes(triggerType)) {
    throw new BadRequestError(
      `triggerType must be one of: ${AUTOMATION_TRIGGER_TYPES.map((t) => `'${t}'`).join(", ")}`,
    );
  }

  const rawCron = input.cronExpression;

  if (triggerType === "cron") {
    const effectiveExpr = rawCron !== undefined ? rawCron : existing?.cron_expression;
    if (!effectiveExpr || typeof effectiveExpr !== "string" || !effectiveExpr.trim()) {
      throw new BadRequestError("cronExpression is required when triggerType is 'cron'");
    }
    if (!isValidCron(effectiveExpr)) {
      throw new BadRequestError("Invalid cron expression");
    }
  }

  if (triggerType === "cron") {
    return {
      triggerType,
      effectiveTriggerTopic: "",
      effectiveCronExpression: rawCron !== undefined
        ? (rawCron as string).trim()
        : (existing?.cron_expression || ""),
    };
  }

  // `events` (F3-E2-C3) is woken only by a trusted dispatch: it carries no pattern at all.
  if (triggerType === "none" || triggerType === "events") {
    return { triggerType, effectiveTriggerTopic: "", effectiveCronExpression: null };
  }

  // mqtt and shared-state both carry a pattern in `trigger_topic`. The column
  // name is historical: for shared-state it holds a `<bucket>/<key>` Shared State
  // path pattern, not an MQTT topic. Reusing the column avoids a migration purely
  // to rename a field, and the trigger type is what gives the pattern its meaning.
  const rawTopic = input.triggerTopic;
  const effectiveTriggerTopic = existing
    ? (rawTopic !== undefined ? (rawTopic as string) : existing.trigger_topic)
    : ((rawTopic && typeof rawTopic === "string") ? rawTopic.trim() : "");

  if (triggerType === "shared-state") {
    const pattern = effectiveTriggerTopic.trim();
    if (!pattern) {
      throw new BadRequestError(
        "triggerTopic is required when triggerType is 'shared-state' — give a Shared State path pattern such as 'bunker-summary/#'",
      );
    }
    const rejection = validateSharedStatePattern(pattern);
    if (rejection) throw new BadRequestError(rejection);
    return { triggerType, effectiveTriggerTopic: pattern, effectiveCronExpression: null };
  }

  return { triggerType, effectiveTriggerTopic, effectiveCronExpression: null };
}
