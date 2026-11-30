// src/__test-helpers__/h2c-crash-child.ts — runs one H2c operation in its own process and,
// when it reaches the named point, kills itself with SIGKILL: no finally block, no
// database close, no keyring cleanup runs. Used by
// src/__integration__/secrets-rotation-crash.integration.test.ts.
//
//   node --import tsx h2c-crash-child.ts <rotate|startup|prune|recover|hold> <dbPath> [point]

import Database from "better-sqlite3";
import fs from "node:fs";
import { resolveSecretsPaths } from "../secrets/bootstrap.js";
import { pruneKeys, rotateKey } from "../secrets/key-rotation.js";
import { openDatabaseExclusive } from "../secrets/offline.js";
import { recoverLostKeyring } from "../secrets/recovery.js";
import { startSecrets } from "../secrets/startup.js";
import { lookup } from "./h2c-fixtures.js";

const [operation, dbPath, point] = process.argv.slice(2) as [string, string, string | undefined];
const keyringFile = resolveSecretsPaths(dbPath, {}).keyringFile;

const fault = (reached: string) => {
  if (reached !== point) return;
  fs.writeSync(2, `killed at ${reached}\n`);
  process.kill(process.pid, "SIGKILL");
};

try {
  switch (operation) {
    case "rotate":
      rotateKey(openDatabaseExclusive(dbPath), keyringFile, { lookup, fault });
      break;
    case "prune":
      pruneKeys(openDatabaseExclusive(dbPath), keyringFile, { lookup, retentionDays: 0, force: true, apply: true, fault });
      break;
    case "recover":
      recoverLostKeyring(openDatabaseExclusive(dbPath), keyringFile, lookup, { fault });
      break;
    case "startup":
      startSecrets(new Database(dbPath), dbPath, lookup, {}, { rotationFault: fault });
      break;
    case "hold": {
      // Stands in for the running backend: the database open and idle.
      const db = new Database(dbPath);
      db.prepare("SELECT 1 FROM system_settings LIMIT 1").get();
      fs.writeSync(1, "holding\n");
      setTimeout(() => db.close(), 20_000);
      break;
    }
    default:
      throw new Error(`unknown operation ${operation}`);
  }
  if (operation !== "hold") fs.writeSync(1, "completed\n");
} catch (error) {
  fs.writeSync(2, `failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 3;
}
