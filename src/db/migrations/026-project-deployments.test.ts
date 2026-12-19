// src/db/migrations/026-project-deployments.test.ts — migration 026 on a fresh database,
// on one upgraded from 025 with representative content (which it must leave untouched),
// run again, and failing part-way.
import { describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { runMigrations } from "../migration-runner.js";
import { migrations } from "./index.js";
import { projectDeployments } from "./026-project-deployments.js";
import { encodeDeployment, readDeploymentContent } from "../../project-deployments/deployment-content.js";
import { createProjectApiStore } from "../../project-api/publication-store.js";
import { createDeploymentStore } from "../../project-deployments/deployment-store.js";

/** Migrations up to 026: these tests are about 026, not the columns later ones add. */
const upTo26 = migrations.filter((m) => m.id <= 26);
const open = () => {
  const db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  return db;
};
const tables = (db: DatabaseType) => (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as Array<{ name: string }>).map((t) => t.name);
const rows = (db: DatabaseType, table: string) => db.prepare(`SELECT * FROM "${table}" ORDER BY rowid`).all();
const deployments = (db: DatabaseType) => db.prepare("SELECT automation_id, generation, origin, authoring_revision, fingerprint, content, content_bytes, pinned, restored_from_generation, provenance_digest, created_by FROM project_deployments ORDER BY automation_id").all() as Array<Record<string, unknown>>;
const DIGEST = "d".repeat(64);

/** A database at 025 holding one of each kind of automation, and a published API with a grant. */
function at025(): DatabaseType {
  const db = open();
  runMigrations(db, migrations.filter((m) => m.id <= 25), { skipCheckpoint: true });
  db.exec(`
    INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u-admin', 'admin', 'x', 'admin', 1);
    INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, authored_unrestricted, revision, created_at, trigger_type, script_source, compiled_js)
      VALUES ('project', 'Tank', 'sensor/tank', 'script', 1, 1, 7, 1, 'mqtt', 'export default function run() {}', '/* compiled */');
    INSERT INTO automation_projects (automation_id, logic_entry, ui_entry, created_at, updated_at) VALUES ('project', 'logic/index.ts', NULL, 1, 1);
    INSERT INTO automation_project_files (automation_id, path, content, created_at, updated_at) VALUES
      ('project', 'logic/index.ts', 'export default function run() {}', 1, 1),
      ('project', 'api/routes.json', '{"version":1,"routes":[{"id":"level","method":"GET","path":"/level","handler":"level","response":{"type":"object"}}]}', 1, 1),
      ('project', 'api/handlers.ts', 'export function level() { return {}; }', 1, 1);
    INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, revision, created_at, trigger_type, script_source, ui_source, condition_type, condition_value)
      VALUES ('legacy', 'Old', 'sensor/old', 'script', 0, 3, 2, NULL, 'when()', 'ui()', 'threshold', '5');
    INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, revision, created_at, trigger_type, cron_expression)
      VALUES ('installed', 'Water', '', 'script', 0, 2, 3, 'cron', '*/5 * * * *');
    INSERT INTO automation_projects (automation_id, logic_entry, ui_entry, created_at, updated_at) VALUES ('installed', 'logic/index.ts', NULL, 3, 3);
    INSERT INTO automation_project_files (automation_id, path, content, created_at, updated_at) VALUES ('installed', 'logic/index.ts', 'roles.device("pump")', 3, 3);
    INSERT INTO automation_package_metadata (automation_id, package_id, name, version, requirements, updated_by, updated_at, installed_from_digest)
      VALUES ('installed', 'com.example.water', 'Water', '1.0.0', '{"roles":[{"name":"pump","capabilities":["on/off"]}],"connectors":[]}', 'u-admin', 3, '${DIGEST}');
    INSERT INTO automation_role_bindings (automation_id, role, device_id, bound_by, bound_at) VALUES ('installed', 'pump', 'pump-a', 'u-admin', 3);
    INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, revision, created_at, action_type, action_target, action_params)
      VALUES ('form', 'Lamp', 'sensor/x', 'form', 1, 1, 4, 'toggle', 'light/x', '{}');
    INSERT INTO automation_state (rule_id, key, value) VALUES ('project', 'level', '42');
  `);
  return db;
}

async function publishProjectApi(db: DatabaseType) {
  const { compileAutomationProject, readAutomationProject } = await import("../../automations/automation-project.js");
  const store = createProjectApiStore(db);
  const ctx = { actor: { userId: "u-admin", username: "admin" }, requestId: "m26" };
  store.setSlug("project", "tank", ctx);
  const stored = readAutomationProject(db, "project")!;
  const compiled = await compileAutomationProject({ files: stored.files });
  store.publish("project", compiled.api!, stored.revision, compiled.api!.contentHash, ctx);
  return store;
}

describe("migration 026 (project deployments)", () => {
  it("is registered once", () => {
    expect(migrations.filter((m) => m.id === 26).map((m) => m.name)).toEqual(["project-deployments"]);
    expect(Math.max(...migrations.map((m) => m.id))).toBeGreaterThanOrEqual(26);
  });

  it("creates the table on a fresh database, with its checks, uniqueness and cascade", () => {
    const db = open();
    runMigrations(db, upTo26, { skipCheckpoint: true });
    expect(deployments(db)).toEqual([]);
    db.prepare("INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, created_at) VALUES ('a1', 'A', '', 'script', 1, 1)").run();
    const insert = (generation: number, origin = "created", fingerprint = "f".repeat(64)) => db.prepare(`INSERT INTO project_deployments
      (id, automation_id, generation, origin, authoring_revision, fingerprint, content, content_bytes, created_by, created_at)
      VALUES (lower(hex(randomblob(8))), 'a1', ?, ?, 1, ?, '{}', 2, 'u1', 1)`).run(generation, origin, fingerprint);
    insert(1);
    expect(() => insert(1)).toThrow(/UNIQUE/);
    expect(() => insert(0)).toThrow(/CHECK/);
    expect(() => insert(2, "imported")).toThrow(/CHECK/);
    expect(() => insert(2, "source", "short")).toThrow(/CHECK/);
    expect(() => db.prepare("UPDATE project_deployments SET content = '{\"x\":1}'").run()).toThrow(/immutable/);
    db.prepare("UPDATE project_deployments SET pinned = 1").run();
    db.prepare("DELETE FROM automation_rules WHERE id = 'a1'").run();
    expect(deployments(db)).toEqual([]);
    db.close();
  });

  it("upgrades from 025: one baseline per script automation, none for form rules, and every other row unchanged", async () => {
    const db = at025();
    await publishProjectApi(db);
    const before = Object.fromEntries(tables(db).map((t) => [t, rows(db, t)]));
    const expected = ["installed", "legacy", "project"].map((id) => [id, encodeDeployment(readDeploymentContent(db, id)!)] as const);

    runMigrations(db, upTo26, { skipCheckpoint: true });

    for (const table of Object.keys(before)) {
      if (table === "schema_migrations") continue;
      expect(rows(db, table), table).toEqual(before[table]);
    }
    expect(tables(db)).toEqual([...Object.keys(before), "project_deployments"].sort());
    expect(deployments(db)).toEqual(expected.map(([id, encoded]) => ({
      automation_id: id, generation: 1, origin: "baseline",
      authoring_revision: { installed: 2, legacy: 3, project: 7 }[id],
      fingerprint: encoded.fingerprint, content: encoded.json, content_bytes: encoded.bytes, pinned: 0,
      restored_from_generation: null,
      // Original provenance is carried for the installed package; nothing is invented for the others.
      provenance_digest: id === "installed" ? DIGEST : null,
      created_by: "migration",
    })));
    // The legacy automation is captured as the editor projects it, with its condition.
    expect(JSON.parse(deployments(db).find((d) => d.automation_id === "legacy")!.content as string)).toMatchObject({
      project: { files: [{ path: "logic/index.ts", content: "when()" }, { path: "ui/index.tsx", content: "ui()" }] },
      condition: { type: "threshold", value: "5" },
      declarations: null,
    });
    // Bindings are never part of a deployment.
    expect(deployments(db).some((d) => String(d.content).includes("pump-a"))).toBe(false);
    // The published API serves exactly as before.
    expect(createProjectApiStore(db).resolve("tank").ok).toBe(true);
    // The first save after the upgrade continues from the baseline.
    const store = createDeploymentStore(db);
    expect(store.newest("project")!.fingerprint).toBe(store.currentContent("project")!.fingerprint);
    const saved = db.transaction(() => {
      db.prepare("UPDATE automation_project_files SET content = 'export default function run() { return 2; }' WHERE automation_id = 'project' AND path = 'logic/index.ts'").run();
      db.prepare("UPDATE automation_rules SET revision = revision + 1 WHERE id = 'project'").run();
      return store.capture("project", { origin: "source", actor: "u-admin" });
    })();
    expect(saved).toMatchObject({ generation: 2, created: true });
    expect(store.list("project").map((d) => [d.generation, d.origin, d.authoringRevision])).toEqual([[2, "source", 8], [1, "baseline", 7]]);
    db.close();
  });

  it("adds nothing when run again, by the runner or directly", () => {
    const db = at025();
    runMigrations(db, upTo26, { skipCheckpoint: true });
    const first = rows(db, "project_deployments");
    runMigrations(db, upTo26, { skipCheckpoint: true });
    db.transaction(() => projectDeployments.up(db))();
    expect(rows(db, "project_deployments")).toEqual(first);
    // A script automation that somehow has no history gets one, and only that one.
    db.prepare("DELETE FROM project_deployments WHERE automation_id = 'legacy'").run();
    db.transaction(() => projectDeployments.up(db))();
    expect(deployments(db).map((d) => d.automation_id)).toEqual(["installed", "legacy", "project"]);
    db.close();
  });

  it("rolls back entirely when a baseline cannot be read, leaving the database at 025", () => {
    const db = at025();
    db.prepare("UPDATE automation_package_metadata SET requirements = 'not json' WHERE automation_id = 'installed'").run();
    const before = Object.fromEntries(tables(db).map((t) => [t, rows(db, t)]));
    expect(() => runMigrations(db, upTo26, { skipCheckpoint: true })).toThrow();
    expect(tables(db)).not.toContain("project_deployments");
    expect((db.prepare("SELECT MAX(id) AS v FROM schema_migrations").get() as { v: number }).v).toBe(25);
    for (const table of Object.keys(before)) expect(rows(db, table), table).toEqual(before[table]);
    db.close();
  });
});
