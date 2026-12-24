// The authoring and Library routes own the transaction, permissions and activation.
import type { Database as DatabaseType } from "better-sqlite3";
import { saveAutomationProject, type CompiledAutomationProject } from "../../automations/automation-project.js";
import type { StoredRule } from "../../automations/stored-rule-registration.js";

export interface NewScriptAutomation {
  id: string;
  name: string;
  triggerTopic: string;
  triggerType: string;
  cronExpression: string | null;
  conditionType: string | null;
  conditionValue: string | null;
  compiled: CompiledAutomationProject;
  authoredUnrestricted: 0 | 1;
  ownerTabId: string | null;
  /** False inserts the automation disabled: nothing registers it until it is enabled. */
  enabled: boolean;
  now: number;
}

/**
 * Insert a script automation and its project, as `POST /api/automations` does. Registers
 * nothing: the caller decides whether to register it, and only an enabled one may be.
 * Run it inside the caller's transaction when other rows must commit with it. Returns the
 * stored row (revision 1).
 */
export function insertScriptAutomation(db: DatabaseType, input: NewScriptAutomation): StoredRule {
  const { compiled } = input;
  const enabled = input.enabled ? 1 : 0;
  db.prepare(
    `INSERT INTO automation_rules (id, name, trigger_topic, condition_type, condition_value, action_type, action_target, action_params, rule_type, script_source, compiled_js, structured_metadata, ui_source, compiled_ui, trigger_type, cron_expression, authored_unrestricted, owner_tab_id, enabled, created_at)
     VALUES (?, ?, ?, ?, ?, 'script', '', '{}', 'script', ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(input.id, input.name, input.triggerTopic, input.conditionType, input.conditionValue, compiled.logicSource, compiled.compiledJs,
    compiled.uiSource, compiled.compiledUi, input.triggerType, input.cronExpression, input.authoredUnrestricted, input.ownerTabId, enabled, input.now);
  saveAutomationProject(db, input.id, compiled);
  return {
    id: input.id, name: input.name, trigger_topic: input.triggerTopic,
    condition_type: input.conditionType, condition_value: input.conditionValue,
    action_type: "script", action_target: "", action_params: "{}",
    rule_type: "script", script_source: compiled.logicSource ?? null, compiled_js: compiled.compiledJs,
    structured_metadata: null, ui_source: compiled.uiSource, compiled_ui: compiled.compiledUi,
    trigger_type: input.triggerType, cron_expression: input.cronExpression,
    authored_unrestricted: input.authoredUnrestricted, owner_tab_id: input.ownerTabId,
    enabled, created_at: input.now, revision: 1,
  };
}
