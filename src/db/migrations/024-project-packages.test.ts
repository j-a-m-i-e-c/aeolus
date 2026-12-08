// src/db/migrations/024-project-packages.test.ts — migration 024 on a fresh database and
// on one upgraded from 023 with representative content, which it must leave untouched.
import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { runMigrations } from "../migration-runner.js";
import { migrations } from "./index.js";

const fresh = () => {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  return db;
};
const tables = (db: DatabaseType) => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' ORDER BY name").all() as Array<{ name: string }>).map((r) => r.name);
/** Every row of every table, so an upgrade can be shown to change nothing that existed. */
function snapshot(db: DatabaseType, names: string[]): Record<string, unknown[]> {
  return Object.fromEntries(names.map((name) => [name, db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()]));
}

const LIBRARY_ROW = { package_id: "com.example.tank", version: "1.0.0", name: "Tank", digest: "a".repeat(64), document: "{}", document_bytes: 2, imported_by: "u1", imported_by_username: "admin", imported_at: 1 };
const insertLibrary = (db: DatabaseType, row: Record<string, unknown>) =>
  db.prepare(`INSERT INTO library_projects (id, package_id, version, name, digest, document, document_bytes, imported_by, imported_by_username, imported_at)
    VALUES (@id, @package_id, @version, @name, @digest, @document, @document_bytes, @imported_by, @imported_by_username, @imported_at)`).run(row);

describe("migration 024 (project packages)", () => {
  it("is registered once, as the latest migration", () => {
    expect(migrations.filter((m) => m.id === 24).map((m) => m.name)).toEqual(["project-packages"]);
    expect(Math.max(...migrations.map((m) => m.id))).toBe(24);
  });

  it("creates both tables on a fresh database, with their constraints", () => {
    const db = fresh();
    runMigrations(db, migrations);
    expect(tables(db)).toEqual(expect.arrayContaining(["automation_package_metadata", "library_projects"]));
    expect(tables(db)).not.toContain("automation_role_bindings");
    insertLibrary(db, { id: "l1", ...LIBRARY_ROW });
    expect(() => insertLibrary(db, { id: "l2", ...LIBRARY_ROW })).toThrow(/UNIQUE/);
    expect(() => insertLibrary(db, { id: "l3", ...LIBRARY_ROW, version: "1.0.1", digest: "short" })).toThrow(/CHECK/);
    expect(() => insertLibrary(db, { id: "l4", ...LIBRARY_ROW, version: "1.0.2", document_bytes: 3 * 1024 * 1024 })).toThrow(/CHECK/);
    db.close();
  });

  it("ties package metadata to its automation: refused without one, removed with it", () => {
    const db = fresh();
    runMigrations(db, migrations);
    const insertMeta = (automationId: string) => db.prepare(`INSERT INTO automation_package_metadata
      (automation_id, package_id, name, version, requirements, updated_by, updated_at) VALUES (?, 'com.example.tank', 'Tank', '1.0.0', '{}', 'u1', 1)`).run(automationId);
    expect(() => insertMeta("missing")).toThrow(/FOREIGN KEY/);
    db.prepare("INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, created_at) VALUES ('a1', 'A', '', 'script', 1, 1)").run();
    insertMeta("a1");
    db.prepare("DELETE FROM automation_rules WHERE id = 'a1'").run();
    expect(db.prepare("SELECT COUNT(*) AS n FROM automation_package_metadata").get()).toEqual({ n: 0 });
    db.close();
  });

  it("upgrades a database at 023 without changing any existing row", () => {
    const db = fresh();
    runMigrations(db, migrations.filter((m) => m.id <= 23));
    // Representative content: a user, a project automation, a legacy script row, a
    // published API with a client, key and grant, a device and a connector.
    db.exec(`
      INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u1', 'admin', 'x', 'admin', 1);
      INSERT INTO automation_rules (id, name, trigger_topic, rule_type, script_source, enabled, authored_unrestricted, revision, created_at)
        VALUES ('a1', 'Tank', 'sensor/tank', 'script', 'export default function run() {}', 1, 1, 3, 1),
               ('a2', 'Legacy', '', 'script', 'automation({ actions: [] })', 0, 1, 1, 1);
      INSERT INTO automation_projects (automation_id, logic_entry, ui_entry, created_at, updated_at) VALUES ('a1', 'logic/index.ts', NULL, 1, 1);
      INSERT INTO automation_project_files (automation_id, path, content, created_at, updated_at) VALUES ('a1', 'logic/index.ts', 'export default function run() {}', 1, 1);
      INSERT INTO devices (id, name, type, capabilities, state, integration, last_seen) VALUES ('pump-1', 'Pump', 'pump', '["on/off"]', '{}', 'mqtt', 1);
      INSERT INTO connectors (id, connector_type, enabled, config, created_at, updated_at) VALUES ('c1', 'aeolus-remote', 1, '{}', 1, 1);
      INSERT INTO project_apis (id, automation_id, slug, published_snapshot_id, created_at, updated_at) VALUES ('api1', 'a1', 'tank-levels', NULL, 1, 1);
      INSERT INTO api_clients (id, name, status, created_by, created_at, updated_at) VALUES ('cl1', 'Site B', 'active', 'u1', 1, 1);
    `);
    const before = tables(db);
    const content = snapshot(db, before.filter((name) => name !== "schema_migrations"));
    runMigrations(db, migrations);
    expect(snapshot(db, before.filter((name) => name !== "schema_migrations"))).toEqual(content);
    expect(tables(db).filter((name) => !before.includes(name)).sort()).toEqual(["automation_package_metadata", "library_projects"]);
    expect(db.prepare("SELECT COUNT(*) AS n FROM automation_package_metadata").get()).toEqual({ n: 0 });
    expect((db.prepare("SELECT MAX(id) AS v FROM schema_migrations").get() as { v: number }).v).toBe(24);
    // Running again is a no-op.
    runMigrations(db, migrations);
    expect((db.prepare("SELECT COUNT(*) AS n FROM schema_migrations WHERE id = 24").get() as { n: number }).n).toBe(1);
    db.close();
  });
});
