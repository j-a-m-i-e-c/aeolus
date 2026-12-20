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
import { journalContext, openSecret, type RootKey } from "../secrets/envelope.js";
import { keyById } from "../secrets/keyring.js";
import { secretCodec } from "../secrets/secret-store.js";
import type { JournalOp } from "./journal.js";
import {
  applyEventReductions, liveEventApprovals, validEventTargets, withdrawAllApprovals, type EventReductionTargets,
} from "../event-subscriptions/event-authority.js";

export type GrantRevokeReason = "revoked" | "unpublished" | "route-changed" | "api-deleted" | "publication-withdrawn" | "access-recovery" | "slug-retired";

type PublisherWithdrawal = {
  userId: string; reason: "publisher-demoted" | "publisher-deleted";
  apis: Array<{ apiId: string; snapshotId: string }>; grantIds: string[]; at: number; revokedBy: string;
};

export type ReductionTargets = {
  "key.revoke": { credentialId: string; at: number };
  "key.expire": { credentialId: string; expiresAt: number };
  "client.disable": { clientId: string; at: number };
  "grants.revoke": { grantIds: string[]; at: number; revokedBy: string; reason: GrantRevokeReason };
  "api.unpublish": { apiId: string; grantIds: string[]; at: number; revokedBy: string };
  /**
   * `events` (F3-E2): the event approvals the deleted automation ended, in the same intent.
   * Absent from records written before E2, which replay exactly as they did.
   */
  "api.delete": { apiId: string; automationId: string; grantIds: string[]; at: number; revokedBy: string; events?: EventReductionTargets | null };
  "publisher.withdrawn": PublisherWithdrawal;
  "access.recovery": { recoveryId: string; at: number };
  /** An API stops answering to `slug`: renamed to `newSlug`. */
  "api.slug.retire": { apiId: string; slug: string; newSlug: string; at: number; revokedBy: string };
  /** An automation that serves a published API is disabled, so the API stops serving. */
  "automation.disable": { automationId: string; at: number };
  /**
   * H3b: dashboard accounts, sessions and MQTT device credentials. A deleted or demoted
   * admin's Project API approvals travel in `approvals` (the publisher.withdrawn targets),
   * so one intent covers the whole change.
   */
  "user.delete": { userId: string; at: number; revokedBy: string; approvals: PublisherWithdrawal | null };
  "user.demote": { userId: string; at: number; revokedBy: string; approvals: PublisherWithdrawal | null };
  /** `passwordHash` is the new bcrypt hash, sealed under the keyring (journal-secret). */
  "user.password": { userId: string; passwordHash: string; at: number };
  /** The listed refresh sessions, and with `userId` every session that user held at `at`. */
  "sessions.revoke": { sessionIds: string[]; userId: string | null; at: number };
  "mqtt.credential.delete": { credentialId: string; username: string; at: number };
  /** F3-E2: approvals of event subscriptions ended, each named by its approval id. */
  "event.subscriptions.reduce": EventReductionTargets;
};

/** The sealed-hash location of a journaled password change. */
export const passwordJournalContext = (userId: string): string => journalContext("user-password", userId);

/**
 * A password hash no bcrypt comparison accepts. Replay locks an account this way when
 * removing it would leave no administrator (which would reopen first-run setup).
 */
export const LOCKED_PASSWORD_HASH = "!locked-by-access-journal";

export type ReductionPlan = { [K in JournalOp]: { op: K; targets: ReductionTargets[K] } }[JournalOp];

export interface ReductionEffect {
  credentials: number;
  grants: number;
  clients: number;
  apis: number;
  /** Dashboard accounts deleted, demoted, locked or given their new password. */
  users: number;
  sessions: number;
  mqttCredentials: number;
  /** Event subscription approvals ended (F3-E2). */
  eventApprovals: number;
}

export const emptyEffect = (): ReductionEffect => ({ credentials: 0, grants: 0, clients: 0, apis: 0, users: 0, sessions: 0, mqttCredentials: 0, eventApprovals: 0 });

export interface ApplyOptions {
  /** Root keys for sealed targets (replay passes the journal's keyring). Defaults to the installed codec's. */
  keyFor?: (id: string) => RootKey | undefined;
  /**
   * The journal sequence of the durable record being applied: the intent's seq on the live
   * path and in replay, or a recovery journal's start epoch. Event decisions record it, and
   * an operation that ends an event approval refuses to run without it.
   */
  journalSeq?: number;
  /** Startup replay onto a database that missed the record. */
  replay?: boolean;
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
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const validWithdrawal = (t: Record<string, unknown>): boolean => str(t.userId) && (t.reason === "publisher-demoted" || t.reason === "publisher-deleted")
  && ids(t.grantIds) && time(t.at) && str(t.revokedBy)
  && Array.isArray(t.apis) && t.apis.every((a: unknown) => isRecord(a) && str(a.apiId) && str(a.snapshotId));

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
    case "api.delete":
      if (!str(t.apiId) || !str(t.automationId) || !ids(t.grantIds) || !time(t.at) || !str(t.revokedBy)
        || !(t.events === undefined || t.events === null || validEventTargets(t.events))) bad("apiId, automationId, grantIds, at, revokedBy, events");
      break;
    case "event.subscriptions.reduce": if (!validEventTargets(t)) bad("reductions, at, by, cause"); break;
    case "publisher.withdrawn": if (!validWithdrawal(t)) bad("userId, reason, apis, grantIds, at, revokedBy"); break;
    case "user.delete":
    case "user.demote":
      if (!str(t.userId) || !time(t.at) || !str(t.revokedBy) || !(t.approvals === null || (isRecord(t.approvals) && validWithdrawal(t.approvals) && t.approvals.userId === t.userId))) {
        bad("userId, at, revokedBy, approvals");
      }
      break;
    case "user.password":
      if (!str(t.userId) || typeof t.passwordHash !== "string" || !t.passwordHash.startsWith("aeolus-enc:") || t.passwordHash.length > 1000 || !time(t.at)) bad("userId, passwordHash, at");
      break;
    case "sessions.revoke": if (!ids(t.sessionIds) || !(t.userId === null || str(t.userId)) || !time(t.at)) bad("sessionIds, userId, at"); break;
    case "mqtt.credential.delete": if (!str(t.credentialId) || !str(t.username) || !time(t.at)) bad("credentialId, username, at"); break;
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

/** True when `userId` is the only administrator in this database. */
function lastAdmin(db: DatabaseType, userId: string): boolean {
  const admins = db.prepare("SELECT id FROM users WHERE role = 'admin'").pluck().all() as string[];
  return admins.length === 1 && admins[0] === userId;
}

/** Refuse every password and end every session of an account that cannot be removed. */
function lockAccount(db: DatabaseType, userId: string): number {
  db.prepare("DELETE FROM refresh_tokens WHERE user_id = ?").run(userId);
  return db.prepare("UPDATE users SET password_hash = ? WHERE id = ? AND password_hash <> ?").run(LOCKED_PASSWORD_HASH, userId, LOCKED_PASSWORD_HASH).changes;
}

/** Apply one reduction. Idempotent; call inside a transaction. */
export function applyReduction(db: DatabaseType, plan: ReductionPlan, options: ApplyOptions = {}): ReductionEffect {
  const effect = emptyEffect();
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
      if (plan.op === "api.delete" && plan.targets.events) effect.eventApprovals = applyEventReductions(db, plan.targets.events, eventOptions(plan.op, options));
      break;
    }
    case "event.subscriptions.reduce": {
      effect.eventApprovals = applyEventReductions(db, plan.targets, eventOptions(plan.op, options));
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
    case "user.delete":
    case "user.demote": {
      const t = plan.targets;
      if (t.approvals) {
        const withdrawn = applyReduction(db, { op: "publisher.withdrawn", targets: t.approvals }, options);
        effect.grants = withdrawn.grants;
        effect.apis = withdrawn.apis;
      }
      // Never leave the database without an administrator: that reopens first-run
      // setup to anyone. The live path refuses that case; a replay locks the account.
      if (lastAdmin(db, t.userId)) {
        effect.users = lockAccount(db, t.userId);
      } else if (plan.op === "user.delete") {
        effect.sessions = db.prepare("DELETE FROM refresh_tokens WHERE user_id = ?").run(t.userId).changes;
        effect.users = db.prepare("DELETE FROM users WHERE id = ?").run(t.userId).changes;
      } else {
        effect.users = db.prepare("UPDATE users SET role = 'user' WHERE id = ? AND role = 'admin'").run(t.userId).changes;
      }
      break;
    }
    case "user.password": {
      const t = plan.targets;
      const keyFor = options.keyFor ?? ((id: string) => keyById(secretCodec().keyring, id));
      const hash = openSecret(t.passwordHash, keyFor, "journal-secret", passwordJournalContext(t.userId));
      if (!hash.startsWith("$2")) throw new ReductionTargetError(plan.op, "passwordHash is not a bcrypt hash");
      effect.users = db.prepare("UPDATE users SET password_hash = ? WHERE id = ? AND password_hash <> ?").run(hash, t.userId, hash).changes;
      effect.sessions = db.prepare("DELETE FROM refresh_tokens WHERE user_id = ? AND created_at <= ?").run(t.userId, t.at).changes;
      break;
    }
    case "sessions.revoke": {
      const t = plan.targets;
      const remove = db.prepare("DELETE FROM refresh_tokens WHERE id = ?");
      for (const id of t.sessionIds) effect.sessions += remove.run(id).changes;
      if (t.userId) effect.sessions += db.prepare("DELETE FROM refresh_tokens WHERE user_id = ? AND created_at <= ?").run(t.userId, t.at).changes;
      break;
    }
    case "mqtt.credential.delete": {
      const t = plan.targets;
      effect.mqttCredentials = db.prepare("DELETE FROM mqtt_credentials WHERE id = ?").run(t.credentialId).changes;
      break;
    }
    case "access.recovery": {
      const t = plan.targets;
      effect.credentials = db.prepare("UPDATE api_credentials SET revoked_at = ? WHERE revoked_at IS NULL AND created_at <= ?").run(t.at, t.at).changes;
      effect.grants = db.prepare("UPDATE api_grants SET revoked_at = ?, revoked_by = 'access-recovery', revoke_reason = 'access-recovery' WHERE revoked_at IS NULL AND granted_at <= ?")
        .run(t.at, t.at).changes;
      // F3-E2: every event approval given by then, in both recovery modes and in replay.
      effect.eventApprovals = withdrawAllApprovals(db, t.at, { journalSeq: options.journalSeq ?? 0, replay: options.replay ?? false });
      break;
    }
  }
  return effect;
}

function eventOptions(op: string, options: ApplyOptions): { journalSeq: number; replay: boolean } {
  if (options.journalSeq === undefined) throw new ReductionTargetError(op, "the journal sequence that recorded it");
  return { journalSeq: options.journalSeq, replay: options.replay ?? false };
}

/** Machine authority that would work if access were not suspended. */
export function liveMachineAuthority(db: DatabaseType, now: number): { credentials: number; grants: number; eventApprovals: number } {
  const credentials = (db.prepare("SELECT COUNT(*) AS n FROM api_credentials WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ?)").get(now) as { n: number }).n;
  const grants = (db.prepare("SELECT COUNT(*) AS n FROM api_grants WHERE revoked_at IS NULL").get() as { n: number }).n;
  return { credentials, grants, eventApprovals: liveEventApprovals(db) };
}
