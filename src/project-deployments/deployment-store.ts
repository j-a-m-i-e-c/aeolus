// src/project-deployments/deployment-store.ts — immutable deployment history and its
// bounded retention (F2-D1, ADR-0028, migration 026).
//
// Capture runs inside the transaction of the save it records, after the save has written
// the automation: it reads what is now stored, so a deployment is exactly what the save
// left behind. A deployment is created only when the content differs from the newest
// one, so renames and unchanged saves add nothing. Retention runs in the same
// transaction and either makes room deterministically or refuses, which rolls the whole
// save back.
//
// Protected deployments are never pruned: each automation's active deployment (its
// `active_deployment_id`, migration 027), its newest deployment, and every pinned one.
// Because Save is immediately active, the active and newest deployments are the same;
// both are protected so neither can be pruned if they ever differ. They count toward
// every limit.
//
// Nothing here registers, runs, publishes or deletes anything outside this table.
import { randomUUID } from "node:crypto";
import type { Database as DatabaseType } from "better-sqlite3";
import { ConflictError } from "../api/middleware/error-handler.js";
import { decodeDeployment, encodeDeployment, readDeploymentContent, type DeploymentContent, type EncodedDeployment } from "./deployment-content.js";

const MiB = 1024 * 1024;

export interface DeploymentLimits {
  /** Deployments kept per automation, protected ones included. */
  perAutomationCount: number;
  /** Content bytes kept per automation, protected ones included. */
  perAutomationBytes: number;
  /** Content bytes kept across the installation, protected ones included. */
  installationBytes: number;
  /** Room a pin must leave for the next save, under both byte limits. */
  pinReserveBytes: number;
}

export const DEPLOYMENT_LIMITS: DeploymentLimits = {
  perAutomationCount: 25,
  perAutomationBytes: 8 * MiB,
  installationBytes: 128 * MiB,
  pinReserveBytes: 1 * MiB,
};

export const DEPLOYMENT_ORIGINS = ["baseline", "created", "installed", "source", "metadata", "restored"] as const;
export type DeploymentOrigin = (typeof DEPLOYMENT_ORIGINS)[number];

export interface DeploymentSummary {
  id: string;
  automationId: string;
  generation: number;
  origin: DeploymentOrigin;
  /** The authoring revision this deployment's save produced. */
  authoringRevision: number;
  fingerprint: string;
  bytes: number;
  pinned: boolean;
  /** The active deployment: what the automation runs now. */
  current: boolean;
  restoredFromGeneration: number | null;
  /** The operator's reason, recorded with a restore (F2-D3). Null otherwise. */
  note: string | null;
  /** For an installed package, on every deployment: the Library document digest it was installed from. Original provenance only, not a check of this deployment's source. */
  provenanceDigest: string | null;
  createdBy: string;
  createdAt: number;
}

export interface Deployment extends DeploymentSummary {
  content: DeploymentContent;
}

export interface DeploymentUsage {
  count: number;
  bytes: number;
  pinnedCount: number;
  pinnedBytes: number;
  installationBytes: number;
  limits: DeploymentLimits;
}

export type QuotaLimit = "automation-count" | "automation-bytes" | "installation-bytes";

/**
 * History is full of protected deployments: the save that needed room is refused, with
 * `409` and `details.reason: "history-full"`. Thrown inside the save's transaction, so
 * nothing of the save, and nothing pruned, is kept.
 */
export class DeploymentQuotaError extends ConflictError {
  readonly reason = "history-full" as const;
  constructor(public readonly limit: QuotaLimit, public readonly usage: { count: number; bytes: number; protectedCount: number; protectedBytes: number; installationBytes: number }) {
    super(limit === "installation-bytes"
      ? "This installation's deployment history is full of active and pinned versions, so the change was not saved. Unpin older versions in any automation to make room."
      : "This automation's deployment history is full of pinned versions, so the change was not saved. Unpin an older version to make room.");
    this.name = "DeploymentQuotaError";
    this.details = { reason: this.reason, limit, ...usage };
  }
}

/** A pin that would leave no room for the next save: `409`, `details.reason: "pin-limit"`. */
export class DeploymentPinError extends ConflictError {
  readonly reason = "pin-limit" as const;
  constructor(message: string) {
    super(message);
    this.name = "DeploymentPinError";
    this.details = { reason: this.reason };
  }
}

export interface CaptureOptions {
  origin: DeploymentOrigin;
  actor: string;
  /**
   * Make the captured deployment the automation's active one (F2-D2). Done before
   * retention, so the version it replaces is no longer protected as active and can be
   * pruned. Only the activation service passes it.
   */
  activate?: boolean;
  provenanceDigest?: string | null;
  restoredFromGeneration?: number | null;
  /** The operator's reason for a restore, at most 500 characters (migration 028). */
  note?: string | null;
}

export interface CaptureResult {
  /** The deployment now matching what is stored: the new one, or the newest if unchanged. */
  deploymentId: string;
  generation: number;
  /** False when the content equals the newest deployment, which then stays current. */
  created: boolean;
  fingerprint: string;
}

interface Row {
  id: string; automation_id: string; generation: number; origin: DeploymentOrigin; authoring_revision: number;
  fingerprint: string; content_bytes: number; pinned: number; restored_from_generation: number | null;
  provenance_digest: string | null; created_by: string; created_at: number; content?: string; note?: string | null;
}

const BASE_COLUMNS = "id, automation_id, generation, origin, authoring_revision, fingerprint, content_bytes, pinned, restored_from_generation, provenance_digest, created_by, created_at";

export function createDeploymentStore(db: DatabaseType, options: { limits?: Partial<DeploymentLimits>; now?: () => number } = {}) {
  const limits: DeploymentLimits = { ...DEPLOYMENT_LIMITS, ...options.limits };
  const now = options.now ?? Date.now;
  /** Whether migration 028's note column exists, so the store also works on an older schema. */
  const hasNote = (db.prepare("PRAGMA table_info(project_deployments)").all() as Array<{ name: string }>).some((c) => c.name === "note");
  const SUMMARY_COLUMNS = hasNote ? `${BASE_COLUMNS}, note` : BASE_COLUMNS;

  const newest = (automationId: string) =>
    db.prepare(`SELECT ${SUMMARY_COLUMNS} FROM project_deployments WHERE automation_id = ? ORDER BY generation DESC LIMIT 1`).get(automationId) as Row | undefined;
  /** Whether migration 027's pointer exists, so the store also works on a 026 schema. */
  let pointer: boolean | undefined;
  const hasPointer = () => (pointer ??= (db.prepare("PRAGMA table_info(automation_rules)").all() as Array<{ name: string }>).some((c) => c.name === "active_deployment_id"));
  const activeIdOf = (automationId: string): string | null => {
    if (!hasPointer()) return null;
    const row = db.prepare("SELECT active_deployment_id AS id FROM automation_rules WHERE id = ?").get(automationId) as { id: string | null } | undefined;
    return row?.id ?? null;
  };
  /** The generation the automation runs: its active deployment's, else its newest. */
  const currentGeneration = (automationId: string): number | undefined => {
    const activeId = activeIdOf(automationId);
    if (activeId) {
      const row = db.prepare("SELECT generation FROM project_deployments WHERE id = ?").get(activeId) as { generation: number } | undefined;
      if (row) return row.generation;
    }
    return newest(automationId)?.generation;
  };
  /** SQL: the deployment is protected (pinned, newest, or an automation's active one). */
  const protectedSql = () => `(d.pinned = 1 OR d.generation = (SELECT MAX(n.generation) FROM project_deployments n WHERE n.automation_id = d.automation_id)${hasPointer() ? " OR d.id IN (SELECT active_deployment_id FROM automation_rules WHERE active_deployment_id IS NOT NULL)" : ""})`;

  /** The Library digest an F1-installed automation came from, or null. */
  function installedFromDigest(automationId: string): string | null {
    const hasColumn = (db.prepare("PRAGMA table_info(automation_package_metadata)").all() as Array<{ name: string }>).some((c) => c.name === "installed_from_digest");
    if (!hasColumn) return null;
    const row = db.prepare("SELECT installed_from_digest FROM automation_package_metadata WHERE automation_id = ?").get(automationId) as { installed_from_digest: string | null } | undefined;
    return row?.installed_from_digest ?? null;
  }

  /** `current` is the generation the automation runs (see currentGeneration). */
  function toSummary(row: Row, newestGeneration: number | undefined): DeploymentSummary {
    return {
      id: row.id, automationId: row.automation_id, generation: row.generation, origin: row.origin,
      authoringRevision: row.authoring_revision, fingerprint: row.fingerprint, bytes: row.content_bytes,
      pinned: row.pinned === 1, current: row.generation === newestGeneration,
      restoredFromGeneration: row.restored_from_generation, provenanceDigest: row.provenance_digest,
      note: row.note ?? null,
      createdBy: row.created_by, createdAt: row.created_at,
    };
  }

  function usage(automationId: string): DeploymentUsage {
    const own = db.prepare(`SELECT COUNT(*) AS count, COALESCE(SUM(content_bytes), 0) AS bytes,
        COALESCE(SUM(pinned), 0) AS pinnedCount, COALESCE(SUM(CASE WHEN pinned = 1 THEN content_bytes ELSE 0 END), 0) AS pinnedBytes
      FROM project_deployments WHERE automation_id = ?`).get(automationId) as { count: number; bytes: number; pinnedCount: number; pinnedBytes: number };
    const installation = (db.prepare("SELECT COALESCE(SUM(content_bytes), 0) AS bytes FROM project_deployments").get() as { bytes: number }).bytes;
    return { ...own, installationBytes: installation, limits };
  }

  /** Bytes of every protected deployment in the installation: each automation's newest, and every pinned one. */
  function protectedInstallationBytes(): number {
    return (db.prepare(`SELECT COALESCE(SUM(d.content_bytes), 0) AS bytes FROM project_deployments d WHERE ${protectedSql()}`).get() as { bytes: number }).bytes;
  }

  /**
   * Make room after inserting into `automationId`'s history, or throw. Deterministic:
   * an automation's oldest unprotected generation goes first; across the installation,
   * the oldest unprotected deployment by creation time, automation id, then generation.
   */
  function enforceRetention(automationId: string): void {
    const own = () => db.prepare(`SELECT id, generation, content_bytes, pinned FROM project_deployments WHERE automation_id = ? ORDER BY generation`)
      .all(automationId) as Array<{ id: string; generation: number; content_bytes: number; pinned: number }>;
    const remove = db.prepare("DELETE FROM project_deployments WHERE id = ?");
    let rows = own();
    const newestGeneration = rows.at(-1)?.generation;
    const activeId = activeIdOf(automationId);
    const over = () => rows.length > limits.perAutomationCount || rows.reduce((sum, r) => sum + r.content_bytes, 0) > limits.perAutomationBytes;
    while (over()) {
      const victim = rows.find((r) => r.pinned !== 1 && r.generation !== newestGeneration && r.id !== activeId);
      if (!victim) {
        const bytes = rows.reduce((sum, r) => sum + r.content_bytes, 0);
        throw new DeploymentQuotaError(rows.length > limits.perAutomationCount ? "automation-count" : "automation-bytes", {
          count: rows.length, bytes, protectedCount: rows.length, protectedBytes: bytes, installationBytes: usage(automationId).installationBytes,
        });
      }
      remove.run(victim.id);
      rows = own();
    }
    const total = () => (db.prepare("SELECT COALESCE(SUM(content_bytes), 0) AS bytes FROM project_deployments").get() as { bytes: number }).bytes;
    const nextVictim = db.prepare(`SELECT d.id FROM project_deployments d WHERE NOT ${protectedSql()}
      ORDER BY d.created_at, d.automation_id, d.generation LIMIT 1`);
    while (total() > limits.installationBytes) {
      const victim = nextVictim.get() as { id: string } | undefined;
      if (!victim) {
        const u = usage(automationId);
        throw new DeploymentQuotaError("installation-bytes", {
          count: u.count, bytes: u.bytes, protectedCount: u.pinnedCount, protectedBytes: protectedInstallationBytes(), installationBytes: u.installationBytes,
        });
      }
      remove.run(victim.id);
    }
  }

  return {
    limits,

    /** The content stored now for a script automation, encoded, or null for any other automation. */
    currentContent(automationId: string): EncodedDeployment | null {
      const content = readDeploymentContent(db, automationId);
      return content ? encodeDeployment(content) : null;
    },

    /**
     * Record what `automationId` now stores as a new deployment, unless it equals the
     * newest one. Must run inside the transaction of the save it records; a
     * DeploymentQuotaError then rolls that save back. Returns null for an automation
     * that has no deployments (a form rule).
     */
    capture(automationId: string, capture: CaptureOptions): CaptureResult | null {
      if (!db.inTransaction) throw new Error("Deployment capture must run inside the save's transaction");
      const content = readDeploymentContent(db, automationId);
      if (!content) return null;
      const encoded = encodeDeployment(content);
      const latest = newest(automationId);
      if (latest && latest.fingerprint === encoded.fingerprint) {
        if (capture.activate && hasPointer()) db.prepare("UPDATE automation_rules SET active_deployment_id = ? WHERE id = ?").run(latest.id, automationId);
        return { deploymentId: latest.id, generation: latest.generation, created: false, fingerprint: encoded.fingerprint };
      }
      const generation = (latest?.generation ?? 0) + 1;
      const revision = (db.prepare("SELECT revision FROM automation_rules WHERE id = ?").get(automationId) as { revision: number }).revision;
      // An F1 installation keeps its original provenance on every later deployment. It
      // records where the automation came from, not that later source matches it.
      const provenanceDigest = capture.provenanceDigest !== undefined ? capture.provenanceDigest : installedFromDigest(automationId);
      const deploymentId = randomUUID();
      if (capture.note != null && !hasNote) throw new Error("Deployment notes need migration 028");
      db.prepare(`INSERT INTO project_deployments
          (id, automation_id, generation, origin, authoring_revision, fingerprint, content, content_bytes, pinned,
           restored_from_generation, provenance_digest, created_by, created_at${hasNote ? ", note" : ""})
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?${hasNote ? ", ?" : ""})`)
        .run(deploymentId, automationId, generation, capture.origin, revision, encoded.fingerprint, encoded.json, encoded.bytes,
          capture.restoredFromGeneration ?? null, provenanceDigest, capture.actor, now(), ...(hasNote ? [capture.note ?? null] : []));
      if (capture.activate && hasPointer()) db.prepare("UPDATE automation_rules SET active_deployment_id = ? WHERE id = ?").run(deploymentId, automationId);
      enforceRetention(automationId);
      return { deploymentId, generation, created: true, fingerprint: encoded.fingerprint };
    },

    /** Newest first, at most `limit`, optionally only generations below `before`. */
    list(automationId: string, page: { before?: number; limit?: number } = {}): DeploymentSummary[] {
      const limit = Math.min(Math.max(page.limit ?? 50, 1), 100);
      const newestGeneration = currentGeneration(automationId);
      const rows = (page.before !== undefined
        ? db.prepare(`SELECT ${SUMMARY_COLUMNS} FROM project_deployments WHERE automation_id = ? AND generation < ? ORDER BY generation DESC LIMIT ?`).all(automationId, page.before, limit)
        : db.prepare(`SELECT ${SUMMARY_COLUMNS} FROM project_deployments WHERE automation_id = ? ORDER BY generation DESC LIMIT ?`).all(automationId, limit)) as Row[];
      return rows.map((row) => toSummary(row, newestGeneration));
    },

    get(automationId: string, generation: number): Deployment | null {
      const row = db.prepare(`SELECT ${SUMMARY_COLUMNS}, content FROM project_deployments WHERE automation_id = ? AND generation = ?`).get(automationId, generation) as Row | undefined;
      if (!row) return null;
      return { ...toSummary(row, currentGeneration(automationId)), content: decodeDeployment(row.content!) };
    },

    newest(automationId: string): DeploymentSummary | null {
      const row = newest(automationId);
      return row ? toSummary(row, row.generation) : null;
    },

    usage,

    /**
     * Pin or unpin. A pin is refused if it would leave no room for the next save: more
     * than `perAutomationCount - 1` pins, or less than `pinReserveBytes` left under either
     * byte limit. Unpinning always succeeds. Returns null for an unknown generation.
     */
    setPinned(automationId: string, generation: number, pinned: boolean): DeploymentSummary | null {
      return db.transaction(() => {
        const row = db.prepare(`SELECT ${SUMMARY_COLUMNS} FROM project_deployments WHERE automation_id = ? AND generation = ?`).get(automationId, generation) as Row | undefined;
        if (!row) return null;
        if (pinned && row.pinned !== 1) {
          const u = usage(automationId);
          if (u.pinnedCount + 1 > limits.perAutomationCount - 1) {
            throw new DeploymentPinError(`At most ${limits.perAutomationCount - 1} versions of one automation can be pinned, so the next save has room. Unpin another first.`);
          }
          // Protected bytes are the pinned deployments plus the newest one, which is
          // protected whether pinned or not. Pinning the newest adds nothing.
          const latest = newest(automationId)!;
          const isNewest = row.generation === latest.generation;
          const protectedBytes = u.pinnedBytes + (latest.pinned === 1 ? 0 : latest.content_bytes);
          if (protectedBytes + (isNewest ? 0 : row.content_bytes) > limits.perAutomationBytes - limits.pinReserveBytes) {
            throw new DeploymentPinError("Pinning this version would leave too little room in this automation's history for the next save. Unpin another first.");
          }
          if (!isNewest && protectedInstallationBytes() + row.content_bytes > limits.installationBytes - limits.pinReserveBytes) {
            throw new DeploymentPinError("Pinning this version would leave too little room in this installation's deployment history. Unpin versions elsewhere first.");
          }
        }
        db.prepare("UPDATE project_deployments SET pinned = ? WHERE id = ?").run(pinned ? 1 : 0, row.id);
        return toSummary({ ...row, pinned: pinned ? 1 : 0 }, currentGeneration(automationId));
      })();
    },
  };
}

export type DeploymentStore = ReturnType<typeof createDeploymentStore>;
