// src/__test-helpers__/h3a-crash-child.ts — runs one machine-access operation (H3a) in its
// own process and, at the named point, kills itself with SIGKILL: no abort record, no
// rollback handler, no file close runs. Used by
// src/__integration__/access-journal-crash.integration.test.ts.
//
//   node --import tsx h3a-crash-child.ts revoke <dbPath> <secretsDir> <clientId:credentialId> [point]
//   node --import tsx h3a-crash-child.ts recover <dbPath> <secretsDir> - [point]
//   node --import tsx h3a-crash-child.ts status <dbPath> <secretsDir>

import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import { installMachineAccess, MachineAccessService, type AccessPoint } from "../access/service.js";
import { createApiAccessStore } from "../project-api/access-store.js";
import { loadKeyring } from "../secrets/keyring.js";

const [operation, dbPath, secretsDir, target, point] = process.argv.slice(2) as [string, string, string, string | undefined, string | undefined];
const keyringFile = path.join(secretsDir, "keyring.json");
const ACTOR = { actor: { userId: "u-admin", username: "admin" }, requestId: "crash-child" };

const fault = (reached: AccessPoint) => {
  if (reached !== point) return;
  fs.writeSync(2, `killed at ${reached}\n`);
  process.kill(process.pid, "SIGKILL");
};

try {
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  const service = new MachineAccessService(db, { secretsDir, keyringFile, keyring: loadKeyring(keyringFile), fault }).start();
  installMachineAccess(service);
  switch (operation) {
    case "revoke": {
      const [clientId, credentialId] = (target ?? "").split(":") as [string, string];
      createApiAccessStore(db).revokeKey(clientId, credentialId, ACTOR);
      break;
    }
    case "recover":
      service.recover({ discardUntrustedJournal: true, actor: ACTOR });
      break;
    case "status":
      fs.writeSync(1, `${JSON.stringify(service.status())}\n`);
      break;
    default:
      throw new Error(`unknown operation ${operation}`);
  }
  db.close();
  fs.writeSync(1, "completed\n");
} catch (error) {
  fs.writeSync(2, `failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exitCode = 3;
}
