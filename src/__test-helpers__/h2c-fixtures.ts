// src/__test-helpers__/h2c-fixtures.ts — an encrypted, bound installation on disk for the
// key rotation, pruning, credential rotation and recovery tests (H2c). Every credential
// is random and generated per test.

import type { Database as DatabaseType } from "better-sqlite3";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BUNDLED_CONNECTOR_MODULES, secretFieldLookup } from "../connectors/bundled.js";
import { openSecret } from "../secrets/envelope.js";
import { keyById, loadKeyring, type Keyring } from "../secrets/keyring.js";
import { collectSecretValues, locationId, purposeOf } from "../secrets/locations.js";
import { startSecrets } from "../secrets/startup.js";
import { buildSyntheticDatabase, type Fixture, type MqttMode } from "./secrets-fixtures.js";

export const lookup = secretFieldLookup(BUNDLED_CONNECTOR_MODULES);

export interface Installation {
  root: string;
  dbPath: string;
  keyringFile: string;
  secretsDir: string;
  fixture: Fixture;
}

/** A database whose secrets were encrypted by a real startup, then closed. */
export function createInstallation(mqttMode: MqttMode = "shared_password"): Installation {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "aeolus-h2c-"));
  const dbPath = path.join(root, "data", "aeolus.db");
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const { db, fixture } = buildSyntheticDatabase(dbPath, { mqttMode });
  db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES ('u1', 'admin', 'x', 'admin', 1)").run();
  db.prepare("INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, created_at) VALUES ('r1', 'u1', 'h1', ?, 1)").run(Date.now() + 86_400_000);
  startSecrets(db, dbPath, lookup, {});
  db.close();
  const secretsDir = path.join(root, "secrets");
  return { root, dbPath, keyringFile: path.join(secretsDir, "keyring.json"), secretsDir, fixture };
}

export function removeInstallation(installation: Installation): void {
  fs.rmSync(installation.root, { recursive: true, force: true });
}

/** Every stored secret, decrypted with the keyring at its own location. */
export function decryptAll(db: DatabaseType, ring: Keyring): Map<string, string> {
  const values = new Map<string, string>();
  for (const item of collectSecretValues(db, lookup).values) {
    const where = locationId(item.location);
    values.set(where, openSecret(item.value, (id) => keyById(ring, id), purposeOf(item.location), where));
  }
  return values;
}

/** The key id each stored secret is encrypted under. */
export function envelopeKeyIds(db: DatabaseType): Map<string, string> {
  const ids = new Map<string, string>();
  for (const item of collectSecretValues(db, lookup).values) ids.set(locationId(item.location), item.value.split(":")[2]!);
  return ids;
}

export const keyStatuses = (file: string): Record<string, string> =>
  Object.fromEntries(loadKeyring(file).keys.map((key) => [key.id, key.status]));

export const temporaryFiles = (dir: string): string[] => fs.readdirSync(dir).filter((name) => name.endsWith(".tmp"));
