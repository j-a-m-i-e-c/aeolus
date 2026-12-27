// src/db/migrations/index.ts — Migration interface, registry, and duplicate-id guard

import type { Database as DatabaseType } from "better-sqlite3";

/**
 * A single, uniquely-identified, ordered unit of schema or data change.
 *
 * Each migration has a numeric `id` that defines its ordering, a human-readable
 * `name` for logs and history, and a synchronous `up` operation that applies the
 * change. The optional `down` is reserved for a future version (R10.4) and is
 * never invoked in v1.
 */
export interface Migration {
  /** Unique, ascending identifier that defines ordering. Baseline is 1. */
  id: number;
  /** Human-readable name for logs and history, e.g. "baseline". */
  name: string;
  /** Forward operation. Synchronous to match better-sqlite3. Must be guarded/idempotent-safe. */
  up(db: DatabaseType): void;
  /** Reserved for a future version (R10.4). Never called in v1. */
  down?(db: DatabaseType): void;
}

/**
 * Validate that no two migrations share the same id.
 * Throws an Error naming the duplicated id when a conflict is found.
 * Called before any migration is applied (R2.5).
 */
export function assertUniqueIds(migrations: Migration[]): void {
  const seen = new Set<number>();
  for (const m of migrations) {
    if (seen.has(m.id)) {
      throw new Error(`Duplicate migration id detected: ${m.id}`);
    }
    seen.add(m.id);
  }
}

// ─── Migration registry (ordered by ascending id) ────────────────────────────

import { baseline } from "./001-baseline.js";
import { automationRulesColumns } from "./002-automation-rules-columns.js";
import { devicesRemoveCheck } from "./003-devices-remove-check.js";
import { automationRulesCompletionTier } from "./004-automation-rules-completion-tier.js";
import { executionHistory } from "./005-execution-history.js";
import { automationTabAssignments } from "./006-automation-tab-assignments.js";
import { mqttPrivateTopics } from "./007-mqtt-private-topics.js";
import { mqttDeviceSourceTopics } from "./008-mqtt-device-source-topics.js";
import { connectorInstanceOwnership } from "./009-connector-instance-ownership.js";
import { collectionTabAssignments } from "./010-collection-tab-assignments.js";
import { automationAuthorizationScope } from "./011-automation-authorization-scope.js";
import { automationDemoAccess } from "./012-automation-demo-access.js";
import { commandHistoryAndMqttProfile } from "./013-command-history-and-mqtt-profile.js";
import { automationRulesDropCompletionTier } from "./014-automation-rules-drop-completion-tier.js";
import { automationProjects } from "./015-automation-projects.js";
import { promoteLegacyAutomationProjects } from "./016-promote-legacy-automation-projects.js";
import { commandCapabilitySnapshot } from "./017-command-capability-snapshot.js";
import { commandTriggerProvenance } from "./018-command-trigger-provenance.js";
import { sessionPolicies } from "./019-session-policies.js";
import { mutationRevisions } from "./020-mutation-revisions.js";
import { projectApiPublications } from "./021-project-api-publications.js";
import { projectApiAccess } from "./022-project-api-access.js";
import { machineAccessState } from "./023-machine-access-state.js";
import { projectPackages } from "./024-project-packages.js";
import { automationRoleBindings } from "./025-automation-role-bindings.js";
import { projectDeployments } from "./026-project-deployments.js";
import { activeDeployments } from "./027-active-deployments.js";
import { deploymentNotes } from "./028-deployment-notes.js";
import { eventSubscriptions } from "./029-event-subscriptions.js";
import { eventSubscriptionsRebindAfterWithdrawal } from "./030-event-subscriptions-rebind-after-withdrawal.js";
import { libraryInstallReceipts } from "./031-library-install-receipts.js";
import { automationNetworkGrants } from "./032-automation-network-grants.js";
import { deviceStateProvenance } from "./033-device-state-provenance.js";
import { tabResources } from "./034-tab-resources.js";

export const migrations: Migration[] = [
  baseline,                      // id 1
  automationRulesColumns,        // id 2
  devicesRemoveCheck,            // id 3
  automationRulesCompletionTier, // id 4
  executionHistory,              // id 5
  automationTabAssignments,      // id 6
  mqttPrivateTopics,             // id 7
  mqttDeviceSourceTopics,        // id 8
  connectorInstanceOwnership,    // id 9
  collectionTabAssignments,      // id 10
  automationAuthorizationScope,  // id 11
  automationDemoAccess,          // id 12
  commandHistoryAndMqttProfile,  // id 13
  automationRulesDropCompletionTier, // id 14
  automationProjects,                // id 15
  promoteLegacyAutomationProjects,   // id 16
  commandCapabilitySnapshot,         // id 17
  commandTriggerProvenance,          // id 18
  sessionPolicies,                  // id 19
  mutationRevisions,                // id 20
  projectApiPublications,           // id 21
  projectApiAccess,                 // id 22
  machineAccessState,               // id 23
  projectPackages,                  // id 24
  automationRoleBindings,           // id 25
  projectDeployments,               // id 26
  activeDeployments,                // id 27
  deploymentNotes,                  // id 28
  eventSubscriptions,               // id 29
  eventSubscriptionsRebindAfterWithdrawal, // id 30
  libraryInstallReceipts,            // id 31
  automationNetworkGrants,           // id 32
  deviceStateProvenance,             // id 33
  tabResources,                      // id 34
];
