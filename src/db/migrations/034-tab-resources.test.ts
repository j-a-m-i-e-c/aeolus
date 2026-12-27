import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { DatabaseNewerThanBinaryError } from "../migration-errors.js";
import { runMigrations } from "../migration-runner.js";
import { migrations } from "./index.js";

const through33 = migrations.filter(m => m.id <= 33);
const through34 = migrations.filter(m => m.id <= 34);

it("leaves existing tabs unconfigured and restores committed schema 33 data from the checkpoint", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aeolus-tab-resources-"));
  const live = path.join(dir, "site.db");
  let db = new Database(live);
  const saved = () => db.prepare(`
    SELECT a.id, a.authored_unrestricted, a.owner_tab_id, t.tab_id, d.report_timeout_seconds, p.published_snapshot_id
    FROM automation_rules a JOIN automation_tab_assignments t ON a.id = t.automation_id
    JOIN automation_network_grants g ON a.id = g.automation_id JOIN project_apis p ON a.id = p.automation_id
    CROSS JOIN devices d
  `).all();
  const configured = () => db.prepare("SELECT tab_id FROM tab_resource_sets").pluck().all();
  try {
    db.pragma("journal_mode = WAL");
    db.pragma("wal_autocheckpoint = 0");
    runMigrations(db, through33);
    db.pragma("wal_checkpoint(TRUNCATE)");
    db.exec(`
      INSERT INTO tabs (id, name, "order", created_at) VALUES ('water','Water',0,1), ('overview','Overview',1,1);
      INSERT INTO devices (id, name, type, last_seen, report_timeout_seconds) VALUES ('tank','Tank','sensor',1,60);
      INSERT INTO automation_rules (id, name, trigger_topic, rule_type, authored_unrestricted, owner_tab_id, created_at)
        VALUES ('a','History','','script',0,'water',1);
      INSERT INTO automation_tab_assignments VALUES ('a','overview');
      INSERT INTO automation_network_grants VALUES ('a');
      INSERT INTO project_apis VALUES ('api','a','history','snapshot',1,1);
    `);
    expect(fs.statSync(live + "-wal").size).toBeGreaterThan(0);
    const before = saved();
    expect(before).toHaveLength(1);
    const upgrade = runMigrations(db, through34);
    expect(upgrade.applied).toEqual([34]);
    expect(configured()).toEqual([]);
    expect(saved()).toEqual(before);
    db.exec("INSERT INTO tab_resource_sets VALUES ('water')");
    expect(runMigrations(db, through34).applied).toEqual([]);
    expect(() => runMigrations(db, through33)).toThrow(DatabaseNewerThanBinaryError);
    expect(configured()).toEqual(["water"]);
    expect(db.pragma("foreign_key_check")).toEqual([]);
    db.close();

    const restored = path.join(dir, "restored.db");
    fs.copyFileSync(upgrade.checkpointPath!, restored);
    db = new Database(restored, { fileMustExist: true });
    expect(runMigrations(db, through33)).toMatchObject({ fromVersion: 33, applied: [] });
    expect(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'tab_resource_sets'").get()).toBeUndefined();
    expect(saved()).toEqual(before);
    expect(runMigrations(db, through34).applied).toEqual([34]);
    expect(configured()).toEqual([]);
    expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
    expect(db.pragma("foreign_key_check")).toEqual([]);
  } finally {
    if (db.open) db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
