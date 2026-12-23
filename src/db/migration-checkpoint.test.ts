import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { CheckpointError } from "./migration-errors.js";
import { createSafetyCheckpoint, getSchemaVersion, runMigrations } from "./migration-runner.js";
import type { Migration } from "./migrations/index.js";

const migrations: Migration[] = [
  { id: 1, name: "baseline", up(db) { db.exec("CREATE TABLE automation_rules(id INTEGER PRIMARY KEY)"); } },
  { id: 2, name: "upgrade", up(db) { db.exec("ALTER TABLE automation_rules ADD COLUMN upgraded TEXT"); } },
];

describe("file-backed migration checkpoints", () => {
  let dir: string;
  let dbPath: string;
  let db: Database.Database;
  const checkpoints = () => fs.readdirSync(dir).filter(name => name.endsWith(".bak"));

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aeolus-upgrade-"));
    dbPath = path.join(dir, "aeolus.db");
    db = new Database(dbPath, { timeout: 10 });
    db.pragma("journal_mode = WAL");
    db.pragma("foreign_keys = ON");
    runMigrations(db, migrations.slice(0, 1), { dbPath });
    db.exec("INSERT INTO automation_rules VALUES(1)");
    db.pragma("wal_checkpoint(TRUNCATE)");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    if (db.open) db.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("restores every committed row even while an old reader pins the WAL", () => {
    const reader = new Database(dbPath, { readonly: true });
    let saved: string;
    try {
      reader.exec("BEGIN; SELECT * FROM automation_rules");
      db.exec("INSERT INTO automation_rules VALUES(2)");
      expect(db.pragma("wal_checkpoint(TRUNCATE)", { simple: true })).toBe(1);
      saved = runMigrations(db, migrations, { dbPath }).checkpointPath!;
      expect(getSchemaVersion(db)).toBe(2);
      expect(reader.prepare("SELECT * FROM automation_rules").all()).toEqual([{ id: 1 }]);
    } finally {
      reader.close();
    }
    db.close();

    // Reopen a standalone restore without any of the original sidecars.
    const restoredPath = path.join(dir, "restored.db");
    fs.copyFileSync(saved, restoredPath);
    const restored = new Database(restoredPath, { fileMustExist: true });
    try {
      expect(restored.pragma("integrity_check", { simple: true })).toBe("ok");
      expect(getSchemaVersion(restored)).toBe(1);
      expect(restored.prepare("SELECT * FROM automation_rules ORDER BY id").all()).toEqual([{ id: 1 }, { id: 2 }]);
      expect(runMigrations(restored, migrations, { dbPath: restoredPath }).applied).toEqual([2]);
    } finally {
      restored.close();
    }
  });

  it("captures the original legacy database before stamping version 1", () => {
    db.exec("DROP TABLE schema_migrations");
    const result = runMigrations(db, migrations);
    expect(result.applied).toEqual([2]);
    expect(result.adoptedLegacy).toBe(true);
    const copy = new Database(result.checkpointPath!, { readonly: true });
    try {
      expect(copy.prepare("SELECT name FROM sqlite_schema WHERE name='schema_migrations'").get()).toBeUndefined();
      expect(copy.prepare("SELECT * FROM automation_rules").all()).toEqual([{ id: 1 }]);
    } finally {
      copy.close();
    }
    expect(runMigrations(db, migrations).checkpointPath).toBeUndefined();
    expect(checkpoints()).toHaveLength(1);
  });

  it("preserves sparse command rowids used to order tied timestamps", () => {
    // CommandHistoryStore uses rowid for issue order, independently of command_id.
    db.exec(`
      CREATE TABLE command_records(command_id TEXT PRIMARY KEY, requested_at INTEGER);
      INSERT INTO command_records(rowid, command_id, requested_at) VALUES(7, 'z', 100), (42, 'a', 100);
    `);
    const copy = new Database(createSafetyCheckpoint(db, dbPath), { readonly: true });
    try {
      expect(copy.prepare("SELECT rowid, command_id FROM command_records ORDER BY requested_at, rowid").all())
        .toEqual([{ rowid: 7, command_id: "z" }, { rowid: 42, command_id: "a" }]);
    } finally {
      copy.close();
    }
  });

  it("retains five automatic copies without deleting manual or similarly named database backups", () => {
    const name = (day: number) => `aeolus.db.pre-migration.2025-01-0${day}T00-00-00-000Z.bak`;
    const unrelated = ["aeolus.db.pre-migration.manual.bak", name(1).replace("aeolus.db", "aeolus.db.extra")];
    const prior = [1, 2, 3, 4, 5, 6].map(name);
    [...unrelated, ...prior].forEach((file, i) => {
      const target = path.join(dir, file);
      fs.writeFileSync(target, "previous");
      fs.utimesSync(target, 100 + i, 100 + i);
    });
    const result = runMigrations(db, migrations, { dbPath });
    expect(checkpoints().sort()).toEqual([...unrelated, ...prior.slice(2), path.basename(result.checkpointPath!)].sort());
  });

  it("preserves an existing checkpoint when two attempts choose the same name", () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    try {
      const first = createSafetyCheckpoint(db, dbPath);
      const original = fs.readFileSync(first);
      db.exec("INSERT INTO automation_rules VALUES(2)");
      expect(() => runMigrations(db, migrations, { dbPath })).toThrow(CheckpointError);
      expect(getSchemaVersion(db)).toBe(1);
      expect(fs.readFileSync(first).equals(original)).toBe(true);
      expect(checkpoints()).toHaveLength(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not create migration history on a legacy database if the snapshot cannot be saved", () => {
    db.exec("DROP TABLE schema_migrations");
    const invalid = path.join(dir, "missing", "unavailable.db");
    expect(() => runMigrations(db, migrations, { dbPath: invalid })).toThrow(CheckpointError);
    expect(db.prepare("SELECT name FROM sqlite_schema WHERE name='schema_migrations'").get()).toBeUndefined();
    expect(db.prepare("SELECT * FROM automation_rules").all()).toEqual([{ id: 1 }]);
    expect(checkpoints()).toEqual([]);
  });

  it("rejects a truncated staging file before publication or schema changes", () => {
    vi.spyOn(fs, "fsyncSync").mockImplementationOnce(fd => fs.ftruncateSync(fd, 0));
    expect(() => runMigrations(db, migrations, { dbPath })).toThrow(CheckpointError);
    expect(getSchemaVersion(db)).toBe(1);
    expect(checkpoints()).toEqual([]);
    expect(fs.readdirSync(dir).filter(name => name.includes("pre-migration"))).toEqual([]);
  });

  it("rechecks for competing writes under the first migration's writer lock", () => {
    const writer = new Database(dbPath);
    const link = fs.linkSync;
    vi.spyOn(fs, "linkSync").mockImplementationOnce((source, dest) => {
      link(source, dest);
      writer.exec("INSERT INTO automation_rules VALUES(4)");
    });
    try {
      expect(() => runMigrations(db, migrations, { dbPath })).toThrow(CheckpointError);
      expect(getSchemaVersion(db)).toBe(1);
      expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
      expect(db.prepare("SELECT * FROM automation_rules ORDER BY id").all()).toEqual([{ id: 1 }, { id: 4 }]);
      expect(checkpoints()).toHaveLength(1);
    } finally {
      writer.close();
    }
  });

  it("stops before migration when another connection commits after snapshot creation", () => {
    const writer = new Database(dbPath);
    const sync = fs.fsyncSync;
    vi.spyOn(fs, "fsyncSync").mockImplementationOnce(fd => {
      sync(fd);
      writer.exec("INSERT INTO automation_rules VALUES(3)");
    });
    try {
      expect(() => runMigrations(db, migrations, { dbPath })).toThrow(CheckpointError);
      expect(getSchemaVersion(db)).toBe(1);
      expect(db.pragma("foreign_keys", { simple: true })).toBe(1);
      expect(db.prepare("SELECT * FROM automation_rules ORDER BY id").all()).toEqual([{ id: 1 }, { id: 3 }]);
      expect(checkpoints()).toEqual([]);
    } finally {
      writer.close();
    }
  });
});
