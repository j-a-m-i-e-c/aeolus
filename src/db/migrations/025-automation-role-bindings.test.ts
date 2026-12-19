// src/db/migrations/025-automation-role-bindings.test.ts — migration 025 on a fresh
// database and on one upgraded from 024 with package content, which it must keep.
import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { runMigrations } from "../migration-runner.js";
import { migrations } from "./index.js";

const open = () => {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  return db;
};
const columns = (db: DatabaseType, table: string) => (db.prepare(`PRAGMA table_info(${table})`).all() as Array<{ name: string }>).map((c) => c.name);
const rows = (db: DatabaseType, table: string) => db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all() as Array<Record<string, unknown>>;
const bind = (db: DatabaseType, automationId: string, role: string, deviceId = "pump-1") =>
  db.prepare("INSERT INTO automation_role_bindings (automation_id, role, device_id, bound_by, bound_at) VALUES (?, ?, ?, 'u1', 1)").run(automationId, role, deviceId);

describe("migration 025 (automation role bindings)", () => {
  it("is registered once", () => {
    expect(migrations.filter((m) => m.id === 25).map((m) => m.name)).toEqual(["automation-role-bindings"]);
    expect(Math.max(...migrations.map((m) => m.id))).toBeGreaterThanOrEqual(25);
  });

  it("creates the bindings table and the provenance column on a fresh database", () => {
    const db = open();
    runMigrations(db, migrations, { skipCheckpoint: true });
    expect(columns(db, "automation_role_bindings")).toEqual(["automation_id", "role", "device_id", "bound_by", "bound_at"]);
    expect(columns(db, "automation_package_metadata")).toContain("installed_from_digest");
    db.prepare("INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, created_at) VALUES ('a1', 'A', '', 'script', 0, 1)").run();
    bind(db, "a1", "pump");
    expect(() => bind(db, "a1", "pump", "pump-2")).toThrow(/UNIQUE|PRIMARY/);
    expect(() => bind(db, "missing", "pump")).toThrow(/FOREIGN KEY/);
    expect(() => bind(db, "a1", "x".repeat(33))).toThrow(/CHECK/);
    expect(() => db.prepare(`INSERT INTO automation_package_metadata (automation_id, package_id, name, version, requirements, updated_by, updated_at, installed_from_digest)
      VALUES ('a1', 'com.example.x', 'X', '1.0.0', '{}', 'u1', 1, 'short')`).run()).toThrow(/CHECK/);
    db.prepare("DELETE FROM automation_rules WHERE id = 'a1'").run();
    expect(rows(db, "automation_role_bindings")).toEqual([]);
    db.close();
  });

  it("upgrades a database at 024 keeping its package metadata and Library rows", () => {
    const db = open();
    runMigrations(db, migrations.filter((m) => m.id <= 24), { skipCheckpoint: true });
    db.exec(`
      INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, authored_unrestricted, revision, created_at)
        VALUES ('a1', 'Tank', 'sensor/tank', 'script', 1, 1, 4, 1);
      INSERT INTO automation_package_metadata (automation_id, package_id, name, version, description, license, requirements, updated_by, updated_at)
        VALUES ('a1', 'com.example.tank', 'Tank', '1.0.0', 'd', 'MIT', '{"roles":[{"name":"pump","capabilities":["on/off"]}],"connectors":[]}', 'u1', 2);
      INSERT INTO library_projects (id, package_id, version, name, digest, document, document_bytes, imported_by, imported_by_username, imported_at)
        VALUES ('l1', 'com.example.tank', '1.0.0', 'Tank', '${"a".repeat(64)}', '{}', 2, 'u1', 'admin', 3);
    `);
    const before = { rules: rows(db, "automation_rules"), metadata: rows(db, "automation_package_metadata"), library: rows(db, "library_projects") };
    runMigrations(db, migrations, { skipCheckpoint: true });
    // Later migrations add columns (026 history, 027 the active pointer); every original value is kept.
    expect(rows(db, "automation_rules").map((row) => Object.fromEntries(Object.entries(row).filter(([k]) => k in before.rules[0]!)))).toEqual(before.rules);
    expect(rows(db, "library_projects")).toEqual(before.library);
    expect(rows(db, "automation_package_metadata")).toEqual(before.metadata.map((row) => ({ ...row, installed_from_digest: null })));
    expect(rows(db, "automation_role_bindings")).toEqual([]);
    expect((db.prepare("SELECT MAX(id) AS v FROM schema_migrations").get() as { v: number }).v).toBe(Math.max(...migrations.map((m) => m.id)));
    // A second run changes nothing and does not try to add the column again.
    runMigrations(db, migrations, { skipCheckpoint: true });
    migrations.find((m) => m.id === 25)!.up(db);
    expect(columns(db, "automation_package_metadata").filter((c) => c === "installed_from_digest")).toHaveLength(1);
    db.close();
  });
});
