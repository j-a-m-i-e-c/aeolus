// src/event-subscriptions/re-evaluation.ts — event approvals against deployments (F3-E2-C2,
// application-events §6.2, §6.3, §6a).
//
// An approval binds a consumer alias to one producer's event, version and contract digest.
// When either side activates a deployment whose contracts no longer match, the approval
// ends: `stale` when the contract or the alias's declaration changed, `unavailable` when the
// producer stops publishing the event or the consumer stops declaring the alias.
//
// Every save path, F2 restore and startup computes that plan before its transaction, then
// runs the transaction through one H3a intent that ends exactly those approvals with the
// deployment change (withDeploymentReevaluation). When the journal cannot record it, the
// whole change is refused (E2-3). Nothing here can enter `approved`.
import type { Database as DatabaseType } from "better-sqlite3";
import { randomUUID } from "node:crypto";
import { MachineAccessError } from "../access/service.js";
import { eventContractsFromFiles, type EventContracts } from "../automations/event-contracts.js";
import { decodeDeployment, readDeploymentContent } from "../project-deployments/deployment-content.js";
import logger from "../logger.js";
import { hasEventSubscriptions, type EventReduction, type EventReductionTargets, type ReductionCause } from "./event-authority.js";
import { withEventReduction } from "./subscription-store.js";

/** A non-approved row that loses its counterpart: not a reduction, so not journaled. */
export interface UnapprovedTransition {
  subscriptionId: string;
  reason: "producer-not-declaring" | "alias-removed";
}

export interface DeploymentReevaluation {
  /** Approvals that end, journaled as one intent. Null when none do. */
  reductions: EventReductionTargets | null;
  unapproved: UnapprovedTransition[];
}

export const NO_REEVALUATION: DeploymentReevaluation = { reductions: null, unapproved: [] };

/**
 * The event contracts `automationId` runs now: those of its active deployment, or, without
 * deployment history, of its stored projection. `ok: false` when they cannot be read, which
 * also keeps the automation from running (F3-E1).
 */
export function activeEventContracts(db: DatabaseType, automationId: string): { ok: true; contracts: EventContracts | null } | { ok: false } {
  try {
    const pointer = hasColumn(db, "automation_rules", "active_deployment_id")
      ? db.prepare("SELECT active_deployment_id FROM automation_rules WHERE id = ?").pluck().get(automationId) as string | null | undefined
      : null;
    if (pointer) {
      const content = db.prepare("SELECT content FROM project_deployments WHERE id = ? AND automation_id = ?").pluck().get(pointer, automationId) as string | undefined;
      if (content === undefined) return { ok: false };
      return { ok: true, contracts: eventContractsFromFiles(decodeDeployment(content).project.files) };
    }
    const projection = readDeploymentContent(db, automationId);
    return { ok: true, contracts: projection ? eventContractsFromFiles(projection.project.files) : null };
  } catch {
    return { ok: false };
  }
}

const columnCache = new WeakMap<DatabaseType, Map<string, boolean>>();
function hasColumn(db: DatabaseType, table: string, column: string): boolean {
  let cache = columnCache.get(db);
  if (!cache) columnCache.set(db, (cache = new Map()));
  const key = `${table}.${column}`;
  if (!cache.has(key)) cache.set(key, (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).some((c) => c.name === column));
  return cache.get(key)!;
}

interface Row {
  id: string;
  subscriber_automation_id: string;
  producer_automation_id: string | null;
  alias: string;
  event_name: string;
  event_version: number;
  status: string;
  approval_id: string | null;
  approved_digest: string | null;
}

/**
 * What activating `next` for `automationId` ends: every approval where it is the producer
 * and the event, version or digest no longer matches, and every approval where it is the
 * subscriber and the alias's declaration no longer matches. Also the non-approved rows that
 * become `unavailable`. Pure: reads only, changes nothing.
 */
export function planEventReductions(
  db: DatabaseType, automationId: string, next: EventContracts | null, at: number, by: string, cause: ReductionCause,
): DeploymentReevaluation {
  if (!hasEventSubscriptions(db)) return NO_REEVALUATION;
  const rows = db.prepare(`SELECT id, subscriber_automation_id, producer_automation_id, alias, event_name, event_version, status, approval_id, approved_digest
    FROM project_event_subscriptions
    WHERE (producer_automation_id = ? OR subscriber_automation_id = ?) AND status IN ('approved', 'pending', 'stale') ORDER BY id`)
    .all(automationId, automationId) as Row[];
  const reductions: EventReduction[] = [];
  const unapproved: UnapprovedTransition[] = [];
  const seen = new Set<string>();
  for (const row of rows) {
    const outcome = row.producer_automation_id === automationId ? asProducer(row, next) : asSubscriber(row, next);
    if (!outcome || seen.has(row.id)) continue;
    seen.add(row.id);
    if (row.status === "approved" && row.approval_id) {
      reductions.push({ subscriptionId: row.id, approvalId: row.approval_id, to: outcome.to, reason: outcome.reason });
    } else if (outcome.to === "unavailable") {
      unapproved.push({ subscriptionId: row.id, reason: outcome.reason as UnapprovedTransition["reason"] });
    }
  }
  return { reductions: reductions.length > 0 ? { reductions, at, by, cause } : null, unapproved };
}

type Outcome = { to: "stale" | "unavailable"; reason: string } | null;

function asProducer(row: Row, next: EventContracts | null): Outcome {
  const published = next?.publishes.get(row.event_name);
  if (!published) return { to: "unavailable", reason: "producer-not-declaring" };
  // The digest covers the name, version and schema (amendment B). A pending or stale row has
  // no digest to compare: its approval binds one later, against the version it was bound for.
  if (row.status === "approved" && published.digest !== row.approved_digest) return { to: "stale", reason: "producer-contract-changed" };
  return null;
}

function asSubscriber(row: Row, next: EventContracts | null): Outcome {
  const declared = next?.subscribes.find((s) => s.alias === row.alias);
  if (!declared) return { to: "unavailable", reason: "alias-removed" };
  if (declared.event !== row.event_name || declared.version !== row.event_version) {
    // Only an approval can go stale; an unapproved row is approved against the declaration later.
    return row.status === "approved" ? { to: "stale", reason: "consumer-declaration-changed" } : null;
  }
  return null;
}

function applyUnapproved(db: DatabaseType, transitions: UnapprovedTransition[], at: number, actor: string): void {
  for (const t of transitions) {
    const row = db.prepare("SELECT * FROM project_event_subscriptions WHERE id = ? AND status IN ('pending', 'stale')").get(t.subscriptionId) as
      (Row & { producer_ref: string }) | undefined;
    if (!row) continue;
    db.prepare(`UPDATE project_event_subscriptions SET status = 'unavailable', status_reason = ?, revision = revision + 1, updated_at = ? WHERE id = ?`)
      .run(t.reason, at, row.id);
    db.prepare(`INSERT INTO project_event_subscription_decisions
        (id, subscription_id, subscriber_automation_id, alias, producer_ref, event_name, event_version, kind, reason, actor, at)
        VALUES (?, ?, ?, ?, ?, ?, ?, 'unavailable', ?, ?, ?)`)
      .run(randomUUID(), row.id, row.subscriber_automation_id, row.alias, row.producer_ref, row.event_name, row.event_version, t.reason, actor, at);
  }
}

/**
 * Run a deployment change in one transaction with the approvals it ends: one H3a intent
 * when any approval ends (refused, changing nothing, when the journal cannot record it),
 * and the non-approved transitions in the same transaction.
 */
export function withDeploymentReevaluation<T>(db: DatabaseType, plan: DeploymentReevaluation, body: () => T): T {
  return withEventReduction(db, plan.reductions, () => {
    const result = body();
    if (plan.unapproved.length > 0) applyUnapproved(db, plan.unapproved, plan.reductions?.at ?? Date.now(), plan.reductions?.by ?? "system:activation");
    return result;
  });
}

export interface ReconcileReport {
  /** Approvals ended, all under one intent. */
  ended: number;
  /** Non-approved rows made unavailable. */
  unavailable: number;
  /** The journal could not record the reductions: nothing was applied (delivery is suspended). */
  deferred: boolean;
}

/**
 * Startup (§6a step 3), after the journal is verified and replayed and before any automation
 * registers: end every approval that does not match the active deployments, as one intent
 * (`cause: "startup"`). An automation whose contracts cannot be read is skipped: it does not
 * run. When the journal cannot record the reductions, nothing is applied and the next start
 * with a writable journal re-evaluates; machine access, and with it trusted delivery, is
 * suspended meanwhile.
 */
export function reconcileEventSubscriptions(db: DatabaseType, now: number = Date.now()): ReconcileReport {
  const empty = { ended: 0, unavailable: 0, deferred: false };
  if (!hasEventSubscriptions(db)) return empty;
  const ids = db.prepare(`SELECT producer_automation_id AS id FROM project_event_subscriptions WHERE producer_automation_id IS NOT NULL AND status IN ('approved', 'pending', 'stale')
    UNION SELECT subscriber_automation_id FROM project_event_subscriptions WHERE status IN ('approved', 'pending', 'stale') ORDER BY 1`).pluck().all() as string[];
  const reductions: EventReduction[] = [];
  const unapproved: UnapprovedTransition[] = [];
  const ending = new Set<string>();
  for (const id of ids) {
    const active = activeEventContracts(db, id);
    if (!active.ok) continue;
    const plan = planEventReductions(db, id, active.contracts, now, "system:startup", "startup");
    for (const r of plan.reductions?.reductions ?? []) if (!ending.has(r.subscriptionId)) { ending.add(r.subscriptionId); reductions.push(r); }
    for (const u of plan.unapproved) if (!ending.has(u.subscriptionId)) { ending.add(u.subscriptionId); unapproved.push(u); }
  }
  if (reductions.length === 0 && unapproved.length === 0) return empty;
  const plan: DeploymentReevaluation = {
    reductions: reductions.length > 0 ? { reductions, at: now, by: "system:startup", cause: "startup" } : null,
    unapproved,
  };
  try {
    withDeploymentReevaluation(db, plan, () => undefined);
  } catch (error) {
    if (!(error instanceof MachineAccessError) || error.code !== "unavailable") throw error;
    logger.warn({ approvals: reductions.length }, "Event subscription approvals that no longer match their deployments could not be ended: the access journal is unavailable, so trusted event delivery stays suspended; they are re-evaluated at the next start");
    return { ended: 0, unavailable: 0, deferred: true };
  }
  if (reductions.length > 0) logger.warn({ approvals: reductions.length }, "Ended event subscription approvals that no longer match the active deployments");
  return { ended: reductions.length, unavailable: unapproved.length, deferred: false };
}
