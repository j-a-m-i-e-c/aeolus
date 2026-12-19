// src/db/migrations/028-deployment-notes.ts — F2-D3 (ADR-0028).
//
//   project_deployments.note   the operator's reason for a restore, written once with
//                              the deployment and immutable like the rest of it. At most
//                              500 characters. NULL for every other deployment, and for
//                              every row made before this migration.
//
// The immutability trigger is recreated to cover the new column: only `pinned` may
// change. Existing rows are otherwise unchanged, and running it again changes nothing.
import type { Database as DatabaseType } from "better-sqlite3";
import type { Migration } from "./index.js";

export const MAX_DEPLOYMENT_NOTE_LENGTH = 500;

/** Every column but `pinned`. */
const IMMUTABLE_COLUMNS = [
  "id", "automation_id", "generation", "origin", "authoring_revision", "fingerprint", "content", "content_bytes",
  "restored_from_generation", "provenance_digest", "created_by", "created_at", "note",
];

export const deploymentNotes: Migration = {
  id: 28,
  name: "deployment-notes",
  up(db: DatabaseType): void {
    const columns = (db.prepare("PRAGMA table_info(project_deployments)").all() as Array<{ name: string }>).map((c) => c.name);
    if (!columns.includes("note")) {
      db.exec(`ALTER TABLE project_deployments ADD COLUMN note TEXT CHECK (note IS NULL OR length(note) <= ${MAX_DEPLOYMENT_NOTE_LENGTH})`);
    }
    db.exec(`
      DROP TRIGGER IF EXISTS project_deployments_immutable;
      CREATE TRIGGER project_deployments_immutable
        BEFORE UPDATE ON project_deployments
        WHEN ${IMMUTABLE_COLUMNS.map((c) => `NEW.${c} IS NOT OLD.${c}`).join(" OR ")}
        BEGIN SELECT RAISE(ABORT, 'project deployments are immutable; only pinned may change'); END;
    `);
  },
};
