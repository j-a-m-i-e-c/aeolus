// src/db/migrations/027-active-deployments.ts — F2-D2 (ADR-0028).
//
//   automation_rules.active_deployment_id    the one pointer to the deployment a script
//                                            automation runs. Its compiled columns and
//                                            file tree are that deployment's projection,
//                                            written in the same transaction as the
//                                            pointer. NULL for form rules.
//   execution_history.deployment_generation  which deployment an execution ran, NULL for
//   command_records.deployment_generation    records made before this migration and for
//                                            form rules.
//
// A deployment that is some automation's active one cannot be deleted while it is (a
// trigger enforces it, beside retention, which never prunes it). Deleting the automation
// clears the pointer first, then its history goes with it.
//
// Backfill: each script automation points at its newest deployment, which migration 026
// made equal to what it stores. Existing rows are otherwise unchanged, and running it
// again changes nothing.
import type { Database as DatabaseType } from "better-sqlite3";
import type { Migration } from "./index.js";

const columns = (db: DatabaseType, table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);

export const activeDeployments: Migration = {
  id: 27,
  name: "active-deployments",
  up(db: DatabaseType): void {
    if (!columns(db, "automation_rules").includes("active_deployment_id")) {
      db.exec("ALTER TABLE automation_rules ADD COLUMN active_deployment_id TEXT");
    }
    if (!columns(db, "execution_history").includes("deployment_generation")) {
      db.exec("ALTER TABLE execution_history ADD COLUMN deployment_generation INTEGER");
    }
    if (!columns(db, "command_records").includes("deployment_generation")) {
      db.exec("ALTER TABLE command_records ADD COLUMN deployment_generation INTEGER");
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS idx_automation_rules_active_deployment ON automation_rules(active_deployment_id);
      CREATE TRIGGER IF NOT EXISTS project_deployments_active_kept
        BEFORE DELETE ON project_deployments
        WHEN EXISTS (SELECT 1 FROM automation_rules WHERE active_deployment_id = OLD.id)
        BEGIN SELECT RAISE(ABORT, 'the active deployment of an automation cannot be deleted'); END;
      CREATE TRIGGER IF NOT EXISTS automation_rules_clear_active_before_delete
        BEFORE DELETE ON automation_rules
        WHEN OLD.active_deployment_id IS NOT NULL
        BEGIN UPDATE automation_rules SET active_deployment_id = NULL WHERE id = OLD.id; END;
      UPDATE automation_rules SET active_deployment_id = (
          SELECT d.id FROM project_deployments d WHERE d.automation_id = automation_rules.id ORDER BY d.generation DESC LIMIT 1
        )
        WHERE rule_type = 'script' AND active_deployment_id IS NULL;
    `);
  },
};
