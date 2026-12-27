// Read-side projections for the automation list and its execution history.
import type { Database } from "better-sqlite3";
import type { AccessTokenPayload } from "../../auth/token-service.js";
import type { PermissionResolver } from "../../auth/permission-resolver.js";
import type { ExecutionLog } from "../../automations/execution-log.js";
import type { StoredRule } from "../../automations/stored-rule-registration.js";
import type { RoleBindings } from "../../project-package/role-bindings.js";
import type { ActivationService } from "../../project-deployments/activation-service.js";

type Reader = Pick<AccessTokenPayload, "role" | "userId"> | undefined;

interface Dependencies {
  db: Database;
  resolver: Pick<PermissionResolver, "filterByPermission" | "hasResourcePermission">;
  executionLog: Pick<ExecutionLog, "getByRuleId" | "list">;
  roleBindings?: Pick<RoleBindings, "packageKinds">;
  activation: Pick<ActivationService, "activeGenerations" | "status">;
}

export function queryRuleById(db: Database, id: string): StoredRule | null {
  return db.prepare<[string], StoredRule>("SELECT * FROM automation_rules WHERE id = ?").get(id) ?? null;
}

export function createAutomationQueries({ db, resolver, executionLog, roleBindings, activation }: Dependencies) {
  function canRead(user: Reader, id: string): boolean {
    return user?.role === "admin" || resolver.hasResourcePermission(user?.userId ?? "", "automation", id, "read");
  }

  function readable(user: Reader, ids: string[]) {
    return new Set(resolver.filterByPermission(user?.userId ?? "", "automation", ids, "read"));
  }

  function history(user: Reader, ruleId: string | undefined, limit: number | undefined) {
    if (ruleId) {
      if (!canRead(user, ruleId)) return null;
      const entries = executionLog.getByRuleId(ruleId);
      return limit !== undefined && limit >= 0 ? entries.slice(0, limit) : entries;
    }
    if (user?.role === "admin") return executionLog.list(limit);

    // Apply the limit after checking permissions, so newer entries the caller
    // cannot read don't crowd out their own history.
    const all = executionLog.list();
    const allowed = readable(user, [...new Set(all.map(e => e.ruleId))]);
    const entries = all.filter(e => allowed.has(e.ruleId));
    return limit !== undefined && limit >= 0 ? entries.slice(0, limit) : entries;
  }

  function list(user: Reader) {
    const rows = db.prepare<[], StoredRule>("SELECT * FROM automation_rules ORDER BY created_at DESC").all();
    const packages = roleBindings?.packageKinds();
    const generations = activation.activeGenerations();
    const rules = rows.map(row => {
      const ruleType = row.rule_type || "form";
      const entry: Record<string, unknown> & { id: string } = {
        id: row.id,
        name: row.name,
        topic: row.trigger_topic,
        hasCondition: !!row.condition_type,
        source: "ui",
        ruleType,
        enabled: row.enabled === 1,
        triggerType: row.trigger_type || "mqtt",
        cronExpression: row.cron_expression || null,
        ownerTabId: row.owner_tab_id ?? null,
        authoredUnrestricted: row.authored_unrestricted === 1,
        hasUi: row.compiled_ui != null,
        // Clients use this exact revision for conditional edits and deletion.
        revision: row.revision,
      };
      if (packages) entry.package = packages.get(row.id) ?? null;
      entry.activeGeneration = generations.get(row.id) ?? null;
      entry.runtime = activation.status(row.id);
      if (ruleType === "form") {
        entry.actionType = row.action_type;
        entry.actionTarget = row.action_target;
        entry.actionParams = JSON.parse(row.action_params);
        entry.conditionType = row.condition_type;
        entry.conditionValue = row.condition_value;
      } else if (ruleType === "script") {
        entry.conditionType = row.condition_type;
        entry.conditionValue = row.condition_value;
        entry.structured = row.structured_metadata ? JSON.parse(row.structured_metadata) : null;
      }
      return entry;
    });
    if (user?.role === "admin") return rules;
    const allowed = readable(user, rules.map(rule => rule.id));
    return rules.filter(rule => allowed.has(rule.id));
  }

  return { canRead, history, list };
}
