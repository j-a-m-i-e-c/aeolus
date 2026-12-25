import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { DatabaseNewerThanBinaryError } from "./migration-errors.js";
import { runMigrations } from "./migration-runner.js";
import { migrations } from "./migrations/index.js";

const through29 = migrations.filter(m => m.id <= 29);
const through30 = migrations.filter(m => m.id <= 30);
const hasRebindTrigger = (db: Database.Database) => db.prepare(
  "SELECT 1 FROM sqlite_schema WHERE type = 'trigger' AND name = 'project_event_subscriptions_withdrawn_needs_rebind'",
).pluck().get() === 1;

it("refuses schema 30 on 29, then restores committed WAL data and upgrades again", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aeolus-rollback-"));
  const live = path.join(dir, "aeolus.db");
  const restored = path.join(dir, "restored.db");
  let db = new Database(live);
  try {
    db.pragma("journal_mode = WAL");
    db.pragma("wal_autocheckpoint = 0");
    runMigrations(db, through29);
    db.exec("INSERT INTO devices (id, name, type, last_seen) VALUES ('a', 'Kitchen', 'sensor', 1)");
    db.pragma("wal_checkpoint(TRUNCATE)");
    const mainFile = fs.readFileSync(live);
    db.exec("INSERT INTO devices (id, name, type, last_seen) VALUES ('b', 'Garden', 'sensor', 2)");
    expect(fs.statSync(`${live}-wal`).size).toBeGreaterThan(0);
    expect(fs.readFileSync(live).equals(mainFile)).toBe(true);

    const upgrade = runMigrations(db, through30);
    expect(upgrade.applied).toEqual([30]);
    expect(hasRebindTrigger(db)).toBe(true);
    db.exec("UPDATE devices SET name = 'After upgrade' WHERE id = 'b'");
    db.close();

    db = new Database(live, { fileMustExist: true });
    const upgraded = db.serialize();
    expect(() => runMigrations(db, through29)).toThrow(DatabaseNewerThanBinaryError);
    expect(db.serialize().equals(upgraded)).toBe(true);
    db.close();

    // Restore only the database to a fresh path. Keyring and access journal stay separate.
    fs.copyFileSync(upgrade.checkpointPath!, restored, fs.constants.COPYFILE_EXCL);
    db = new Database(restored, { fileMustExist: true });
    expect(db.pragma("integrity_check", { simple: true })).toBe("ok");
    expect(db.pragma("foreign_key_check")).toEqual([]);
    expect(runMigrations(db, through29)).toMatchObject({ fromVersion: 29, applied: [] });
    expect(hasRebindTrigger(db)).toBe(false);
    const names = () => db.prepare("SELECT name FROM devices ORDER BY id").pluck().all();
    expect(names()).toEqual(["Kitchen", "Garden"]);

    expect(runMigrations(db, through30).applied).toEqual([30]);
    expect(hasRebindTrigger(db)).toBe(true);
    expect(names()).toEqual(["Kitchen", "Garden"]);
  } finally {
    if (db.open) db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
