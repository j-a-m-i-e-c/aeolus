// src/secrets/key-rotation.ts — root key rotation and pruning (H2c).
//
// Rotation, run offline (the database opened exclusively, the backend stopped):
//
//   R1  add a new key to the keyring as `pending` (atomic replace). A pending key
//       decrypts but never encrypts.
//   R2  one database transaction: re-encrypt every envelope under the pending key,
//       verify each new envelope decrypts to the same value under that key alone,
//       record the pending key in the database binding, and write the rotation
//       marker (secrets_rotation). Atomic: either all of it or none of it.
//   R3  mark the pending key `active` and the old one `retired` (atomic replace).
//   R4  delete the rotation marker.
//
// Recovery (startup and `rotate` both use rotationState):
//   - pending key, no marker: R2 never committed. No envelope may use the pending key.
//     Startup carries on with the old key; `rotate` resumes at R2.
//   - pending key and a marker naming it: R2 committed. R3 runs only after every
//     envelope is verified to be under the pending key and to decrypt with it, and the
//     binding is checked to hold it.
//   - no pending key, marker naming the active key: R3 done; only R4 remains.
//   Anything else (several pending keys, a marker naming another key, envelopes under
//   a pending key without a marker) fails closed: the keyring and database do not
//   belong together, and nothing is guessed.
//
// Pruning removes retired keys no envelope uses, in the same spirit: the binding is
// updated first (one transaction that re-checks no envelope uses them), then the
// keyring, then keyring.prev.json. Never part of rotation.
//
// Encrypted values outside the recognised secret locations (a non-password connector
// field, a nested value, an unregistered connector type, an unreadable connector
// configuration, an unexpected setting) cannot be re-encrypted, so rotation refuses
// while any exists. Pruning keeps every key they name, and refuses when one names no
// readable key id.
//
// Pruning also keeps, even with --force, every key that signs a retained segment of the
// machine-access journal (H3a), live or archived, and refuses when the live journal
// cannot be verified or an archived one cannot be read.

import type { Database as DatabaseType } from "better-sqlite3";
import { randomBytes, timingSafeEqual } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { bindingFor, decideBootstrap, readBinding, writeBinding } from "./binding.js";
import { isEnvelope, openSecret, parseEnvelope, sealSecret, type RootKey } from "./envelope.js";
import { SecretsUnavailableError } from "./errors.js";
import {
  activeKey, keyById, keyFingerprint, KeyringError, loadKeyring, newKeyId, parseKeyring, replaceKeyringAtomic,
  replacePreviousCopy, type Keyring, type KeyringKey, type KeyringReplacePoint,
} from "./keyring.js";
import { collectSecretValues, describeLocation, findUnrecognisedEnvelopes, locationId, purposeOf, summariseEnvelopes, type LocatedValue, type SecretInventory } from "./locations.js";
import { readMarker } from "./migration.js";
import { journalKeyUsage, JournalKeyUsageError } from "../access/journal.js";
import type { SecretFieldLookup } from "./secret-store.js";

export const ROTATION_SETTING = "secrets_rotation";
export const DEFAULT_RETENTION_DAYS = 400;
const DAY_MS = 24 * 60 * 60 * 1000;

export interface RotationMarker {
  version: 1;
  state: "reencrypted";
  fromKeyId: string;
  toKeyId: string;
  envelopes: number;
  at: number;
}

/** Crash points for tests. A hook may throw, or kill the process, to stop there. */
export type RotationPoint =
  | "after-r1" | "r2-partial" | "r2-before-commit" | "after-r2"
  | `r3-${KeyringReplacePoint}` | "after-r3" | "after-r4";
export type PrunePoint = "p1-before-commit" | "after-p1" | `p2-${KeyringReplacePoint}` | "after-p2";

// ─── Shared checks ──────────────────────────────────────────────────────────

const unavailable = (message: string) => new SecretsUnavailableError(message);

/** Load the keyring for an offline operation, turning keyring errors into a refusal. */
export function loadKeyringForOperation(file: string): Keyring {
  try {
    return loadKeyring(file);
  } catch (error) {
    if (error instanceof KeyringError) throw unavailable(error.message);
    throw error;
  }
}

export function readRotationMarker(db: DatabaseType): RotationMarker | null {
  const row = db.prepare("SELECT value FROM system_settings WHERE key = ?").get(ROTATION_SETTING) as { value: string } | undefined;
  if (!row) return null;
  let value: unknown;
  try {
    value = JSON.parse(row.value);
  } catch {
    throw unavailable("The key rotation marker is not valid JSON; refusing to guess the state of the rotation");
  }
  const marker = value as Partial<RotationMarker>;
  if (marker?.version !== 1 || marker.state !== "reencrypted" || typeof marker.fromKeyId !== "string" || typeof marker.toKeyId !== "string"
    || typeof marker.envelopes !== "number" || typeof marker.at !== "number") {
    throw unavailable("The key rotation marker is malformed; refusing to guess the state of the rotation");
  }
  return marker as RotationMarker;
}

function writeRotationMarker(db: DatabaseType, marker: RotationMarker): void {
  db.prepare("INSERT INTO system_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
    .run(ROTATION_SETTING, JSON.stringify(marker));
}

function clearRotationMarker(db: DatabaseType): void {
  db.prepare("DELETE FROM system_settings WHERE key = ?").run(ROTATION_SETTING);
}

const keyIdOf = (value: string): string => parseEnvelope(value).keyId;

function openAt(item: LocatedValue, keyFor: (id: string) => RootKey | undefined): string {
  return openSecret(item.value, keyFor, purposeOf(item.location), locationId(item.location));
}

function sameSecret(a: string, b: string): boolean {
  const left = Buffer.from(a, "utf8");
  const right = Buffer.from(b, "utf8");
  return left.length === right.length && timingSafeEqual(left, right);
}

/**
 * The database is bound to this keyring, fully encrypted and readable: the state every
 * offline operation starts from. Returns the inventory of secret locations.
 */
export function requireReadyState(db: DatabaseType, ring: Keyring, lookup: SecretFieldLookup): SecretInventory {
  let binding;
  try {
    binding = readBinding(db);
  } catch (error) {
    throw unavailable((error as Error).message);
  }
  const marker = readMarker(db);
  const inventory = collectSecretValues(db, lookup);
  const decision = decideBootstrap(binding, summariseEnvelopes(inventory), ring);
  if (decision.action === "refuse") throw unavailable(decision.reason);
  if (decision.action !== "ready") {
    throw unavailable("This database is not bound to the keyring yet. Start the backend once (or run aeolus-secrets migrate) first.");
  }
  if (marker?.state === "shadow") throw unavailable("A secrets migration is incomplete. Start the backend once (or run aeolus-secrets migrate) to finish it first.");
  const plaintext = inventory.values.filter((item) => !isEnvelope(item.value));
  if (plaintext.length > 0) {
    throw unavailable(`${plaintext.length} secret location(s) hold plaintext (${plaintext.map((item) => describeLocation(item.location)).join(", ")}). Run aeolus-secrets migrate first.`);
  }
  return inventory;
}

/**
 * Refuse when an encrypted value sits outside the recognised secret locations: it cannot
 * be classified, so it cannot be re-encrypted safely. Used by rotation and credential
 * rotation; pruning instead keeps every key such a value names (see pruneKeys).
 */
export function refuseUnrecognisedEnvelopes(db: DatabaseType, lookup: SecretFieldLookup, operation: string): void {
  const found = findUnrecognisedEnvelopes(db, lookup);
  if (found.length === 0) return;
  throw unavailable(`${found.length} encrypted value(s) are outside the recognised secret locations (${found.map((item) => item.where).join("; ")}), so ${operation} cannot handle them safely. Nothing was changed. Remove or repair them (for example, remove a connector of an unregistered type or re-enter the connector's credential), then run aeolus-secrets verify.`);
}

/** Every envelope is under `key` and decrypts with it alone; otherwise refuse, naming locations. */
function verifyAllUnder(inventory: SecretInventory, key: RootKey, context: string): void {
  const bad: string[] = [];
  for (const item of inventory.values) {
    if (!isEnvelope(item.value)) {
      bad.push(`${describeLocation(item.location)} (plaintext)`);
      continue;
    }
    try {
      if (keyIdOf(item.value) !== key.id) {
        bad.push(`${describeLocation(item.location)} (under key ${keyIdOf(item.value)})`);
        continue;
      }
      openAt(item, (id) => (id === key.id ? key : undefined));
    } catch {
      bad.push(`${describeLocation(item.location)} (does not decrypt)`);
    }
  }
  // Rotation refuses connectors of unregistered types, so none was re-encrypted.
  if (inventory.unknownTypeEnvelopes.length > 0) bad.push(`${inventory.unknownTypeEnvelopes.length} value(s) in connectors of unregistered types`);
  if (bad.length > 0) {
    throw unavailable(`${context}, but ${bad.length} secret(s) are not verified under key ${key.id}: ${bad.join(", ")}. The key was not promoted. Restore the keyring and database backups made together, then run aeolus-secrets verify.`);
  }
}

// ─── Rotation state ─────────────────────────────────────────────────────────

export type RotationState =
  | { kind: "idle" }
  | { kind: "pending-unused"; pendingKeyId: string }
  | { kind: "reencrypted"; pendingKeyId: string; fromKeyId: string }
  | { kind: "promoted"; activeKeyId: string; fromKeyId: string };

/** Classify an interrupted rotation from the keyring and the database. Fails closed on anything inconsistent. */
export function rotationState(db: DatabaseType, ring: Keyring, inventory: SecretInventory): RotationState {
  const marker = readRotationMarker(db);
  const pending = ring.keys.filter((key) => key.status === "pending");
  if (pending.length > 1) {
    throw unavailable(`The keyring holds ${pending.length} pending keys (${pending.map((key) => key.id).join(", ")}); only one rotation can be in progress. Restore a keyring backup.`);
  }
  const active = activeKey(ring);
  const entry = pending[0];
  if (entry) {
    const pendingKey = keyById(ring, entry.id)!;
    if (marker) {
      if (marker.toKeyId !== entry.id) {
        throw unavailable(`The database records a rotation to key ${marker.toKeyId}, but the keyring's pending key is ${entry.id}. The keyring and database do not belong together; restore the keyring backup made with this database.`);
      }
      verifyAllUnder(inventory, pendingKey, `The re-encryption under pending key ${entry.id} committed`);
      const bound = readBinding(db)?.keys.find((key) => key.id === entry.id);
      if (!bound || bound.fingerprint !== keyFingerprint(pendingKey)) {
        throw unavailable(`The database records a finished re-encryption under key ${entry.id}, but its binding does not hold that key. The key was not promoted; restore matching keyring and database backups.`);
      }
      return { kind: "reencrypted", pendingKeyId: entry.id, fromKeyId: marker.fromKeyId };
    }
    const using = inventory.values.filter((item) => isEnvelope(item.value) && keyIdOf(item.value) === entry.id).length;
    if (using > 0) {
      throw unavailable(`${using} secret(s) are encrypted under the pending key ${entry.id}, but the database records no finished re-encryption. Refusing to guess; restore matching keyring and database backups.`);
    }
    return { kind: "pending-unused", pendingKeyId: entry.id };
  }
  if (marker) {
    if (marker.toKeyId === active.id) return { kind: "promoted", activeKeyId: active.id, fromKeyId: marker.fromKeyId };
    throw unavailable(`The database records a rotation to key ${marker.toKeyId}, which is not the keyring's active key (${active.id}). An older keyring may have been restored; restore the keyring backup made after the rotation.`);
  }
  return { kind: "idle" };
}

/** Pending → active, active → retired. */
function promote(ring: Keyring, pendingKeyId: string, now: number): Keyring {
  return {
    ...ring,
    keys: ring.keys.map((key): KeyringKey => {
      if (key.id === pendingKeyId) return { ...key, status: "active", activatedAt: now };
      if (key.status === "active") return { ...key, status: "retired", retiredAt: now };
      return key;
    }),
  };
}

// ─── Rotation ───────────────────────────────────────────────────────────────

export interface RotationOptions {
  lookup: SecretFieldLookup;
  now?: number;
  fault?: (point: RotationPoint) => void;
}

export interface RotationReport {
  outcome: "rotated" | "resumed";
  fromKeyId: string;
  toKeyId: string;
  reencrypted: number;
}

/** R2: one transaction. Re-encrypts, verifies, binds the pending key and writes the marker. */
function reencrypt(db: DatabaseType, ring: Keyring, pending: RootKey, lookup: SecretFieldLookup, now: number, fault?: (point: RotationPoint) => void): number {
  const keyFor = (id: string) => keyById(ring, id);
  const fromKeyId = activeKey(ring).id;
  let count = 0;
  db.transaction(() => {
    const inventory = collectSecretValues(db, lookup);
    const plaintext = new Map<string, string>();
    const updateSetting = db.prepare("UPDATE system_settings SET value = ? WHERE key = ?");
    const readConfig = db.prepare("SELECT config FROM connectors WHERE id = ?");
    const configs = new Map<string, Record<string, unknown>>();
    for (const item of inventory.values) {
      const value = openAt(item, keyFor);
      const where = locationId(item.location);
      plaintext.set(where, value);
      const sealed = sealSecret(value, pending, purposeOf(item.location), where);
      if (item.location.kind === "setting") {
        updateSetting.run(sealed, item.location.key);
      } else {
        let config = configs.get(item.location.instanceId);
        if (!config) {
          const row = readConfig.get(item.location.instanceId) as { config: string };
          config = JSON.parse(row.config) as Record<string, unknown>;
          configs.set(item.location.instanceId, config);
        }
        config[item.location.field] = sealed;
      }
      count += 1;
      if (count === 1) fault?.("r2-partial");
    }
    const updateConnector = db.prepare("UPDATE connectors SET config = ? WHERE id = ?");
    for (const [instanceId, config] of configs) updateConnector.run(JSON.stringify(config), instanceId);

    // Verify before committing: the same locations, each under the pending key alone,
    // each decrypting to exactly the value it held.
    const after = collectSecretValues(db, lookup);
    if (after.values.length !== inventory.values.length) throw unavailable("The re-encryption changed the number of stored secrets; it was rolled back");
    for (const item of after.values) {
      const where = locationId(item.location);
      const expected = plaintext.get(where);
      const value = isEnvelope(item.value) && keyIdOf(item.value) === pending.id ? openAt(item, (id) => (id === pending.id ? pending : undefined)) : null;
      if (expected === undefined || value === null || !sameSecret(value, expected)) {
        throw unavailable(`Verification of the re-encrypted ${describeLocation(item.location)} failed; the re-encryption was rolled back`);
      }
    }
    writeBinding(db, bindingFor(ring));
    writeRotationMarker(db, { version: 1, state: "reencrypted", fromKeyId, toKeyId: pending.id, envelopes: count, at: now });
    fault?.("r2-before-commit");
  })();
  return count;
}

function finish(db: DatabaseType, keyringFile: string, ring: Keyring, pendingKeyId: string, now: number, fault?: (point: RotationPoint) => void): Keyring {
  const promoted = promote(ring, pendingKeyId, now);
  replaceKeyringAtomic(keyringFile, promoted, (point) => fault?.(`r3-${point}`));
  fault?.("after-r3");
  clearRotationMarker(db);
  fault?.("after-r4");
  return promoted;
}

/**
 * Rotate the root key, or finish an interrupted rotation. The database must be opened
 * exclusively (see offline.ts). Throws SecretsUnavailableError when the state is not safe.
 */
export function rotateKey(db: DatabaseType, keyringFile: string, options: RotationOptions): RotationReport {
  const now = options.now ?? Date.now();
  const { fault, lookup } = options;
  let ring = loadKeyringForOperation(keyringFile);
  const inventory = requireReadyState(db, ring, lookup);
  refuseUnrecognisedEnvelopes(db, lookup, "key rotation");
  const state = rotationState(db, ring, inventory);

  if (state.kind === "reencrypted") {
    finish(db, keyringFile, ring, state.pendingKeyId, now, fault);
    return { outcome: "resumed", fromKeyId: state.fromKeyId, toKeyId: state.pendingKeyId, reencrypted: 0 };
  }
  if (state.kind === "promoted") {
    clearRotationMarker(db);
    fault?.("after-r4");
    return { outcome: "resumed", fromKeyId: state.fromKeyId, toKeyId: state.activeKeyId, reencrypted: 0 };
  }

  const fromKeyId = activeKey(ring).id;
  let pendingKeyId: string;
  let outcome: RotationReport["outcome"] = "rotated";
  if (state.kind === "pending-unused") {
    pendingKeyId = state.pendingKeyId;
    outcome = "resumed";
  } else {
    let id = newKeyId(now);
    while (ring.keys.some((key) => key.id === id)) id = newKeyId(now);
    pendingKeyId = id;
    ring = {
      ...ring,
      keys: [...ring.keys, { id, key: randomBytes(32).toString("base64"), status: "pending", createdAt: now, activatedAt: null, retiredAt: null }],
    };
    replaceKeyringAtomic(keyringFile, ring);
    fault?.("after-r1");
  }
  const reencrypted = reencrypt(db, ring, keyById(ring, pendingKeyId)!, lookup, now, fault);
  fault?.("after-r2");
  finish(db, keyringFile, ring, pendingKeyId, now, fault);
  return { outcome, fromKeyId, toKeyId: pendingKeyId, reencrypted };
}

export type StartupRotation =
  | { action: "none" }
  | { action: "pending-unused"; pendingKeyId: string }
  | { action: "completed"; fromKeyId: string; toKeyId: string };

/**
 * At startup, after the bootstrap decision: finish a rotation whose re-encryption
 * committed (verified first), or report a pending key that was never used. Returns
 * the keyring to use from now on.
 */
export function resumeRotationAtStartup(
  db: DatabaseType,
  keyringFile: string,
  ring: Keyring,
  lookup: SecretFieldLookup,
  options: { now?: number; fault?: (point: RotationPoint) => void } = {},
): { keyring: Keyring; rotation: StartupRotation } {
  const state = rotationState(db, ring, collectSecretValues(db, lookup));
  const now = options.now ?? Date.now();
  switch (state.kind) {
    case "idle":
      return { keyring: ring, rotation: { action: "none" } };
    case "pending-unused":
      return { keyring: ring, rotation: { action: "pending-unused", pendingKeyId: state.pendingKeyId } };
    case "reencrypted":
      try {
        return {
          keyring: finish(db, keyringFile, ring, state.pendingKeyId, now, options.fault),
          rotation: { action: "completed", fromKeyId: state.fromKeyId, toKeyId: state.pendingKeyId },
        };
      } catch (error) {
        if (error instanceof SecretsUnavailableError) throw error;
        throw unavailable(`An interrupted key rotation could not be completed (${error instanceof Error ? error.message : "error"}). The keyring must be writable by the backend.`);
      }
    default:
      clearRotationMarker(db);
      return { keyring: ring, rotation: { action: "completed", fromKeyId: state.fromKeyId, toKeyId: state.activeKeyId } };
  }
}

// ─── Pruning ────────────────────────────────────────────────────────────────

export interface PruneOptions {
  lookup: SecretFieldLookup;
  retentionDays: number;
  /** Ignore the retention period. Keys still in use are never pruned. */
  force?: boolean;
  /** Actually remove keys. Without it, report only. */
  apply?: boolean;
  now?: number;
  fault?: (point: PrunePoint) => void;
}

export interface PruneDecision {
  id: string;
  status: KeyringKey["status"];
  prune: boolean;
  reason: string;
}

export interface PruneReport {
  applied: boolean;
  decisions: PruneDecision[];
  pruned: string[];
  /** keyring.prev.json was overwritten so it no longer holds removed keys. */
  previousCopyReplaced: boolean;
}

function decide(ring: Keyring, usage: KeyUsage, options: PruneOptions, now: number): PruneDecision[] {
  return ring.keys.map((key) => {
    const base = { id: key.id, status: key.status };
    if (key.status !== "retired") return { ...base, prune: false, reason: `${key.status} key` };
    const count = usage.secrets.get(key.id) ?? 0;
    if (count > 0) return { ...base, prune: false, reason: `still used by ${count} stored secret(s)` };
    const elsewhere = usage.unrecognised.get(key.id);
    if (elsewhere) return { ...base, prune: false, reason: `still used by an encrypted value outside the recognised secret locations (${elsewhere.join("; ")})` };
    const journal = usage.journal.get(key.id);
    if (journal) return { ...base, prune: false, reason: `signs retained machine-access journal records (${journal.join("; ")}); never pruned` };
    const age = now - (key.retiredAt ?? now);
    if (!options.force && age < options.retentionDays * DAY_MS) {
      return { ...base, prune: false, reason: `retired ${Math.floor(age / DAY_MS)} day(s) ago; the retention period is ${options.retentionDays} days (--force ignores it)` };
    }
    return { ...base, prune: true, reason: "retired and unused" };
  });
}

interface KeyUsage {
  /** Key id → stored secrets (recognised locations) encrypted under it. */
  secrets: Map<string, number>;
  /** Key id → unrecognised encrypted values that name it. Such a key is never pruned. */
  unrecognised: Map<string, string[]>;
  /** Key id → retained machine-access journal segments it signs (H3a). Never pruned, even with --force. */
  journal: Map<string, string[]>;
}

/**
 * Which keys stored values use, from the recognised locations and from every encrypted
 * value outside them. Refuses when an unrecognised value names no readable key id: then
 * usage cannot be established, and no key may be removed.
 */
function keyUsage(db: DatabaseType, inventory: SecretInventory, lookup: SecretFieldLookup, keyringFile: string, ring: Keyring): KeyUsage {
  let journal: Map<string, string[]>;
  try {
    journal = journalKeyUsage(path.dirname(keyringFile), ring);
  } catch (error) {
    if (error instanceof JournalKeyUsageError) throw unavailable(error.message);
    throw unavailable(`The machine-access journal cannot be read (${(error as Error).message}), so the keys it uses cannot be established. Nothing was removed.`);
  }
  const usage: KeyUsage = { secrets: new Map(), unrecognised: new Map(), journal };
  for (const item of inventory.values) {
    if (!isEnvelope(item.value)) continue;
    const id = keyIdOf(item.value);
    usage.secrets.set(id, (usage.secrets.get(id) ?? 0) + 1);
  }
  const found = findUnrecognisedEnvelopes(db, lookup);
  const unreadable = found.filter((item) => item.unreadable).map((item) => item.where);
  if (unreadable.length > 0) {
    throw unavailable(`Encrypted value(s) outside the recognised secret locations do not name a readable key (${unreadable.join("; ")}), so which keys are still used cannot be established. Nothing was removed. Repair or remove them, then prune again.`);
  }
  for (const item of found) {
    for (const id of item.keyIds) usage.unrecognised.set(id, [...(usage.unrecognised.get(id) ?? []), item.where]);
  }
  return usage;
}

const inUse = (usage: KeyUsage, id: string): boolean => (usage.secrets.get(id) ?? 0) > 0 || usage.unrecognised.has(id) || usage.journal.has(id);

function previousHoldsOtherKeys(keyringFile: string, ring: Keyring): boolean {
  const previous = path.join(path.dirname(keyringFile), "keyring.prev.json");
  if (!fs.existsSync(previous)) return false;
  try {
    const old = parseKeyring(fs.readFileSync(previous, "utf8"));
    return old.keys.some((key) => !ring.keys.some((kept) => kept.id === key.id));
  } catch {
    return true;
  }
}

/** Remove retired keys that no stored secret uses. Database opened exclusively. */
export function pruneKeys(db: DatabaseType, keyringFile: string, options: PruneOptions): PruneReport {
  const now = options.now ?? Date.now();
  const ring = loadKeyringForOperation(keyringFile);
  const inventory = requireReadyState(db, ring, options.lookup);
  if (rotationState(db, ring, inventory).kind !== "idle") {
    throw unavailable("A key rotation is incomplete. Run aeolus-secrets rotate (or start the backend) to finish it before pruning.");
  }
  const decisions = decide(ring, keyUsage(db, inventory, options.lookup, keyringFile, ring), options, now);
  const pruned = decisions.filter((decision) => decision.prune).map((decision) => decision.id);
  const report: PruneReport = { applied: false, decisions, pruned: [], previousCopyReplaced: false };
  if (!options.apply) return report;
  report.applied = true;

  const remaining: Keyring = { ...ring, keys: ring.keys.filter((key) => !pruned.includes(key.id)) };
  if (pruned.length > 0) {
    // P1: the binding stops naming the keys, re-checked inside the transaction.
    db.transaction(() => {
      const usedNow = keyUsage(db, collectSecretValues(db, options.lookup), options.lookup, keyringFile, ring);
      const stillUsed = pruned.filter((id) => inUse(usedNow, id));
      if (stillUsed.length > 0) throw unavailable(`Key(s) ${stillUsed.join(", ")} became used during pruning; nothing was removed`);
      writeBinding(db, bindingFor(remaining));
      options.fault?.("p1-before-commit");
    })();
    options.fault?.("after-p1");
    // P2: the keyring.
    replaceKeyringAtomic(keyringFile, remaining, (point) => options.fault?.(`p2-${point}`));
    options.fault?.("after-p2");
    report.pruned = pruned;
  }
  // P3: keyring.prev.json, which the replace just filled with the removed keys.
  if (previousHoldsOtherKeys(keyringFile, remaining)) {
    replacePreviousCopy(keyringFile, remaining);
    report.previousCopyReplaced = true;
  }
  return report;
}
