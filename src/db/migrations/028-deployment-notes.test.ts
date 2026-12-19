// src/db/migrations/028-deployment-notes.test.ts — migration 028: the restore note is
// bounded, immutable like the rest of a deployment, NULL on existing rows, and a repeat
// run changes nothing.
import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import { runMigrations } from "../migration-runner.js";
import { migrations } from "./index.js";
import { deploymentNotes, MAX_DEPLOYMENT_NOTE_LENGTH } from "./028-deployment-notes.js";

const upTo = (id: number) => migrations.filter((m) => m.id <= id);

function at027() {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db, upTo(27), { skipCheckpoint: true });
  db.prepare("INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, created_at) VALUES ('a1', 'A', '', 'script', 1, 1)").run();
  db.prepare(`INSERT INTO project_deployments (id, automation_id, generation, origin, authoring_revision, fingerprint, content, content_bytes, created_by, created_at)
    VALUES ('d1', 'a1', 1, 'created', 1, ?, '{}', 2, 'u1', 1)`).run("f".repeat(64));
  return db;
}

describe("migration 028 (deployment notes)", () => {
  it("is registered once, after 027", () => {
    expect(migrations.filter((m) => m.id === 28).map((m) => m.name)).toEqual(["deployment-notes"]);
    expect(migrations.findIndex((m) => m.id === 28)).toBeGreaterThan(migrations.findIndex((m) => m.id === 27));
  });

  it("adds a nullable, bounded, immutable note and leaves existing rows as they were", () => {
    const db = at027();
    const before = db.prepare("SELECT * FROM project_deployments").get() as Record<string, unknown>;
    runMigrations(db, upTo(28), { skipCheckpoint: true });
    expect(db.prepare("SELECT * FROM project_deployments").get()).toEqual({ ...before, note: null });

    const insert = (id: string, generation: number, note: string | null) => db.prepare(`INSERT INTO project_deployments
      (id, automation_id, generation, origin, authoring_revision, fingerprint, content, content_bytes, created_by, created_at, note)
      VALUES (?, 'a1', ?, 'restored', 2, ?, '{}', 2, 'u1', 2, ?)`).run(id, generation, "e".repeat(64), note);
    insert("d2", 2, "x".repeat(MAX_DEPLOYMENT_NOTE_LENGTH));
    expect(() => insert("d3", 3, "x".repeat(MAX_DEPLOYMENT_NOTE_LENGTH + 1))).toThrow(/CHECK/);
    expect(() => db.prepare("UPDATE project_deployments SET note = 'rewritten' WHERE id = 'd2'").run()).toThrow(/immutable/);
    expect(() => db.prepare("UPDATE project_deployments SET note = 'added later' WHERE id = 'd1'").run()).toThrow(/immutable/);
    // The rest stays immutable, and pinning still works.
    expect(() => db.prepare("UPDATE project_deployments SET content = '{\"x\":1}' WHERE id = 'd1'").run()).toThrow(/immutable/);
    db.prepare("UPDATE project_deployments SET pinned = 1 WHERE id = 'd1'").run();
    db.close();
  });

  it("changes nothing when run again", () => {
    const db = at027();
    runMigrations(db, upTo(28), { skipCheckpoint: true });
    const schema = db.prepare("SELECT sql FROM sqlite_master WHERE name IN ('project_deployments', 'project_deployments_immutable') ORDER BY name").all();
    runMigrations(db, upTo(28), { skipCheckpoint: true });
    db.transaction(() => deploymentNotes.up(db))();
    expect(db.prepare("SELECT sql FROM sqlite_master WHERE name IN ('project_deployments', 'project_deployments_immutable') ORDER BY name").all()).toEqual(schema);
    db.close();
  });
});
