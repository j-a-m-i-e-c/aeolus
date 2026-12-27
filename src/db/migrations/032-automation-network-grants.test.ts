import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { DatabaseNewerThanBinaryError } from "../migration-errors.js";
import { runMigrations } from "../migration-runner.js";
import { migrations } from "./index.js";
import { automationNetworkGrants } from "./032-automation-network-grants.js";

it("upgrades existing projects without granting LAN access and retires grants on deletion", () => {
  const db = new Database(":memory:");
  try {
    db.pragma("foreign_keys = ON");
    const old = migrations.filter(m => m.id <= 31);
    runMigrations(db, old, { skipCheckpoint: true });
    const insert = db.prepare("INSERT INTO automation_rules (id, name, trigger_topic, rule_type, authored_unrestricted, created_at) VALUES ('a','Pump','','script',1,1)");
    insert.run();
    const original = db.prepare("SELECT * FROM automation_rules").all();
    const current = migrations.filter(m => m.id <= 32);
    expect(runMigrations(db, current, { skipCheckpoint: true }).applied).toEqual([32]);
    automationNetworkGrants.up(db);
    expect(db.prepare("SELECT * FROM automation_rules").all()).toEqual(original);
    const grants = db.prepare("SELECT * FROM automation_network_grants");
    expect(grants.all()).toEqual([]);
    db.exec("INSERT INTO automation_network_grants VALUES ('a')");
    expect(() => runMigrations(db, old)).toThrow(DatabaseNewerThanBinaryError);
    db.exec("DELETE FROM automation_rules WHERE id = 'a'");
    insert.run();
    expect(grants.all()).toEqual([]);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  } finally {
    db.close();
  }
});
