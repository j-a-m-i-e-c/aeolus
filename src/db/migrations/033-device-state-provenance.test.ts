import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { expect, it } from "vitest";
import { initSchema } from "../database.js";
import { DatabaseNewerThanBinaryError } from "../migration-errors.js";
import { runMigrations } from "../migration-runner.js";
import { migrations } from "./index.js";

const through32 = migrations.filter(m => m.id <= 32);
const through33 = migrations.filter(m => m.id <= 33);
const insertDevice = (db: Database.Database) => db.exec(`
  INSERT INTO devices (id, name, type, state, last_seen, topic, mqtt_command_profile)
  VALUES ('tank', 'Header tank', 'sensor', '{"level":75}', 1234, 'sensor/tank', '{"qos":1}')
`);
const readDevice = (db: Database.Database) => db.prepare("SELECT * FROM devices WHERE id = 'tank'").get() as Record<string, unknown>;

it("upgrades schema 32 without guessing report times and preserves the rollback checkpoint", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "aeolus-provenance-"));
  const db = new Database(path.join(dir, "site.db"));
  try {
    db.pragma("journal_mode = WAL");
    runMigrations(db, through32);
    insertDevice(db);
    const original = readDevice(db);
    const upgrade = runMigrations(db, through33);
    expect(upgrade.applied).toEqual([33]);
    expect(readDevice(db)).toEqual({
      ...original, state_provenance: null, last_report_at: null, report_timeout_seconds: null,
    });
    expect(() => runMigrations(db, through32)).toThrow(DatabaseNewerThanBinaryError);

    const restored = path.join(dir, "restored.db");
    fs.copyFileSync(upgrade.checkpointPath!, restored);
    const copy = new Database(restored, { fileMustExist: true });
    try {
      expect(runMigrations(copy, through32)).toMatchObject({ fromVersion: 32, applied: [] });
      expect(readDevice(copy)).toEqual(original);
      expect(runMigrations(copy, through33).applied).toEqual([33]);
      expect(readDevice(copy)).toEqual(readDevice(db));
    } finally {
      copy.close();
    }
  } finally {
    db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

it("preserves existing report metadata through repeated legacy setup and migration adoption", () => {
  const db = new Database(":memory:");
  try {
    initSchema(db);
    insertDevice(db);
    db.exec(`UPDATE devices SET state_provenance = '{}', last_report_at = 1111, report_timeout_seconds = 180`);
    const original = readDevice(db);
    initSchema(db);
    expect(readDevice(db)).toEqual(original);
    expect(runMigrations(db, through33).adoptedLegacy).toBe(true);
    expect(runMigrations(db, through33).applied).toEqual([]);
    expect(readDevice(db)).toEqual(original);
    expect(db.pragma("foreign_key_check")).toEqual([]);
  } finally {
    db.close();
  }
});
