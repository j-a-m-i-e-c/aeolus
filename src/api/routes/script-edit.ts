// The project-only and full rule endpoints share one save transaction.
// Callers have already checked authoring permissions and compiled the project.
import type { Database as DatabaseType } from "better-sqlite3";
import { saveAutomationProject, type CompiledAutomationProject } from "../../automations/automation-project.js";
import type { StoredRule } from "../../automations/stored-rule-registration.js";
import { NO_REEVALUATION, planEventReductions, withDeploymentReevaluation } from "../../event-subscriptions/re-evaluation.js";
import type { ActivationService } from "../../project-deployments/activation-service.js";
import { BadRequestError, ConflictError } from "../middleware/error-handler.js";

type ScriptEdit = {
  id: string;
  expectedRevision: number;
  actor: string;
} & (
  | { project: CompiledAutomationProject; rule?: never }
  | { project: CompiledAutomationProject | null; rule: StoredRule }
);

function prepareRuleUpdate(db: DatabaseType, edit: ScriptEdit) {
  const { id, expectedRevision, rule, project } = edit;
  if (!rule) {
    return () => db.prepare(`UPDATE automation_rules
      SET script_source = ?, compiled_js = ?, structured_metadata = NULL,
          ui_source = ?, compiled_ui = ?, revision = revision + 1
      WHERE id = ? AND revision = ?`)
      .run(project.logicSource, project.compiledJs, project.uiSource, project.compiledUi, id, expectedRevision);
  }

  // Fall back as a whole. A new project can deliberately clear the previous UI.
  const projection = project ?? {
    logicSource: rule.script_source,
    compiledJs: rule.compiled_js,
    uiSource: rule.ui_source,
    compiledUi: rule.compiled_ui,
  };
  if (!projection.logicSource || !projection.compiledJs) {
    throw new BadRequestError("script automation has no compiled Automation Project runtime projection");
  }
  return () => db.prepare(
    `UPDATE automation_rules SET name = ?, trigger_topic = ?, condition_type = ?, condition_value = ?,
       script_source = ?, compiled_js = ?, structured_metadata = ?, ui_source = ?, compiled_ui = ?,
       trigger_type = ?, cron_expression = ?, revision = revision + 1
     WHERE id = ? AND revision = ?`
  ).run(
    rule.name, rule.trigger_topic, rule.condition_type, rule.condition_value,
    projection.logicSource, projection.compiledJs, project ? null : rule.structured_metadata,
    projection.uiSource, projection.compiledUi, rule.trigger_type, rule.cron_expression, id, expectedRevision,
  );
}

export function commitScriptEdit(db: DatabaseType, activation: ActivationService, edit: ScriptEdit) {
  const { id, actor, project } = edit;
  // Reject invalid projections before any journalled event reductions.
  const updateRule = prepareRuleUpdate(db, edit);
  const plan = project
    ? planEventReductions(db, id, project.events, Date.now(), actor, "save")
    : NO_REEVALUATION;
  withDeploymentReevaluation(db, plan, () => {
    if (updateRule().changes !== 1) {
      throw new ConflictError("This automation changed on the server while you were editing it");
    }
    if (project) saveAutomationProject(db, id, project);
    // Trigger and condition edits can change the deployment even without new files.
    activation.commit(id, { origin: "source", actor });
  });

  // Reconcile only after both the source and deployment history have committed.
  return activation.reconcile(id);
}
