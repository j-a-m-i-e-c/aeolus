// src/db/migrations/023-machine-access-state.ts — the database side of the machine-access
// journal (H3a).
//
//   epoch             the seq of the last journaled access reduction this database
//                     committed; compared with the journal at startup
//   suspended         1 while Project API callers get the fixed 503: a restore was
//                     detected, the journal cannot be trusted, or recovery is unfinished
//   suspended_reason  why, as a stable code (never shown to API callers)
//   suspended_detail  JSON counts for the admin recovery page; no ids, no epochs
//   recovery_id       the access recovery in progress, so a rerun resumes it
//
// One row. A database restored from before H3 gets epoch 0 here, which the journal then
// shows to be older than revocations it recorded.

import type { Database as DatabaseType } from "better-sqlite3";
import type { Migration } from "./index.js";

export const machineAccessState: Migration = {
  id: 23,
  name: "machine-access-state",
  up(db: DatabaseType): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS machine_access_state (
        id INTEGER PRIMARY KEY CHECK (id = 1),
        epoch INTEGER NOT NULL DEFAULT 0 CHECK (epoch >= 0),
        suspended INTEGER NOT NULL DEFAULT 0 CHECK (suspended IN (0, 1)),
        suspended_reason TEXT,
        suspended_detail TEXT,
        recovery_id TEXT,
        updated_at INTEGER NOT NULL
      );
      INSERT OR IGNORE INTO machine_access_state (id, epoch, suspended, updated_at)
        VALUES (1, 0, 0, CAST(strftime('%s','now') AS INTEGER) * 1000);
    `);
  },
};
