// src/db/migrations/024-project-packages.ts — Portable Automation Projects, checkpoint 2.
//
//   automation_package_metadata  the package identity and declared requirements an author
//                                sets on an automation before exporting it. One row per
//                                automation, removed with it. Not unique by package id:
//                                several automations may carry the same package.
//   library_projects             imported package documents, stored exactly as received
//                                and verified. Inert: no automation, trigger, API, grant or
//                                key is created from a row, and no runtime path reads it.
//                                (package_id, version) is unique, so concurrent imports of
//                                one version resolve to one row.
//
// Adds tables only. Existing automations get no metadata and behave exactly as before.
// Role bindings are not part of this migration (checkpoint 3).
import type { Database as DatabaseType } from "better-sqlite3";
import type { Migration } from "./index.js";

export const projectPackages: Migration = {
  id: 24,
  name: "project-packages",
  up(db: DatabaseType): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS automation_package_metadata (
        automation_id TEXT PRIMARY KEY REFERENCES automation_rules(id) ON DELETE CASCADE,
        package_id TEXT NOT NULL CHECK (length(package_id) BETWEEN 3 AND 64),
        name TEXT NOT NULL CHECK (length(name) BETWEEN 1 AND 100),
        version TEXT NOT NULL,
        description TEXT,
        license TEXT,
        requirements TEXT NOT NULL,
        updated_by TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_automation_package_metadata_package ON automation_package_metadata(package_id);

      CREATE TABLE IF NOT EXISTS library_projects (
        id TEXT PRIMARY KEY,
        package_id TEXT NOT NULL CHECK (length(package_id) BETWEEN 3 AND 64),
        version TEXT NOT NULL,
        name TEXT NOT NULL,
        digest TEXT NOT NULL CHECK (length(digest) = 64),
        document TEXT NOT NULL,
        document_bytes INTEGER NOT NULL CHECK (document_bytes BETWEEN 1 AND 2097152),
        imported_by TEXT NOT NULL,
        imported_by_username TEXT NOT NULL,
        imported_at INTEGER NOT NULL,
        UNIQUE (package_id, version)
      );
      CREATE INDEX IF NOT EXISTS idx_library_projects_imported_at ON library_projects(imported_at);
    `);
  },
};
