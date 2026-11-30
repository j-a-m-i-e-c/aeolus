// src/secrets/offline.ts — open a database for an offline secrets operation (H2c).
//
// Rotation, pruning, credential rotation and recovery change the keyring and the
// database together, so they must be the only user of the database. The connection
// takes SQLite's exclusive lock and keeps it until it is closed: while the backend
// (or another command) has the database open, this fails at once instead of waiting,
// and nothing else can open it while the operation runs.

import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { SecretsUnavailableError } from "./errors.js";

export function openDatabaseExclusive(file: string): DatabaseType {
  const db = new Database(file, { fileMustExist: true, timeout: 0 });
  try {
    db.pragma("locking_mode = EXCLUSIVE");
    // The lock is taken by the first write transaction and held from then on.
    db.exec("BEGIN IMMEDIATE");
    db.exec("COMMIT");
  } catch (error) {
    db.close();
    if ((error as { code?: string }).code === "SQLITE_BUSY") {
      throw new SecretsUnavailableError(`The database ${file} is in use, probably by the running backend. Stop the backend first (docker compose stop backend), then run this command again.`);
    }
    throw error;
  }
  return db;
}
