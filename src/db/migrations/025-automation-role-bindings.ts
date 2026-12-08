// src/db/migrations/025-automation-role-bindings.ts — Portable Automation Projects,
// checkpoint 3.
//
//   automation_role_bindings   which local device fills each role an automation's package
//                              declares. Server-owned: written only by installing from
//                              the Library and by the bindings route, never by automation
//                              state, source or package metadata. One device per role;
//                              removed with the automation. A binding grants no access.
//   automation_package_metadata.installed_from_digest
//                              the document digest of the Library package an automation
//                              was installed from; NULL for automations authored here.
//
// Adds a table and a nullable column. Existing rows are unchanged.
import type { Database as DatabaseType } from "better-sqlite3";
import type { Migration } from "./index.js";

export const automationRoleBindings: Migration = {
  id: 25,
  name: "automation-role-bindings",
  up(db: DatabaseType): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS automation_role_bindings (
        automation_id TEXT NOT NULL REFERENCES automation_rules(id) ON DELETE CASCADE,
        role TEXT NOT NULL CHECK (length(role) BETWEEN 1 AND 32),
        device_id TEXT NOT NULL CHECK (length(device_id) BETWEEN 1 AND 255),
        bound_by TEXT NOT NULL,
        bound_at INTEGER NOT NULL,
        PRIMARY KEY (automation_id, role)
      );
      CREATE INDEX IF NOT EXISTS idx_automation_role_bindings_device ON automation_role_bindings(device_id);
    `);
    const columns = (db.prepare("PRAGMA table_info(automation_package_metadata)").all() as Array<{ name: string }>).map((c) => c.name);
    if (!columns.includes("installed_from_digest")) {
      db.exec("ALTER TABLE automation_package_metadata ADD COLUMN installed_from_digest TEXT CHECK (installed_from_digest IS NULL OR length(installed_from_digest) = 64)");
    }
  },
};
