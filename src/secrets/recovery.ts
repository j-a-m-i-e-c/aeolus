// src/secrets/recovery.ts — the destructive procedure for a keyring that is truly lost (H2c).
//
// Encrypted secrets cannot be recovered without their keys. This does not pretend to:
// it replaces what Aeolus generated itself and removes what it cannot replace.
//
//   - a new keyring (new installation id) and a binding to it;
//   - new random values for the JWT secret (every refresh token is deleted) and the
//     backend and shared MQTT passwords (with the backend's `$7$` hash);
//   - every connector holding an encrypted value (in a password field or any other
//     field) is disabled and that value cleared, so it never runs with a key it cannot
//     use; before commit, every remaining encrypted value must open with the new keyring;
//   - user passwords and per-device MQTT credentials are hashes, not encrypted, and are
//     kept;
//   - machine access (Project API keys and grants) is suspended: the access journal was
//     signed with the lost keys, so its revocation history cannot be trusted and a key it
//     revoked might work again. Callers get 503 until `aeolus-secrets access-recovery`
//     (or the Endpoints recovery page) revokes every machine credential and grant (H3a);
//     recover never starts a new trusted journal itself;
//   - an audit record in system_settings.secrets_recovery that lists what was
//     destroyed, what was replaced with new values, and that nothing was recovered.
//
// Normal startup never does any of this: it refuses a bound database whose keyring is
// missing (binding.ts). Recovery runs only from `aeolus-secrets recover
// --discard-undecryptable`, with the backend stopped. It refuses when the keyring is
// not lost, and whenever keyring.prev.json is still present.
//
// Order, each point resumable:
//   1. create the keyring exclusively, unbound (boundAt absent)
//   2. one database transaction: replace values, clear connectors, bind, audit
//   3. record boundAt in the keyring
// A crash after 1 leaves an unbound keyring nothing depends on; startup refuses it
// (different installation) and recover uses it. A crash after 2 is finished by the
// next startup (the binding matches; boundAt is set).

import type { Database as DatabaseType } from "better-sqlite3";
import { randomBytes } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { bindingFor, readBinding, writeBinding, type SecretsBinding } from "./binding.js";
import { connectorContext, ENVELOPE_PREFIX, isEnvelope, openSecret, sealSecret, settingContext } from "./envelope.js";
import { SecretsUnavailableError } from "./errors.js";
import { createKeyringExclusive, generateKeyring, keyById, keyFingerprint, KeyringError, loadKeyring, parseKeyring, writeKeyringMetadata, activeKey, type Keyring } from "./keyring.js";
import { ROTATION_SETTING } from "./key-rotation.js";
import { BACKEND_MQTT_USERNAME } from "./credential-rotation.js";
import { collectSecretValues, describeLocation, locationId, purposeOf } from "./locations.js";
import { SECRET_SETTINGS, type SecretFieldLookup } from "./secret-store.js";
import { hashMosquittoPassword } from "../mqtt/mosquitto-password-hash.js";
import { suspendForKeyringRecovery } from "../access/service.js";

export const RECOVERY_SETTING = "secrets_recovery";

export type RecoveryPoint = "after-keyring-created" | "in-transaction" | "after-commit";

export interface RecoveryReport {
  installationId: string;
  previousInstallationId: string;
  /** Encrypted values discarded, by location (`setting:<key>`, `connector:<id>:<field>`). Unrecoverable. */
  destroyed: string[];
  /** Credentials Aeolus generates itself, replaced by new random values (setting keys). */
  replaced: string[];
  /** Always empty: no encrypted value can be recovered without its key. */
  recovered: string[];
  disabledConnectors: Array<{ id: string; type: string; fields: string[] }>;
  /** Refresh tokens deleted: no session can mint a new access token. */
  sessionsRevoked: number;
  /** JWT_SECRET is set, so it (not the replaced database secret) signs access tokens. */
  externalJwtSecret: boolean;
  /** Stored only as hashes, never encrypted: not affected. */
  unaffected: { users: number; perDeviceMqttCredentials: number };
  /** Machine access is suspended until access recovery revokes these (H3a). */
  machineAccessSuspended: { credentials: number; grants: number };
  /** An unbound keyring left by an interrupted recovery was reused. */
  resumed: boolean;
}

function count(db: DatabaseType, sql: string): number {
  try {
    return (db.prepare(sql).get() as { n: number }).n;
  } catch {
    return 0; // table absent in this schema
  }
}

/**
 * Inside the recovery transaction, before commit: nothing encrypted may remain except
 * values sealed under the new keyring and decrypting at their own location. Anything
 * else would be an undecryptable secret left in place, so the transaction is refused.
 */
function assertNothingUndecryptable(db: DatabaseType, ring: Keyring, lookup: SecretFieldLookup): void {
  const inventory = collectSecretValues(db, lookup);
  for (const item of inventory.values) {
    const where = locationId(item.location);
    try {
      openSecret(item.value, (id) => keyById(ring, id), purposeOf(item.location), where);
    } catch {
      throw new SecretsUnavailableError(`Recovery left ${describeLocation(item.location)} holding a value the new keyring cannot open; nothing was changed`);
    }
  }
  const strayConnector = db.prepare(`SELECT id FROM connectors WHERE config LIKE '%${ENVELOPE_PREFIX}%' LIMIT 1`).get() as { id: string } | undefined;
  if (strayConnector) {
    throw new SecretsUnavailableError(`Connector ${strayConnector.id} still holds an encrypted value recovery could not identify (nested or malformed configuration). Nothing was changed. Delete or repair that connector, then run recover again.`);
  }
  const placeholders = SECRET_SETTINGS.map(() => "?").join(", ");
  const straySetting = db.prepare(`SELECT key FROM system_settings WHERE value LIKE '${ENVELOPE_PREFIX}%' AND key NOT IN (${placeholders}) LIMIT 1`).get(...SECRET_SETTINGS) as { key: string } | undefined;
  if (straySetting) throw new SecretsUnavailableError(`Setting ${straySetting.key} holds an encrypted value recovery does not manage; nothing was changed`);
}

function holdsBoundKeys(ring: Keyring, binding: SecretsBinding): boolean {
  return ring.installationId === binding.installationId && binding.keys.every((expected) => {
    const key = keyById(ring, expected.id);
    return key !== undefined && keyFingerprint(key) === expected.fingerprint;
  });
}

function readIfPresent(file: string): Keyring | null | "unreadable" {
  if (!fs.existsSync(file)) return null;
  try {
    return parseKeyring(fs.readFileSync(file, "utf8"));
  } catch {
    return "unreadable";
  }
}

// A prior copy may still make destructive recovery unnecessary.
// Check on every attempt, including after init or an interrupted recovery.
// A damaged file or a dangling link is still a directory entry to preserve.
function requireNoPreviousCopy(keyringFile: string, binding: SecretsBinding | null): void {
  const file = path.join(path.dirname(keyringFile), "keyring.prev.json");
  let entry: fs.Stats | undefined;
  try {
    entry = fs.lstatSync(file, { throwIfNoEntry: false });
  } catch {
    throw new SecretsUnavailableError(`Cannot check for keyring.prev.json beside ${keyringFile}. Check directory permissions before recovery.`);
  }
  if (!entry) return;
  const previous = entry.isFile() ? readIfPresent(file) : null;
  if (previous && previous !== "unreadable" && binding && holdsBoundKeys(previous, binding)) {
    throw new SecretsUnavailableError(`keyring.prev.json beside ${keyringFile} still holds every key this database needs. Verify that copy with aeolus-secrets verify --db <path> --keyring <path-to-previous-copy>. Preserve both files before restoring it.`);
  }
  throw new SecretsUnavailableError(`keyring.prev.json beside ${keyringFile} must be checked first. Preserve it in a separate secure location and check your backups before retrying recovery.`);
}

/**
 * Recover a database whose keyring is lost. The database must be opened exclusively.
 * Throws SecretsUnavailableError when recovery is not appropriate; then nothing changed.
 */
export function recoverLostKeyring(
  db: DatabaseType,
  keyringFile: string,
  lookup: SecretFieldLookup,
  options: { now?: number; env?: NodeJS.ProcessEnv; fault?: (point: RecoveryPoint) => void } = {},
): RecoveryReport {
  const now = options.now ?? Date.now();
  let binding: SecretsBinding | null;
  try {
    binding = readBinding(db);
  } catch {
    binding = null;
  }
  const hasEnvelopes = (db.prepare("SELECT 1 FROM system_settings WHERE value LIKE 'aeolus-enc:%' UNION ALL SELECT 1 FROM connectors WHERE config LIKE '%aeolus-enc:%' LIMIT 1").get()) !== undefined;
  if (!binding && !hasEnvelopes) {
    throw new SecretsUnavailableError("This database holds no encrypted secrets and no keyring binding, so there is nothing to recover. Start the backend normally.");
  }

  // The keyring must really be lost.
  const existing = readIfPresent(keyringFile);
  let resumed = false;
  let ring: Keyring;
  if (existing === "unreadable") {
    throw new SecretsUnavailableError(`A keyring file exists at ${keyringFile} but cannot be read. If it is damaged beyond repair, move it aside (keep a copy), then run recover again.`);
  }
  if (existing) {
    if (binding && holdsBoundKeys(existing, binding)) {
      throw new SecretsUnavailableError("The keyring is not lost: it holds every key this database is bound to. Run aeolus-secrets verify instead.");
    }
    if (existing.boundAt !== undefined) {
      throw new SecretsUnavailableError(`The keyring at ${keyringFile} (installation ${existing.installationId}) has been bound to a database but does not hold the keys this one needs. Recovery never replaces a keyring. Restore a keyring backup that holds them, or move this keyring aside (keep a copy) and run recover again.`);
    }
  }

  requireNoPreviousCopy(keyringFile, binding);
  if (existing) {
    ring = existing;
    resumed = true;
  } else {
    ring = generateKeyring(now);
    try {
      createKeyringExclusive(keyringFile, ring);
    } catch (error) {
      throw new SecretsUnavailableError(error instanceof KeyringError ? error.message : "The new keyring could not be created");
    }
    ring = loadKeyring(keyringFile);
  }
  options.fault?.("after-keyring-created");

  const key = activeKey(ring);
  const report: RecoveryReport = {
    installationId: ring.installationId,
    previousInstallationId: binding?.installationId ?? "unknown",
    destroyed: [],
    replaced: [],
    recovered: [],
    disabledConnectors: [],
    sessionsRevoked: 0,
    externalJwtSecret: Boolean((options.env ?? process.env).JWT_SECRET),
    unaffected: {
      users: count(db, "SELECT count(*) AS n FROM users"),
      perDeviceMqttCredentials: count(db, `SELECT count(*) AS n FROM mqtt_credentials WHERE username != '${BACKEND_MQTT_USERNAME}'`),
    },
    machineAccessSuspended: {
      credentials: count(db, `SELECT count(*) AS n FROM api_credentials WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > ${Math.trunc(now)})`),
      grants: count(db, "SELECT count(*) AS n FROM api_grants WHERE revoked_at IS NULL"),
    },
    resumed,
  };
  const transaction = db.transaction(() => {
    const upsert = db.prepare("INSERT INTO system_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value");
    const stored = (name: string) => (db.prepare("SELECT value FROM system_settings WHERE key = ?").get(name) as { value: string } | undefined)?.value;
    const sealSetting = (name: string, value: string) => sealSecret(value, key, "setting-secret", settingContext(name));

    // Every stored secret setting is undecryptable without its key: destroyed.
    for (const name of SECRET_SETTINGS) if (stored(name)) report.destroyed.push(settingContext(name));

    // Generated by Aeolus: replaced with new random values. The JWT secret is always
    // replaced (and every refresh token deleted), so no signing or refresh authority
    // from before the recovery survives in the database.
    upsert.run("jwt_secret", sealSetting("jwt_secret", randomBytes(32).toString("base64url")));
    report.replaced.push("jwt_secret");
    report.sessionsRevoked = db.prepare("DELETE FROM refresh_tokens").run().changes;
    const backend = randomBytes(24).toString("base64url");
    upsert.run("mqtt_backend_password", sealSetting("mqtt_backend_password", backend));
    db.prepare("UPDATE mqtt_credentials SET password_hash = ? WHERE username = ?").run(hashMosquittoPassword(backend), BACKEND_MQTT_USERNAME);
    report.replaced.push("mqtt_backend_password");
    if (stored("mqtt_shared_password")) {
      upsert.run("mqtt_shared_password", sealSetting("mqtt_shared_password", randomBytes(24).toString("base64url")));
      report.replaced.push("mqtt_shared_password");
    }

    // Supplied by people or other systems: cannot be regenerated. Destroyed: cleared,
    // and the connector disabled so it never runs with a missing or unusable key.
    const rows = db.prepare("SELECT id, connector_type, config FROM connectors ORDER BY id").all() as Array<{ id: string; connector_type: string; config: string }>;
    const update = db.prepare("UPDATE connectors SET config = ?, enabled = 0, updated_at = ? WHERE id = ?");
    for (const row of rows) {
      let config: Record<string, unknown>;
      try {
        const parsed: unknown = JSON.parse(row.config);
        if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) continue;
        config = parsed as Record<string, unknown>;
      } catch {
        continue;
      }
      // The type's password fields holding a value, and any other field holding an envelope.
      const secretFields = new Set(lookup(row.connector_type) ?? []);
      const cleared = Object.keys(config).filter((field) =>
        isEnvelope(config[field]) || (secretFields.has(field) && typeof config[field] === "string" && config[field] !== ""));
      if (cleared.length === 0) continue;
      for (const field of cleared) {
        config[field] = "";
        report.destroyed.push(connectorContext(row.id, field));
      }
      update.run(JSON.stringify(config), now, row.id);
      report.disabledConnectors.push({ id: row.id, type: row.connector_type, fields: cleared });
    }

    db.prepare("DELETE FROM system_settings WHERE key = ?").run(ROTATION_SETTING);
    suspendForKeyringRecovery(db, now);
    writeBinding(db, bindingFor(ring));
    upsert.run(RECOVERY_SETTING, JSON.stringify({
      version: 3,
      at: now,
      outcome: "destroyed-and-replaced",
      previousInstallationId: report.previousInstallationId,
      installationId: ring.installationId,
      destroyed: report.destroyed,
      replaced: report.replaced,
      recovered: report.recovered,
      disabledConnectors: report.disabledConnectors.map((item) => item.id),
      sessionsRevoked: report.sessionsRevoked,
      externalJwtSecret: report.externalJwtSecret,
      unaffected: report.unaffected,
      machineAccessSuspended: report.machineAccessSuspended,
    }));
    assertNothingUndecryptable(db, ring, lookup);
    options.fault?.("in-transaction");
    requireNoPreviousCopy(keyringFile, binding);
  });
  try {
    transaction();
  } catch (error) {
    // Refused (not crashed): the transaction rolled back, so a keyring created by this
    // call holds nothing anyone depends on. Remove it so a refusal changes nothing.
    if (!resumed && error instanceof SecretsUnavailableError) fs.rmSync(keyringFile, { force: true });
    throw error;
  }
  options.fault?.("after-commit");
  writeKeyringMetadata(keyringFile, { ...ring, boundAt: now });
  return report;
}
