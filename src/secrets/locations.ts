// src/secrets/locations.ts — where secrets are stored, read without decrypting (H2b).
//
// Shared by the startup decision, the migration and `aeolus-secrets verify`, so the
// three agree on what a secret location is: the SECRET_SETTINGS rows, and each
// password field (by schema) of each connector instance of a registered type.

import type { Database as DatabaseType } from "better-sqlite3";
import { connectorContext, ENVELOPE_PREFIX, isEnvelope, settingContext, type SecretPurpose } from "./envelope.js";
import { SecretsUnavailableError } from "./errors.js";
import { isStoredSecretValue, SECRET_SETTINGS, type SecretFieldLookup, type SecretSettingKey } from "./secret-store.js";

export type SecretLocation =
  | { kind: "setting"; key: SecretSettingKey }
  | { kind: "connector"; instanceId: string; connectorType: string; field: string };

export interface LocatedValue {
  location: SecretLocation;
  value: string;
}

export interface SecretInventory {
  /** Every non-empty stored value in a secret location: envelopes and plaintext. */
  values: LocatedValue[];
  /** Connector instances whose type is not registered: their fields cannot be classified. */
  unknownTypes: Array<{ instanceId: string; connectorType: string }>;
  /** Envelope-looking strings in the config of a connector of an unknown type. */
  unknownTypeEnvelopes: string[];
  /** Connector rows whose config is not a JSON object; they are skipped everywhere. */
  malformedConnectors: string[];
}

export function describeLocation(location: SecretLocation): string {
  return location.kind === "setting" ? `setting ${location.key}` : `connector ${location.instanceId} field ${location.field}`;
}

/** A stable identity for a location (used as the side-table key during migration). */
export function locationId(location: SecretLocation): string {
  return location.kind === "setting" ? settingContext(location.key) : connectorContext(location.instanceId, location.field);
}

export function purposeOf(location: SecretLocation): SecretPurpose {
  return location.kind === "setting" ? "setting-secret" : "connector-secret";
}

function parseConfig(text: string): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && !Array.isArray(value) ? (value as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Read every secret location. Read-only; works on a read-only connection. */
export function collectSecretValues(db: DatabaseType, lookup: SecretFieldLookup): SecretInventory {
  const inventory: SecretInventory = { values: [], unknownTypes: [], unknownTypeEnvelopes: [], malformedConnectors: [] };
  const hasTable = (name: string) => Boolean(db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name));
  if (!hasTable("system_settings") || !hasTable("connectors")) {
    throw new SecretsUnavailableError("This database has no system_settings or connectors table; it is not an Aeolus database, or its schema has not been created");
  }
  const setting = db.prepare("SELECT value FROM system_settings WHERE key = ?");
  for (const key of SECRET_SETTINGS) {
    const row = setting.get(key) as { value: unknown } | undefined;
    if (row && isStoredSecretValue(row.value)) inventory.values.push({ location: { kind: "setting", key }, value: row.value });
  }
  const rows = db.prepare("SELECT id, connector_type, config FROM connectors ORDER BY id").all() as Array<{ id: string; connector_type: string; config: string }>;
  for (const row of rows) {
    const config = parseConfig(row.config);
    if (!config) {
      inventory.malformedConnectors.push(row.id);
      continue;
    }
    const fields = lookup(row.connector_type);
    if (!fields) {
      inventory.unknownTypes.push({ instanceId: row.id, connectorType: row.connector_type });
      for (const value of Object.values(config)) if (isEnvelope(value)) inventory.unknownTypeEnvelopes.push(value);
      continue;
    }
    for (const field of fields) {
      const value = config[field];
      if (isStoredSecretValue(value)) {
        inventory.values.push({ location: { kind: "connector", instanceId: row.id, connectorType: row.connector_type, field }, value });
      }
    }
  }
  return inventory;
}

/** An encrypted value found outside the recognised secret locations. */
export interface UnrecognisedEnvelope {
  /** Where it was found, for messages: never the value. */
  where: string;
  /** Key ids it names. */
  keyIds: string[];
  /** Some occurrence did not name a readable key id, so its key usage is unknown. */
  unreadable: boolean;
}

const ENVELOPE_KEY = new RegExp(`${ENVELOPE_PREFIX}v1:([A-Za-z0-9_-]{1,32}):`, "y");

function unrecognised(where: string, text: string): UnrecognisedEnvelope {
  const keyIds = new Set<string>();
  let unreadable = false;
  for (let at = text.indexOf(ENVELOPE_PREFIX); at >= 0; at = text.indexOf(ENVELOPE_PREFIX, at + 1)) {
    ENVELOPE_KEY.lastIndex = at;
    const match = ENVELOPE_KEY.exec(text);
    if (match) keyIds.add(match[1]!);
    else unreadable = true;
  }
  return { where, keyIds: [...keyIds].sort(), unreadable };
}

/**
 * Every encrypted value that is not in a recognised secret location: a setting other than
 * SECRET_SETTINGS, a connector field that is not one of its type's password fields
 * (including nested values and every field of an unregistered type), and a connector
 * configuration that is not a JSON object. Conservative: any string containing the
 * envelope prefix counts. Read-only.
 */
export function findUnrecognisedEnvelopes(db: DatabaseType, lookup: SecretFieldLookup): UnrecognisedEnvelope[] {
  const found: UnrecognisedEnvelope[] = [];
  const secret = new Set<string>(SECRET_SETTINGS);
  const settings = db.prepare("SELECT key, value FROM system_settings WHERE instr(value, ?) > 0").all(ENVELOPE_PREFIX) as Array<{ key: string; value: string }>;
  for (const row of settings) if (!secret.has(row.key)) found.push(unrecognised(`setting ${row.key}`, row.value));
  const rows = db.prepare("SELECT id, connector_type, config FROM connectors WHERE instr(config, ?) > 0 ORDER BY id").all(ENVELOPE_PREFIX) as Array<{ id: string; connector_type: string; config: string }>;
  for (const row of rows) {
    const config = parseConfig(row.config);
    if (!config) {
      found.push(unrecognised(`connector ${row.id} (unreadable configuration)`, row.config));
      continue;
    }
    const passwordFields = new Set(lookup(row.connector_type) ?? []);
    const walk = (value: unknown, path: string, topLevelField: string | null): void => {
      if (typeof value === "string") {
        const recognised = topLevelField !== null && passwordFields.has(topLevelField) && isEnvelope(value);
        if (value.includes(ENVELOPE_PREFIX) && !recognised) found.push(unrecognised(`connector ${row.id} field ${path}`, value));
      } else if (Array.isArray(value)) {
        value.forEach((item, index) => walk(item, `${path}[${index}]`, null));
      } else if (typeof value === "object" && value !== null) {
        for (const [key, item] of Object.entries(value)) walk(item, `${path}.${key}`, null);
      }
    };
    for (const [field, value] of Object.entries(config)) walk(value, field, field);
  }
  return found;
}

const KEY_ID_IN_ENVELOPE = new RegExp(`^${ENVELOPE_PREFIX}[^:]+:([A-Za-z0-9_-]{1,32}):`);

/** Envelopes in secret locations (and in unknown connector types), with the key ids they name. */
export function summariseEnvelopes(inventory: SecretInventory): { count: number; keyIds: string[] } {
  const ids = new Set<string>();
  let count = 0;
  const add = (value: string) => {
    count += 1;
    const match = KEY_ID_IN_ENVELOPE.exec(value);
    if (match) ids.add(match[1]!);
  };
  for (const { value } of inventory.values) if (isEnvelope(value)) add(value);
  for (const value of inventory.unknownTypeEnvelopes) add(value);
  return { count, keyIds: [...ids].sort() };
}
