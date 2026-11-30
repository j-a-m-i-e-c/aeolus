// src/secrets/credential-rotation.ts — replace stored credentials, offline (H2c).
//
// Separate from key rotation: key rotation re-encrypts the same values under a new
// root key; this replaces the values themselves. Each credential is its own choice:
//
//   jwt            new database JWT secret. Every access token stops verifying, and
//                  every refresh token is deleted, so every user signs in again.
//   mqtt-backend   new backend broker password and its `$7$` hash. (The backend also
//                  replaces it at every start.)
//   mqtt-shared    new shared broker password (shared_password mode only). Devices
//                  using it need the new value, shown to administrators in the dashboard.
//
// One transaction, the database opened exclusively with the backend stopped. The
// backend is the only writer of the broker password file: at its next start it
// rebuilds the file from these values and the broker reloads it. Until then the
// broker still accepts the old MQTT passwords, so a rotation is reported as pending
// activation, never as revocation. Refresh tokens are the exception: they are deleted
// in the transaction. Generated values are never returned, printed or logged.

import type { Database as DatabaseType } from "better-sqlite3";
import { randomBytes } from "node:crypto";
import { sealSecret, settingContext } from "./envelope.js";
import { SecretsUnavailableError } from "./errors.js";
import { activeKey, type Keyring } from "./keyring.js";
import { requireReadyState, rotationState } from "./key-rotation.js";
import type { SecretFieldLookup, SecretSettingKey } from "./secret-store.js";
import { hashMosquittoPassword } from "../mqtt/mosquitto-password-hash.js";

export const BACKEND_MQTT_USERNAME = "aeolus-backend";
const MQTT_PASSWORD_BYTES = 24;
const JWT_SECRET_BYTES = 32;

export type CredentialKind = "jwt" | "mqtt-backend" | "mqtt-shared";

/**
 * When a rotated credential takes effect. Nothing here is immediate revocation: the
 * backend is stopped, and the broker keeps its password file until the backend starts.
 *   pending-backend-start  the new value is stored; the old one stays valid (MQTT) or
 *                          stays unverifiable (JWT, nothing is running) until the next start
 *   not-enforced           the broker is in open mode and checks no password at all
 */
export type ActivationState = "pending-backend-start" | "not-enforced";

export interface CredentialRotationReport {
  rotated: CredentialKind[];
  /** Refresh tokens deleted by a JWT rotation. Deleted at once, in the same transaction. */
  sessionsRevoked: number;
  activation: Array<{ credential: CredentialKind; state: ActivationState }>;
  /** The persisted broker security level when the rotation ran. */
  mqttSecurityLevel: string;
}

function seal(ring: Keyring, key: SecretSettingKey, value: string): string {
  return sealSecret(value, activeKey(ring), "setting-secret", settingContext(key));
}

function setting(db: DatabaseType, key: string): string | null {
  const row = db.prepare("SELECT value FROM system_settings WHERE key = ?").get(key) as { value: string } | undefined;
  return row?.value ?? null;
}

function upsert(db: DatabaseType, key: string, value: string): void {
  db.prepare("INSERT INTO system_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

export function rotateCredentials(
  db: DatabaseType,
  ring: Keyring,
  lookup: SecretFieldLookup,
  kinds: readonly CredentialKind[],
  env: NodeJS.ProcessEnv = process.env,
): CredentialRotationReport {
  if (kinds.length === 0) throw new SecretsUnavailableError("Name at least one credential to rotate");
  const inventory = requireReadyState(db, ring, lookup);
  if (rotationState(db, ring, inventory).kind !== "idle") {
    throw new SecretsUnavailableError("A key rotation is incomplete. Run aeolus-secrets rotate (or start the backend) to finish it first.");
  }
  if (kinds.includes("jwt") && env.JWT_SECRET) {
    throw new SecretsUnavailableError("JWT_SECRET is set, so the database JWT secret is not used to sign tokens. Change JWT_SECRET in the deployment instead, then restart.");
  }
  if (kinds.includes("mqtt-shared") && setting(db, "mqtt_security_level") !== "shared_password") {
    throw new SecretsUnavailableError("The broker is not in shared_password mode, so there is no shared MQTT password to rotate");
  }

  const level = setting(db, "mqtt_security_level") ?? "open";
  const report: CredentialRotationReport = { rotated: [], sessionsRevoked: 0, activation: [], mqttSecurityLevel: level };
  db.transaction(() => {
    if (kinds.includes("jwt")) {
      upsert(db, "jwt_secret", seal(ring, "jwt_secret", randomBytes(JWT_SECRET_BYTES).toString("base64url")));
      report.sessionsRevoked = db.prepare("DELETE FROM refresh_tokens").run().changes;
      report.rotated.push("jwt");
    }
    if (kinds.includes("mqtt-backend")) {
      const password = randomBytes(MQTT_PASSWORD_BYTES).toString("base64url");
      upsert(db, "mqtt_backend_password", seal(ring, "mqtt_backend_password", password));
      db.prepare("UPDATE mqtt_credentials SET password_hash = ? WHERE username = ?").run(hashMosquittoPassword(password), BACKEND_MQTT_USERNAME);
      report.rotated.push("mqtt-backend");
    }
    if (kinds.includes("mqtt-shared")) {
      upsert(db, "mqtt_shared_password", seal(ring, "mqtt_shared_password", randomBytes(MQTT_PASSWORD_BYTES).toString("base64url")));
      report.rotated.push("mqtt-shared");
    }
  })();
  report.activation = report.rotated.map((credential) => ({
    credential,
    state: credential === "mqtt-backend" && level === "open" ? "not-enforced" : "pending-backend-start",
  }));
  return report;
}
