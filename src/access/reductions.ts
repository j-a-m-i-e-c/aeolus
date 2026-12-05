// src/access/reductions.ts — what each journaled operation does to the database (H3a).
//
// applyReduction is the one implementation of every access reduction. The live path
// calls it inside its transaction with the exact targets it journaled; startup calls it
// to replay intents onto a database that missed them. It is idempotent and safe on any
// database state: a target that no longer exists is a no-op, a value already reduced
// further is left alone, and nothing is ever re-added. Its result can only grant less
// than the live system last did.
//
// Targets come from MACed journal records but are still checked here, so a malformed
// record fails instead of being half applied.

import type { Database as DatabaseType } from "better-sqlite3";
import type { JournalOp } from "./journal.js";

export type GrantRevokeReason = "revoked" | "unpublished" | "route-changed" | "api-deleted" | "publication-withdrawn" | "access-recovery" | "slug-retired";

export type ReductionTargets = {
  "key.revoke": { credentialId: string; at: number };
  "key.expire": { credentialId: string; expiresAt: number };
  "client.disable": { clientId: string; at: number };
  "grants.revoke": { grantIds: string[]; at: number; revokedBy: string; reason: GrantRevokeReason };
  "api.unpublish": { apiId: string; grantIds: string[]; at: number; revokedBy: string };
  "api.delete": { apiId: string; automationId: string; grantIds: string[]; at: number; revokedBy: string };
  "publisher.withdrawn": {
    userId: string; reason: "publisher-demoted" | "publisher-deleted";
    apis: Array<{ apiId: string; snapshotId: string }>; grantIds: string[]; at: number; revokedBy: string;
  };
  "access.recovery": { recoveryId: string; at: number };
  /** An API stops answering to `slug`: renamed to `newSlug`. */
  "api.slug.retire": { apiId: string; slug: string; newSlug: string; at: number; revokedBy: string };
  /** An automation that serves a published API is disabled, so the API stops serving. */
  "automation.disable": { automationId: string; at: number };
};

export type ReductionPlan = { [K in JournalOp]: { op: K; targets: ReductionTargets[K] } }[JournalOp];

export interface ReductionEffect {
  credentials: number;
  grants: number;
  clients: number;
  apis: number;
}

export class ReductionTargetError extends Error {
  constructor(op: string, what: string) {
    super(`Journaled ${op} has malformed targets (${what})`);
    this.name = "ReductionTargetError";
  }
}

const REASONS: GrantRevokeReason[] = ["revoked", "unpublished", "route-changed", "api-deleted", "publication-withdrawn", "access-recovery", "slug-retired"];
const str = (v: unknown): v is string => typeof v === "string" && v.length > 0 && v.length <= 200;
const time = (v: unknown): v is number => typeof v === "number" && Number.isSafeInteger(v) && v > 0;
const ids = (v: unknown): v is string[] => Array.isArray(v) && v.length <= 100_000 && v.every(str);

/** Check targets read back from the journal. Throws ReductionTargetError. */
export function checkTargets(op: JournalOp, t: Record<string, unknown>): ReductionPlan {
  const bad = (what: string): never => { throw new ReductionTargetError(op, what); };
  switch (op) {
    case "key.revoke": if (!str(t.credentialId) || !time(t.at)) bad("credentialId, at"); break;
    case "key.expire": if (!str(t.credentialId) || !time(t.expiresAt)) bad("credentialId, expiresAt"); break;
    case "client.disable": if (!str(t.clientId) || !time(t.at)) bad("clientId, at"); break;
    case "grants.revoke":
      if (!ids(t.grantIds) || !time(t.at) || !str(t.revokedBy) || !REASONS.includes(t.reason as GrantRevokeReason)) bad("grantIds, at, revokedBy, reason");
      break;
    case "api.unpublish": if (!str(t.apiId) || !ids(t.grantIds) || !time(t.at) || !str(t.revokedBy)) bad("apiId, grantIds, at, revokedBy"); break;
    case "api.delete": if (!str(t.apiId) || !str(t.automationId) || !ids(t.grantIds) || !time(t.at) || !str(t.revokedBy)) bad("apiId, automationId, grantIds, at, revokedBy"); break;
    case "publisher.withdrawn":
      if (!str(t.userId) || (t.reason !== "publisher-demoted" && t.reason !== "publisher-deleted") || !ids(t.grantIds) || !time(t.at) || !str(t.revokedBy)
        || !Array.isArray(t.apis) || !t.apis.every((a: unknown) => typeof a === "object" && a !== null && str((a as Record<string, unknown>).apiId) && str((a as Record<string, unknown>).snapshotId))) {
        bad("userId, reason, apis, grantIds, at, revokedBy");
      }
      break;
    case "access.recovery": if (!str(t.recoveryId) || !time(t.at)) bad("recoveryId, at"); break;
    case "api.slug.retire":
      if (!str(t.apiId) || !str(t.slug) || !str(t.newSlug) || t.slug === t.newSlug || !time(t.at) || !str(t.revokedBy)) bad("apiId, slug, newSlug, at, revokedBy");
      break;
    case "automation.disable": if (!str(t.automationId) || !time(t.at)) bad("automationId, at"); break;
  }
  return { op, targets: t } as ReductionPlan;
}

function revokeGrantIds(db: DatabaseType, grantIds: string[], at: number, revokedBy: string, reason: GrantRevokeReason): number {
  const update = db.prepare("UPDATE api_grants SET revoked_at = ?, revoked_by = ?, revoke_reason = ? WHERE id = ? AND revoked_at IS NULL");
  let count = 0;
  for (const id of grantIds) count += update.run(at, revokedBy, reason, id).changes;
  return count;
}

/** Every grant to an API that existed at `at` and is still active. */
function revokeApiGrants(db: DatabaseType, apiId: string, at: number, revokedBy: string, reason: GrantRevokeReason): number {
  return db.prepare("UPDATE api_grants SET revoked_at = ?, revoked_by = ?, revoke_reason = ? WHERE api_id = ? AND revoked_at IS NULL AND granted_at <= ?")
    .run(at, revokedBy, reason, apiId, at).changes;
}

function unpublish(db: DatabaseType, apiId: string, at: number): number {
  return db.prepare("UPDATE project_apis SET published_snapshot_id = NULL, updated_at = ? WHERE id = ? AND published_snapshot_id IS NOT NULL").run(at, apiId).changes;
}

/** Apply one reduction. Idempotent; call inside a transaction. */
export function applyReduction(db: DatabaseType, plan: ReductionPlan): ReductionEffect {
  const effect: ReductionEffect = { credentials: 0, grants: 0, clients: 0, apis: 0 };
  switch (plan.op) {
    case "key.revoke": {
      const t = plan.targets;
      effect.credentials = db.prepare("UPDATE api_credentials SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL").run(t.at, t.credentialId).changes;
      break;
    }
    case "key.expire": {
      const t = plan.targets;
      effect.credentials = db.prepare("UPDATE api_credentials SET expires_at = ? WHERE id = ? AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)")
        .run(t.expiresAt, t.credentialId, t.expiresAt).changes;
      break;
    }
    case "client.disable": {
      const t = plan.targets;
      effect.clients = db.prepare("UPDATE api_clients SET status = 'disabled', updated_at = ? WHERE id = ? AND status <> 'disabled'").run(t.at, t.clientId).changes;
      break;
    }
    case "grants.revoke": {
      const t = plan.targets;
      effect.grants = revokeGrantIds(db, t.grantIds, t.at, t.revokedBy, t.reason);
      break;
    }
    case "api.unpublish":
    case "api.delete": {
      const t = plan.targets;
      const reason = plan.op === "api.delete" ? "api-deleted" : "unpublished";
      effect.grants = revokeGrantIds(db, t.grantIds, t.at, t.revokedBy, reason) + revokeApiGrants(db, t.apiId, t.at, t.revokedBy, reason);
      effect.apis = unpublish(db, t.apiId, t.at);
      break;
    }
    case "publisher.withdrawn": {
      const t = plan.targets;
      // The APIs withdrawn at the time, and any API still serving a snapshot this
      // publisher approved by then (a database restored from before a later republish).
      const still = db.prepare(`SELECT a.id FROM project_apis a JOIN project_api_snapshots s ON s.id = a.published_snapshot_id
          WHERE s.published_by = ? AND s.published_at <= ?`).all(t.userId, t.at) as Array<{ id: string }>;
      const apiIds = new Set([...t.apis.map((api) => api.apiId), ...still.map((row) => row.id)]);
      effect.grants = revokeGrantIds(db, t.grantIds, t.at, t.revokedBy, "publication-withdrawn");
      for (const apiId of apiIds) {
        effect.grants += revokeApiGrants(db, apiId, t.at, t.revokedBy, "publication-withdrawn");
        effect.apis += unpublish(db, apiId, t.at);
      }
      break;
    }
    case "api.slug.retire": {
      // Only while the API still answers to the old slug; once it has moved on (this
      // change, or a later one), nothing is done.
      const t = plan.targets;
      const current = db.prepare("SELECT slug FROM project_apis WHERE id = ?").pluck().get(t.apiId) as string | undefined;
      if (current !== t.slug) break;
      const holder = db.prepare("SELECT id FROM project_apis WHERE slug = ?").pluck().get(t.newSlug) as string | undefined;
      if (holder === undefined) {
        // Move it as the live change did. A retired new slug was reclaimed by that change.
        // The rename trigger retires the old slug.
        db.prepare("DELETE FROM project_api_retired_slugs WHERE slug = ?").run(t.newSlug);
        effect.apis = db.prepare("UPDATE project_apis SET slug = ?, updated_at = ? WHERE id = ?").run(t.newSlug, t.at, t.apiId).changes;
      } else {
        // Another API holds the new slug in this database, so the rename cannot be
        // reproduced. Withdraw the API instead: the old URL must not serve its grants.
        effect.grants = revokeApiGrants(db, t.apiId, t.at, t.revokedBy, "slug-retired");
        effect.apis = unpublish(db, t.apiId, t.at);
      }
      break;
    }
    case "automation.disable": {
      const t = plan.targets;
      effect.apis = db.prepare("UPDATE automation_rules SET enabled = 0 WHERE id = ? AND enabled <> 0").run(t.automationId).changes;
      break;
    }
    case "access.recovery": {
      const t = plan.targets;
      effect.credentials = db.prepare("UPDATE api_credentials SET revoked_at = ? WHERE revoked_at IS NULL AND created_at <= ?").run(t.at, t.at).changes;
      effect.grants = db.prepare("UPDATE api_grants SET revoked_at = ?, revoked_by = 'access-recovery', revoke_reason = 'access-recovery' WHERE revoked_at IS NULL AND granted_at <= ?")
        .run(t.at, t.at).changes;
      break;
    }
  }
  return effect;
}

/** Machine authority that would work if access were not suspended. */
export function liveMachineAuthority(db: DatabaseType, now: number): { credentials: number; grants: number } {
  const credentials = (db.prepare("SELECT COUNT(*) AS n FROM api_credentials WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)").get(now) as { n: number }).n;
  const grants = (db.prepare("SELECT COUNT(*) AS n FROM api_grants WHERE revoked_at IS NULL").get() as { n: number }).n;
  return { credentials, grants };
}
