// src/db/migrations/027-active-deployments.test.ts — migration 027 on a fresh database, on
// one upgraded from 026 with history and evidence (which it must leave untouched apart
// from the new columns), run again, and the two triggers that keep the pointer coherent.
import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { runMigrations } from "../migration-runner.js";
import { migrations } from "./index.js";
import { activeDeployments } from "./027-active-deployments.js";
import { createDeploymentStore } from "../../project-deployments/deployment-store.js";

const upTo = (id: number) => migrations.filter((m) => m.id <= id);
const open = () => {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  return db;
};
const columns = (db: DatabaseType, table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string; notnull: number }>);
const rows = (db: DatabaseType, table: string) => db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all() as Array<Record<string, unknown>>;
const tables = (db: DatabaseType) => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map((t) => t.name);
const pointers = (db: DatabaseType) => Object.fromEntries((db.prepare(`SELECT r.id AS id, d.generation AS generation FROM automation_rules r
  LEFT JOIN project_deployments d ON d.id = r.active_deployment_id ORDER BY r.id`).all() as Array<{ id: string; generation: number | null }>).map((r) => [r.id, r.generation]));

/** A database at 026: two script automations (one with a later save), a form rule, and evidence. */
function at026(): DatabaseType {
  const db = open();
  runMigrations(db, upTo(25), { skipCheckpoint: true });
  db.exec(`
    INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, revision, created_at, trigger_type, script_source, compiled_js)
      VALUES ('tank', 'Tank', 'sensor/tank', 'script', 1, 3, 1, 'mqtt', 'v1', '/* v1 */');
    INSERT INTO automation_projects (automation_id, logic_entry, ui_entry, created_at, updated_at) VALUES ('tank', 'logic/index.ts', NULL, 1, 1);
    INSERT INTO automation_project_files (automation_id, path, content, created_at, updated_at) VALUES ('tank', 'logic/index.ts', 'v1', 1, 1);
    INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, revision, created_at, trigger_type, script_source)
      VALUES ('pump', 'Pump', 'sensor/pump', 'script', 0, 1, 2, 'mqtt', 'p1');
    INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, revision, created_at, action_type, action_target, action_params)
      VALUES ('lamp', 'Lamp', 'sensor/x', 'form', 1, 1, 3, 'toggle', 'light/x', '{}');
    INSERT INTO execution_history (id, rule_id, rule_name, rule_type, trigger_topic, success, duration_ms, actions, timestamp)
      VALUES ('e1', 'tank', 'Tank', 'script', 'sensor/tank', 1, 4, '[]', 10);
    INSERT INTO command_records (command_id, source_kind, rule_id, target_device_id, action_type, effective_tier, lifecycle_state, requested_at)
      VALUES ('c1', 'automation', 'tank', 'pump-a', 'device_action', 'dispatch', 'DISPATCHED', 10);
  `);
  runMigrations(db, upTo(26), { skipCheckpoint: true });
  // A later save of 'tank' on the 026 schema, recorded by the D1 store.
  const store = createDeploymentStore(db);
  db.transaction(() => {
    db.prepare("UPDATE automation_project_files SET content = 'v2' WHERE automation_id = 'tank'").run();
    db.prepare("UPDATE automation_rules SET revision = 4, script_source = 'v2', compiled_js = '/* v2 */' WHERE id = 'tank'").run();
    store.capture("tank", { origin: "source", actor: "u-admin" });
  })();
  return db;
}

describe("migration 027 (active deployments)", () => {
  it("is registered once, after 026", () => {
    expect(migrations.filter((m) => m.id === 27).map((m) => m.name)).toEqual(["active-deployments"]);
    expect(migrations.findIndex((m) => m.id === 27)).toBeGreaterThan(migrations.findIndex((m) => m.id === 26));
  });

  it("adds the pointer and the nullable generation columns on a fresh database", () => {
    const db = open();
    runMigrations(db, upTo(27), { skipCheckpoint: true });
    for (const [table, column] of [["automation_rules", "active_deployment_id"], ["execution_history", "deployment_generation"], ["command_records", "deployment_generation"]] as const) {
      const found = columns(db, table).find((c) => c.name === column);
      expect(found, `${table}.${column}`).toBeDefined();
      expect(found!.notnull).toBe(0);
    }
    db.close();
  });

  it("upgrades from 026: each script automation points at its newest deployment, form rules at none, and nothing else changes", () => {
    const db = at026();
    const before = Object.fromEntries(tables(db).map((t) => [t, rows(db, t)]));

    runMigrations(db, upTo(27), { skipCheckpoint: true });

    expect(pointers(db)).toEqual({ lamp: null, pump: 1, tank: 2 });
    expect(tables(db)).toEqual(Object.keys(before).sort());
    const added: Record<string, string> = { automation_rules: "active_deployment_id", execution_history: "deployment_generation", command_records: "deployment_generation" };
    for (const table of Object.keys(before)) {
      if (table === "schema_migrations") continue;
      const column = added[table];
      const after = rows(db, table).map((row) => {
        if (!column) return row;
        const { [column]: _dropped, ...rest } = row;
        return rest;
      });
      expect(after, table).toEqual(before[table]);
    }
    // Records made before the migration have no generation.
    expect(rows(db, "execution_history")[0]!.deployment_generation).toBeNull();
    expect(rows(db, "command_records")[0]!.deployment_generation).toBeNull();
    // The store now reports the pointed-at deployment as current.
    expect(createDeploymentStore(db).list("tank").map((d) => [d.generation, d.current])).toEqual([[2, true], [1, false]]);
    db.close();
  });

  it("changes nothing when run again, and never moves a pointer that is already set", () => {
    const db = at026();
    runMigrations(db, upTo(27), { skipCheckpoint: true });
    const gen1 = (db.prepare("SELECT id FROM project_deployments WHERE automation_id = 'tank' AND generation = 1").get() as { id: string }).id;
    db.prepare("UPDATE automation_rules SET active_deployment_id = ? WHERE id = 'tank'").run(gen1);
    const first = rows(db, "automation_rules");
    runMigrations(db, upTo(27), { skipCheckpoint: true });
    db.transaction(() => activeDeployments.up(db))();
    expect(rows(db, "automation_rules")).toEqual(first);
    expect(pointers(db)).toMatchObject({ tank: 1 });
    db.close();
  });

  it("refuses to delete an active deployment, allows any other, and clears the pointer when the automation goes", () => {
    const db = at026();
    runMigrations(db, upTo(27), { skipCheckpoint: true });
    const ids = (db.prepare("SELECT generation, id FROM project_deployments WHERE automation_id = 'tank'").all() as Array<{ generation: number; id: string }>);
    const idOf = (generation: number) => ids.find((d) => d.generation === generation)!.id;

    expect(() => db.prepare("DELETE FROM project_deployments WHERE id = ?").run(idOf(2))).toThrow(/active deployment of an automation cannot be deleted/);
    db.prepare("DELETE FROM project_deployments WHERE id = ?").run(idOf(1));
    expect(db.prepare("SELECT generation FROM project_deployments WHERE automation_id = 'tank'").pluck().all()).toEqual([2]);

    // Deleting the automation clears its pointer first; the cascade then removes its history.
    db.prepare("DELETE FROM automation_rules WHERE id = 'tank'").run();
    expect(db.prepare("SELECT COUNT(*) AS n FROM project_deployments WHERE automation_id = 'tank'").get()).toEqual({ n: 0 });
    expect(pointers(db)).toEqual({ lamp: null, pump: 1 });
    db.close();
  });
});
