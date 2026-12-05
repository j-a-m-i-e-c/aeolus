// src/project-api/audit.ts — the one writer for Project API administrative history (ADR-0027).
//
// Callers write inside the transaction of the change they record, so a change whose
// record cannot be stored rolls back with it. Records hold identities, hashes and
// structured metadata only: never source, bundles, keys or secrets.

import { createHash } from "node:crypto";
import type { Database as DatabaseType } from "better-sqlite3";

export interface AuditContext {
  actor: { userId: string; username: string };
  /** Correlates the audit record with the HTTP request that caused it. */
  requestId: string;
}

export interface AuditFields {
  automationId?: string | null;
  apiId?: string | null;
  snapshotId?: string | null;
  clientId?: string | null;
  credentialId?: string | null;
  routeId?: string | null;
  oldHash?: string | null;
  newHash?: string | null;
  metadata?: Record<string, unknown>;
}

const statements = new WeakMap<DatabaseType, ReturnType<DatabaseType["prepare"]>>();

export function writeAudit(db: DatabaseType, ctx: AuditContext, action: string, fields: AuditFields, at: number): void {
  let insert = statements.get(db);
  if (!insert) {
    insert = db.prepare(`
      INSERT INTO project_api_audit (at, actor_user_id, actor_username, action, automation_id, api_id, snapshot_id,
        client_id, credential_id, route_id, old_hash, new_hash, request_id, metadata)
      VALUES (@at, @actorUserId, @actorUsername, @action, @automationId, @apiId, @snapshotId,
        @clientId, @credentialId, @routeId, @oldHash, @newHash, @requestId, @metadata)`);
    statements.set(db, insert);
  }
  insert.run({
    at,
    actorUserId: ctx.actor.userId,
    actorUsername: ctx.actor.username,
    action,
    automationId: fields.automationId ?? null,
    apiId: fields.apiId ?? null,
    snapshotId: fields.snapshotId ?? null,
    clientId: fields.clientId ?? null,
    credentialId: fields.credentialId ?? null,
    routeId: fields.routeId ?? null,
    oldHash: fields.oldHash ?? null,
    newHash: fields.newHash ?? null,
    requestId: ctx.requestId,
    metadata: JSON.stringify(fields.metadata ?? {}),
  });
}

/**
 * What a grant to a route actually permits: its method, path, handler and response
 * contract. A grant survives a republish only while this is unchanged, so reusing a
 * route id for different behaviour never extends an existing grant to it.
 */
export function routeFingerprint(route: { method: string; path: string; handler: string; response: unknown }): string {
  return createHash("sha256")
    .update(JSON.stringify([route.method, route.path, route.handler, route.response]))
    .digest("hex");
}

export type { GrantRevokeReason } from "../access/reductions.js";
import type { GrantRevokeReason } from "../access/reductions.js";

export interface ActiveGrant {
  id: string;
  client_id: string;
  route_id: string;
  route_fingerprint: string;
}

/**
 * An API's active grants, for planning a reduction (H3a). `keep` spares a grant whose
 * route is still published with the same fingerprint. Revoking them is
 * applyReduction's job, with these exact ids in the journaled intent.
 */
export function activeGrantsOf(db: DatabaseType, apiId: string, keep?: (routeId: string, fingerprint: string) => boolean): ActiveGrant[] {
  const active = db.prepare("SELECT id, client_id, route_id, route_fingerprint FROM api_grants WHERE api_id = ? AND revoked_at IS NULL ORDER BY granted_at, id")
    .all(apiId) as ActiveGrant[];
  return keep ? active.filter((grant) => !keep(grant.route_id, grant.route_fingerprint)) : active;
}

/** One audit record per revoked grant, in the transaction that revokes them. */
export function auditGrantRevocations(db: DatabaseType, ctx: AuditContext, apiId: string, grants: ActiveGrant[], reason: GrantRevokeReason, at: number): void {
  for (const grant of grants) {
    writeAudit(db, ctx, "grant.revoked", { apiId, clientId: grant.client_id, routeId: grant.route_id, metadata: { reason, grantId: grant.id } }, at);
  }
}
