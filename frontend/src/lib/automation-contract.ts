import type { AutomationProjectSource } from "./automation-project-model";
import type { RuntimeStatus } from "./deployment-api";

/** Shared State paths and MQTT topics use the same field but separate namespaces. */
export const AUTOMATION_TRIGGER_TYPES = ["mqtt", "cron", "none", "shared-state", "events"] as const;
export type AutomationTriggerType = typeof AUTOMATION_TRIGGER_TYPES[number];

export function isAutomationTriggerType(value: unknown): value is AutomationTriggerType {
  return AUTOMATION_TRIGGER_TYPES.some(type => type === value);
}

/** Fields read by the project list, automation pane and schedule viewer. */
export interface AutomationRule {
  id: string;
  name: string;
  topic: string;
  source: "ui";
  ruleType: "form" | "script";
  enabled: boolean;
  revision: number;
  authoredUnrestricted: boolean;
  hasCondition: boolean;
  hasUi?: boolean;
  triggerType?: AutomationTriggerType;
  cronExpression?: string | null;
  actionType?: string;
  activeGeneration?: number | null;
  runtime?: RuntimeStatus | null;
  package?: { installed: boolean } | null;
  structured?: { trigger: string; conditions: string[]; actions: string[] } | null;
}

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function strings(value: unknown): value is string[] {
  return Array.isArray(value) && value.every(item => typeof item === "string");
}

function validRuntime(value: unknown): value is RuntimeStatus {
  if (!record(value) || !Number.isFinite(value.since) ||
      (value.generation !== null && !Number.isSafeInteger(value.generation))) return false;
  if (value.state === "running" || value.state === "stopped") return true;
  if (typeof value.reason !== "string") return false;
  return (value.state === "not-running" && typeof value.message === "string") ||
    (value.state === "paused" && Number.isSafeInteger(value.running));
}

type ListRow = Omit<AutomationRule, "structured"> & { structured?: unknown };

function isRule(row: unknown): row is ListRow {
  return record(row) && typeof row.id === "string" && !!row.id.trim()
    && typeof row.name === "string" && typeof row.topic === "string"
    && row.source === "ui" && (row.ruleType === "form" || row.ruleType === "script")
    && typeof row.revision === "number" && Number.isSafeInteger(row.revision) && row.revision >= 1
    && typeof row.enabled === "boolean" && typeof row.authoredUnrestricted === "boolean"
    && typeof row.hasCondition === "boolean" && (row.hasUi === undefined || typeof row.hasUi === "boolean")
    && (row.triggerType === undefined || isAutomationTriggerType(row.triggerType))
    && (row.cronExpression == null || typeof row.cronExpression === "string")
    && (row.actionType === undefined || typeof row.actionType === "string")
    && (row.activeGeneration == null || Number.isSafeInteger(row.activeGeneration))
    && (row.runtime == null || validRuntime(row.runtime))
    && (row.package == null || (record(row.package) && typeof row.package.installed === "boolean"));
}

function readDiagram(value: unknown): AutomationRule["structured"] {
  if (value == null) return value;
  // Older scripts may carry just the action labels. Without a complete diagram
  // the pane can still show activity or its custom UI, and the rule stays editable.
  if (!record(value) || typeof value.trigger !== "string" || !strings(value.conditions) || !strings(value.actions)) {
    return null;
  }
  return { trigger: value.trigger, conditions: value.conditions, actions: value.actions };
}

// Reject the whole snapshot. Dropping a bad row could look like a deletion or
// unlock actions while the server's actual revision is still unknown.
export function parseAutomationList(rows: unknown): AutomationRule[] {
  if (!Array.isArray(rows) || !rows.every(isRule) || new Set(rows.map(row => row.id)).size !== rows.length) {
    throw new Error("Invalid automation list");
  }
  return rows.map(row => ({ ...row, structured: readDiagram(row.structured) }));
}

export function isAutomationToggleReceipt(value: unknown, enabled: boolean): boolean {
  return record(value) && value.success === true && value.enabled === enabled;
}

export function isAutomationProject(value: unknown): value is AutomationProjectSource & { automationId: string; revision: number } {
  return record(value) && typeof value.automationId === "string" && Number.isSafeInteger(value.revision)
    && typeof value.logicEntry === "string" && (value.uiEntry === null || typeof value.uiEntry === "string")
    && (value.legacyProjection === undefined || typeof value.legacyProjection === "boolean")
    && Array.isArray(value.files) && value.files.every(file =>
      record(file) && typeof file.path === "string" && typeof file.content === "string");
}
