// src/db/migrations/026-project-deployments.ts — F2-D1 deployment history (ADR-0028).
//
//   project_deployments   immutable copies of each script automation's deployable content
//                         (source tree, entries, trigger and condition, package
//                         declarations) with a per-automation generation, a whole-project
//                         fingerprint, lineage and who made it. Only `pinned` may change.
//                         Removed with the automation. Holds no bindings, state, API
//                         publication or credential data.
//
// Backfill: every script automation gets one `baseline` deployment of what it stores now,
// with no invented ancestry or package identity. Form rules get none. Existing rows are
// unchanged, and running it again adds nothing. The baseline is written whatever the
// retention limits; they apply from the next save.
import type { Database as DatabaseType } from "better-sqlite3";
import type { Migration } from "./index.js";
import { encodeDeployment, readDeploymentContent } from "../../project-deployments/deployment-content.js";

const IMMUTABLE_COLUMNS = [
  "id", "automation_id", "generation", "origin", "authoring_revision", "fingerprint", "content", "content_bytes",
  "restored_from_generation", "provenance_digest", "created_by", "created_at",
];

export const projectDeployments: Migration = {
  id: 26,
  name: "project-deployments",
  up(db: DatabaseType): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS project_deployments (
        id TEXT PRIMARY KEY,
        automation_id TEXT NOT NULL REFERENCES automation_rules(id) ON DELETE CASCADE,
        generation INTEGER NOT NULL CHECK (generation >= 1),
        origin TEXT NOT NULL CHECK (origin IN ('baseline', 'created', 'installed', 'source', 'metadata', 'restored')),
        authoring_revision INTEGER NOT NULL,
        fingerprint TEXT NOT NULL CHECK (length(fingerprint) = 64),
        content TEXT NOT NULL,
        content_bytes INTEGER NOT NULL CHECK (content_bytes > 0),
        pinned INTEGER NOT NULL DEFAULT 0 CHECK (pinned IN (0, 1)),
        restored_from_generation INTEGER,
        provenance_digest TEXT CHECK (provenance_digest IS NULL OR length(provenance_digest) = 64),
        created_by TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        UNIQUE (automation_id, generation)
      );
      CREATE INDEX IF NOT EXISTS idx_project_deployments_age ON project_deployments(created_at, automation_id, generation);
      CREATE TRIGGER IF NOT EXISTS project_deployments_immutable
        BEFORE UPDATE ON project_deployments
        WHEN ${IMMUTABLE_COLUMNS.map((c) => `NEW.${c} IS NOT OLD.${c}`).join(" OR ")}
        BEGIN SELECT RAISE(ABORT, 'project deployments are immutable; only pinned may change'); END;
    `);

    const hasProvenance = (db.prepare("PRAGMA table_info(automation_package_metadata)").all() as Array<{ name: string }>).some((c) => c.name === "installed_from_digest");
    const pending = db.prepare(`SELECT r.id, r.revision FROM automation_rules r
      WHERE r.rule_type = 'script' AND NOT EXISTS (SELECT 1 FROM project_deployments d WHERE d.automation_id = r.id)
      ORDER BY r.created_at, r.id`).all() as Array<{ id: string; revision: number }>;
    const provenance = hasProvenance ? db.prepare("SELECT installed_from_digest FROM automation_package_metadata WHERE automation_id = ?") : null;
    const insert = db.prepare(`INSERT INTO project_deployments
        (id, automation_id, generation, origin, authoring_revision, fingerprint, content, content_bytes, pinned, provenance_digest, created_by, created_at)
        VALUES (lower(hex(randomblob(16))), ?, 1, 'baseline', ?, ?, ?, ?, 0, ?, 'migration', ?)`);
    const now = Date.now();
    for (const rule of pending) {
      const content = readDeploymentContent(db, rule.id);
      if (!content) continue;
      const encoded = encodeDeployment(content);
      const digest = (provenance?.get(rule.id) as { installed_from_digest: string | null } | undefined)?.installed_from_digest ?? null;
      insert.run(rule.id, rule.revision, encoded.fingerprint, encoded.json, encoded.bytes, digest, now);
    }
  },
};
