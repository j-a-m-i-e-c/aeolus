import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { DatabaseNewerThanBinaryError } from "../migration-errors.js";
import { runMigrations } from "../migration-runner.js";
import { migrations } from "./index.js";
import { libraryInstallReceipts } from "./031-library-install-receipts.js";

it("upgrades schema 30 without touching existing automations and refuses an older binary", () => {
  const db = new Database(":memory:");
  try {
    const through30 = migrations.filter(m => m.id <= 30);
    runMigrations(db, through30, { skipCheckpoint: true });
    db.exec("INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, created_at) VALUES ('a','A','','script',0,1)");
    const original = db.prepare("SELECT * FROM automation_rules").all();
    const through31 = migrations.filter(m => m.id <= 31);
    expect(runMigrations(db, through31, { skipCheckpoint: true }).applied).toEqual([31]);
    libraryInstallReceipts.up(db);
    expect(db.prepare("SELECT * FROM automation_rules").all()).toEqual(original);
    expect(db.prepare("SELECT * FROM library_install_receipts").all()).toEqual([]);
    expect(() => runMigrations(db, through30)).toThrow(DatabaseNewerThanBinaryError);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  } finally {
    db.close();
  }
});
