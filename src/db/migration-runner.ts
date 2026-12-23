// src/db/migration-runner.ts — Versioned, transactional migration runner for better-sqlite3

import Database, { type Database as DatabaseType } from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { type Migration, assertUniqueIds } from "./migrations/index.js";
import {
  MigrationError,
  DatabaseNewerThanBinaryError,
  CheckpointError,
  IntegrityError,
} from "./migration-errors.js";
import logger from "../logger.js";
import { fsyncDirectory } from "../secrets/keyring.js";

// ─── Public types ────────────────────────────────────────────────────────────

export interface RunMigrationsOptions {
  /** Path used to derive the checkpoint file name. Defaults to the open DB path. */
  dbPath?: string;
  /** Disable the safety checkpoint (used by in-memory tests). Default false. */
  skipCheckpoint?: boolean;
  /** Injectable clock for deterministic applied_at in tests. Default Date.now. */
  now?: () => number;
}

export interface RunMigrationsResult {
  /** Schema_Version before this run. */
  fromVersion: number;
  /** Schema_Version after this run (equals Expected_Version on success). */
  toVersion: number;
  /** Migration_Ids applied this run (empty if already up-to-date). */
  applied: number[];
  /** True if a legacy database was stamped at baseline this run. */
  adoptedLegacy: boolean;
  /** Path to the Safety_Checkpoint, if one was taken. */
  checkpointPath?: string;
}

// ─── Core helpers (exported for testing) ─────────────────────────────────────

/** Create the schema_migrations table if it does not exist (R1.5). Idempotent. */
export function ensureMigrationHistory(db: DatabaseType): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      applied_at INTEGER NOT NULL
    );
  `);
}

/** Schema_Version = MAX(id) in schema_migrations, or 0 when empty (R1.2, R1.3). */
export function getSchemaVersion(db: DatabaseType): number {
  const row = db.prepare("SELECT MAX(id) AS version FROM schema_migrations").get() as
    | { version: number | null }
    | undefined;
  return row?.version ?? 0;
}

/** Expected_Version = the max id across the known migration set (R2.6). */
export function getExpectedVersion(migrations: Migration[]): number {
  if (migrations.length === 0) return 0;
  return Math.max(...migrations.map((m) => m.id));
}

/** Pending = migrations whose id is absent from history, ascending (R2.2, R2.3). */
export function getPendingMigrations(db: DatabaseType, migrations: Migration[]): Migration[] {
  const applied = new Set(
    (db.prepare("SELECT id FROM schema_migrations").all() as Array<{ id: number }>).map(
      (r) => r.id,
    ),
  );
  return migrations
    .filter((m) => !applied.has(m.id))
    .sort((a, b) => a.id - b.id);
}

function hasMigrationHistory(db: DatabaseType): boolean {
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='schema_migrations'").get();
}

/**
 * True when app tables exist but schema_migrations has no rows (R4.3).
 * Uses `automation_rules` as the sentinel table.
 */
export function isLegacyDatabase(db: DatabaseType): boolean {
  const hasApp = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='automation_rules'",
  ).get();
  if (!hasApp) return false; // fresh, not legacy

  if (!hasMigrationHistory(db)) return true; // app tables, no history → legacy

  const row = db.prepare("SELECT COUNT(*) AS n FROM schema_migrations").get() as { n: number };
  return row.n === 0; // history table exists but empty → still legacy
}

/** True when the DB has no application tables (Fresh_Database). */
export function isFreshDatabase(db: DatabaseType): boolean {
  const hasApp = db.prepare(
    "SELECT 1 FROM sqlite_master WHERE type='table' AND name='automation_rules'",
  ).get();
  return !hasApp;
}

/** Stamp baseline record without running baseline.up() (R4.4). */
export function adoptLegacyDatabase(
  db: DatabaseType,
  baselineMigration: Migration,
  now: () => number,
): void {
  ensureMigrationHistory(db);
  db.prepare("INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)").run(
    baselineMigration.id,
    baselineMigration.name,
    now(),
  );
}

/**
 * Detect a Migration_Record with id > expectedVersion (R7).
 * Returns the offending id, or null when the DB is compatible.
 */
export function findNewerThanBinary(db: DatabaseType, expectedVersion: number): number | null {
  const row = db.prepare(
    "SELECT MAX(id) AS maxId FROM schema_migrations WHERE id > ?",
  ).get(expectedVersion) as { maxId: number | null } | undefined;
  return row?.maxId ?? null;
}

/** This value changes only when another connection commits to this database. */
function dataVersion(db: DatabaseType): number {
  return db.pragma("main.data_version", { simple: true }) as number;
}

function checkVersion(db: DatabaseType, version: number, dest: string): void {
  if (dataVersion(db) !== version) {
    throw new CheckpointError(dest, new Error("Another writer committed during the upgrade. Stop other writers and retry."));
  }
}

/** SQLite reads committed WAL frames even when a reader prevents a checkpoint. */
export function createSafetyCheckpoint(db: DatabaseType, dbPath: string, version = dataVersion(db)): string {
  const stamp = new Date().toISOString().replace(/[:.]/g, "-");
  const dest = `${dbPath}.pre-migration.${stamp}.bak`;
  let staging: string | undefined;
  try {
    staging = fs.mkdtempSync(`${dest}.tmp-`);
    const snapshot = path.join(staging, "snapshot");
    const fd = fs.openSync(snapshot, "wx+", 0o600);
    try {
      db.prepare("VACUUM main INTO ?").run(snapshot);
      fs.fsyncSync(fd);
      if (!fs.fstatSync(fd).size) throw new Error("Empty safety checkpoint");
    } finally {
      fs.closeSync(fd);
    }

    const copy = new Database(snapshot, { readonly: true, fileMustExist: true });
    try {
      if (copy.pragma("integrity_check(1)", { simple: true }) !== "ok") {
        throw new Error("Safety checkpoint failed SQLite integrity verification");
      }
    } finally {
      copy.close();
    }

    checkVersion(db, version, dest);
    // Publish only a complete file. A timestamp collision must never overwrite a previous backup.
    fs.linkSync(snapshot, dest);
    fsyncDirectory(path.dirname(dest));
    logger.info({ dest }, "Safety checkpoint created");
    return dest;
  } catch (err) {
    if (err instanceof CheckpointError) throw err;
    throw new CheckpointError(dest, err);
  } finally {
    if (staging) fs.rmSync(staging, { recursive: true, force: true });
  }
}

/**
 * Clean up old checkpoint files, keeping the N most recent.
 * Called after a successful migration run.
 */
function cleanupOldCheckpoints(dbPath: string, created: string, keep: number = 5): void {
  const dir = path.dirname(dbPath);
  const prefix = `${path.basename(dbPath)}.pre-migration.`;
  const automatic = /^\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}-\d{3}Z\.bak$/;
  try {
    const files = fs.readdirSync(dir)
      .filter(f => f !== path.basename(created) && f.startsWith(prefix) && automatic.test(f.slice(prefix.length)))
      .map((f) => ({ name: f, path: path.join(dir, f), mtime: fs.statSync(path.join(dir, f)).mtimeMs }))
      .sort((a, b) => b.mtime - a.mtime);

    // Always retain this run’s snapshot, even if the system clock moved backwards.
    for (const file of files.slice(keep - 1)) {
      fs.unlinkSync(file.path);
    }
  } catch {
    // Non-critical — best-effort cleanup
  }
}

// ─── Main entry point ────────────────────────────────────────────────────────

/**
 * Apply all pending migrations, or throw. Called by getDatabase() at startup.
 *
 * Guarantees: either the database reaches Expected_Version and this function
 * returns, or it throws and no half-migrated instance is exposed to the app.
 */
export function runMigrations(
  db: DatabaseType,
  migrations: Migration[],
  options: RunMigrationsOptions = {},
): RunMigrationsResult {
  const now = options.now ?? (() => Date.now());

  // R2.5: reject duplicate ids before any mutation
  assertUniqueIds(migrations);

  // Plan without changing the source, including legacy databases with no history table.
  const version = dataVersion(db);
  const hasHistory = hasMigrationHistory(db);
  const expectedVersion = getExpectedVersion(migrations);
  if (hasHistory && findNewerThanBinary(db, expectedVersion) !== null) {
    const dbVersion = getSchemaVersion(db);
    logger.error({ databaseVersion: dbVersion, expectedVersion }, "Database is newer than the running binary");
    throw new DatabaseNewerThanBinaryError(dbVersion, expectedVersion);
  }

  const adoptedLegacy = isLegacyDatabase(db);
  const baseline = adoptedLegacy ? migrations.find(m => m.id === 1) : undefined;
  if (adoptedLegacy && !baseline) {
    throw new Error("Cannot adopt legacy database: no baseline migration (id=1) in registry");
  }
  const fromVersion = baseline ? 1 : hasHistory ? getSchemaVersion(db) : 0;
  const pending = (hasHistory ? getPendingMigrations(db, migrations) : [...migrations].sort((a, b) => a.id - b.id))
    .filter(m => m !== baseline);

  const dbPath = options.dbPath ?? db.name;
  let checkpointPath: string | undefined;
  if (!options.skipCheckpoint && !db.memory && (baseline || pending.length) &&
      db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' LIMIT 1").get()) {
    checkpointPath = createSafetyCheckpoint(db, dbPath, version);
  }

  // Reserve the writer before every version check. A second connection cannot
  // commit between this check and the corresponding schema change.
  if (!hasHistory || baseline) {
    db.transaction(() => {
      if (checkpointPath) checkVersion(db, version, checkpointPath);
      if (baseline) adoptLegacyDatabase(db, baseline, now);
      else ensureMigrationHistory(db);
    }).immediate();
    if (baseline) logger.info({ version: 1 }, "Adopted legacy database at baseline");
  }

  if (pending.length === 0) {
    logger.info({ version: fromVersion }, "Database already at expected version");
    if (checkpointPath) cleanupOldCheckpoints(dbPath, checkpointPath);
    return { fromVersion, toVersion: fromVersion, applied: [], adoptedLegacy, ...(checkpointPath && { checkpointPath }) };
  }

  logger.info({ fromVersion, expectedVersion }, "Applying pending migrations");

  // Apply loop: each migration in its own transaction with FK pragma handling
  const applied: number[] = [];
  for (const m of pending) {
    // PRAGMA foreign_keys must be toggled OUTSIDE the transaction (SQLite ignores it inside)
    db.pragma("foreign_keys = OFF");
    try {
      const tx = db.transaction(() => {
        if (checkpointPath) checkVersion(db, version, checkpointPath);
        m.up(db);
        // R9.5: verify referential integrity INSIDE the transaction so FK violations
        // prevent the migration record from being committed.
        const violations = db.pragma("foreign_key_check") as unknown[];
        if (Array.isArray(violations) && violations.length > 0) {
          throw new IntegrityError(m.id, violations);
        }
        db.prepare("INSERT INTO schema_migrations (id, name, applied_at) VALUES (?, ?, ?)").run(
          m.id,
          m.name,
          now(),
        );
      });
      tx.immediate(); // commit on success, automatic rollback on throw
    } catch (err) {
      db.pragma("foreign_keys = ON"); // R9.3: restore on rollback
      logger.error({ id: m.id, error: (err as Error).message }, "Migration failed; halting");
      if (err instanceof IntegrityError || err instanceof CheckpointError) throw err;
      throw new MigrationError(m.id, err);
    }
    db.pragma("foreign_keys = ON"); // R9.2: restore after commit

    applied.push(m.id);
    logger.info({ id: m.id, name: m.name }, "Migration applied");
  }

  const toVersion = getSchemaVersion(db);
  if (toVersion !== expectedVersion) {
    throw new Error(
      `Migrations completed but schema version ${toVersion} !== expected ${expectedVersion}`,
    );
  }

  logger.info({ toVersion }, "All migrations applied successfully");

  // Clean up old checkpoints (best-effort)
  if (checkpointPath) {
    cleanupOldCheckpoints(dbPath, checkpointPath);
  }

  return { fromVersion, toVersion, applied, adoptedLegacy, checkpointPath };
}
