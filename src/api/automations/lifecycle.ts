// Mutations of existing rules after the router's write and authoring checks.
// Keep the database work and runtime reconciliation synchronous. A queued
// execution must never see the old registration after a successful delete.
import { randomUUID } from "node:crypto";
import type { EventEmitter } from "node:events";
import type { Database } from "better-sqlite3";
import type { AccessTokenPayload } from "../../auth/token-service.js";
import type { AutomationStateStore } from "../../automations/automation-state-store.js";
import type { StoredRule } from "../../automations/stored-rule-registration.js";
import { CONFIGURATION_INVALIDATED } from "../../core/event-bus.js";
import { deletionReductions } from "../../event-subscriptions/event-authority.js";
import { withEventReduction } from "../../event-subscriptions/subscription-store.js";
import logger from "../../logger.js";
import type { ProjectApiStore } from "../../project-api/publication-store.js";
import type { ActivationService } from "../../project-deployments/activation-service.js";
import type { RoleBindings } from "../../project-package/role-bindings.js";
import { watchTabUnlink } from "../../tabs/tab-unlink.js";
import { ConflictError } from "../middleware/error-handler.js";
import { PreconditionRequiredError } from "../middleware/revision-precondition.js";

interface Dependencies {
  db: Database;
  bus: EventEmitter;
  activation: Pick<ActivationService, "reconcile">;
  stateStore?: Pick<AutomationStateStore, "deleteRows" | "forgetDeleted">;
  roleBindings?: Pick<RoleBindings, "activationProblems" | "isInstalledPackage">;
  projectApis?: Pick<ProjectApiStore, "deleteWithAutomation" | "disableAutomation">;
}

interface Mutation {
  user: Pick<AccessTokenPayload, "userId" | "username"> | undefined;
  mutationId: string | null;
}

function auditContext({ user, mutationId }: Mutation) {
  return {
    actor: { userId: user?.userId ?? "unknown", username: user?.username ?? "unknown" },
    requestId: mutationId ?? randomUUID(),
  };
}

export function createAutomationLifecycle({ db, bus, activation, stateStore, roleBindings, projectApis }: Dependencies) {
  function remove(existing: StoredRule, expectedRevision: number, mutation: Mutation) {
    const { id } = existing;
    // Both sources of access disappear in the delete transaction. Capture
    // the recipients before the cascade for the final WebSocket notification.
    const tabs = db.prepare<[string], { tabId: string }>(
      "SELECT tab_id AS tabId FROM automation_tab_assignments WHERE automation_id = ?",
    ).all(id);
    const tombstoneTabIds = new Set(tabs.map(row => row.tabId));
    if (existing.owner_tab_id) tombstoneTabIds.add(existing.owner_tab_id);

    const notifyUnlink = watchTabUnlink(db, bus);
    const deleteAutomation = () => {
      const deleted = db.prepare(
        "DELETE FROM automation_rules WHERE id = ? AND revision = ?",
      ).run(id, expectedRevision);
      if (deleted.changes !== 1) {
        throw new ConflictError("This automation changed on the server before it could be deleted");
      }
      stateStore?.deleteRows(id);
    };

    // The published API, all event approvals this deletion ends, the rule
    // and its durable state must commit together under one reduction intent.
    const events = deletionReductions(db, id, Date.now(), mutation.user?.userId ?? "unknown");
    if (projectApis) {
      projectApis.deleteWithAutomation(id, auditContext(mutation), deleteAutomation, events);
    } else {
      withEventReduction(db, events, deleteAutomation);
    }

    // Only retire cached state and the registration after the commit.
    stateStore?.forgetDeleted(id);
    activation.reconcile(id);
    notifyUnlink();
    bus.emit(CONFIGURATION_INVALIDATED, {
      resource: "automation", id, revision: null, deleted: true,
      tabIds: [...tombstoneTabIds], mutationId: mutation.mutationId,
    });
    logger.info({ ruleId: id, ruleType: existing.rule_type }, "Automation rule deleted");
  }

  function enable(id: string, expectedRevision: number | undefined) {
    if (expectedRevision === undefined && roleBindings?.isInstalledPackage(id)) {
      throw new PreconditionRequiredError("Enabling an installed package needs the reviewed revision as If-Match");
    }
    // Check the reviewed revision and live device bindings in the same
    // synchronous transaction as the write.
    db.transaction(() => {
      if (expectedRevision !== undefined) {
        const current = db.prepare<[string], { revision: number }>(
          "SELECT revision FROM automation_rules WHERE id = ?",
        ).get(id)!.revision;
        if (current !== expectedRevision) {
          const stale = new ConflictError("This automation changed after it was reviewed; review it again before enabling it");
          stale.details = { reason: "revision-changed", revision: current };
          throw stale;
        }
      }
      const problems = roleBindings?.activationProblems(id) ?? [];
      if (problems.length) {
        const refused = new ConflictError("This automation cannot be enabled until every required device role is bound to a device that can fill it");
        refused.details = { reason: "bindings-incomplete", problems };
        throw refused;
      }
      db.prepare("UPDATE automation_rules SET enabled = 1 WHERE id = ?").run(id);
    })();
  }

  function setEnabled(existing: StoredRule, enabled: boolean, expectedRevision: number | undefined, mutation: Mutation) {
    const { id } = existing;
    if (enabled) {
      enable(id, expectedRevision);
      logger.info({ ruleId: id, actor: mutation.user?.userId }, "Automation enabled");
    } else if (projectApis) {
      // Disabling can stop a published API serving, which must be journaled.
      projectApis.disableAutomation(id, auditContext(mutation));
    } else {
      db.prepare("UPDATE automation_rules SET enabled = 0 WHERE id = ?").run(id);
    }

    const runtime = activation.reconcile(id);
    bus.emit(CONFIGURATION_INVALIDATED, {
      resource: "automation", id, revision: existing.revision, mutationId: mutation.mutationId,
    });
    return runtime;
  }

  return { remove, setEnabled };
}
