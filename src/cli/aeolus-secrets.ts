// src/cli/aeolus-secrets.ts — keyring and stored-secret administration (H2a, H2b).
//
//   aeolus-secrets init                      create the keyring if none exists
//   aeolus-secrets verify --db <path>        check a database (read-only) against the keyring
//   aeolus-secrets backup --out <file>       write a passphrase-protected keyring backup
//   aeolus-secrets restore --in <file>       recreate a missing keyring from a backup
//   aeolus-secrets migrate --db <path>       encrypt a database's secrets offline (backend stopped);
//                                            --reencrypt-plaintext accepts plaintext found after
//                                            encryption (a deliberate restore or edit)
//   aeolus-secrets adopt --db <path>         bind a database that has no binding (a restored
//                                            older backup) to the existing, already-bound keyring
//
// H2c, all offline (the database is opened exclusively, so they refuse while the backend runs):
//   aeolus-secrets rotate --db <path>        new root key; re-encrypt every secret under it;
//                                            also finishes an interrupted rotation
//   aeolus-secrets prune --db <path>         report which retired keys could be removed;
//                                            --confirm-unrecoverable-backups removes them
//   aeolus-secrets rotate-credentials --db <path> --jwt | --mqtt-backend | --mqtt-shared
//                                            replace stored credentials (never printed)
//   aeolus-secrets recover --db <path> --discard-undecryptable
//                                            the keyring is truly lost: new keyring, new
//                                            generated credentials, connectors disabled;
//                                            machine access stays suspended (below)
//
// H3a machine access, offline too. Each first verifies the access journal as a backend start
// would (finishing an interrupted change, re-applying revocations a restored database missed):
//   aeolus-secrets access-status --db <path> whether Project API access is suspended, and why
//   aeolus-secrets access-recovery --db <path> [--discard-untrusted-journal] [--force]
//                                            revoke every Project API key and grant and lift
//                                            the suspension; with an untrusted journal it must
//                                            be archived and a new one started
//   aeolus-secrets access-init --db <path> --trust-current-state
//                                            an installation that has never had a journal
//                                            vouches for its current keys and grants
//
// Common options: --keyring <path> (default from AEOLUS_KEYRING_FILE / AEOLUS_SECRETS_DIR /
// DB_PATH), --passphrase-file <path> (otherwise a hidden prompt on a terminal).
// A passphrase is never accepted as an argument, because arguments are visible in the
// process list and shell history. Output is counts, key ids and paths: never a key,
// a passphrase or a decrypted value.
//
// In a container: docker compose run --rm --no-deps backend node dist/cli/aeolus-secrets.js <command>

import Database from "better-sqlite3";
import fs from "node:fs";
import path from "node:path";
import type { Readable } from "node:stream";
import { pathToFileURL } from "node:url";
import { BUNDLED_CONNECTOR_MODULES, secretFieldLookup } from "../connectors/bundled.js";
import { decideBootstrap, readBinding, scanEnvelopes } from "../secrets/binding.js";
import { adoptDatabase, bootstrapSecrets, resolveSecretsPaths } from "../secrets/bootstrap.js";
import { isEnvelope, openSecret } from "../secrets/envelope.js";
import { collectSecretValues, describeLocation, locationId as locationIdFor, purposeOf } from "../secrets/locations.js";
import { migrateSecrets, readMarker } from "../secrets/migration.js";
import { createKeyringBackup, openKeyringBackup, parseKeyringBackup } from "../secrets/keyring-backup.js";
import { createKeyringExclusive, generateKeyring, keyById, KeyringError, loadKeyring, type Keyring } from "../secrets/keyring.js";
import { DEFAULT_RETENTION_DAYS, loadKeyringForOperation, pruneKeys, requireReadyState, rotateKey } from "../secrets/key-rotation.js";
import { describeSuspension, MachineAccessService, type AccessStatus } from "../access/service.js";
import { dashboardLock, recoverDashboard } from "../auth/dashboard-lock.js";
import bcrypt from "bcrypt";
import { rotateCredentials as replaceCredentials, type CredentialKind } from "../secrets/credential-rotation.js";
import { openDatabaseExclusive } from "../secrets/offline.js";
import { recoverLostKeyring } from "../secrets/recovery.js";

export interface CliIo {
  out(line: string): void;
  err(line: string): void;
  /** Read a passphrase without echo. Undefined when there is no terminal. */
  prompt?(question: string): Promise<string>;
  env: NodeJS.ProcessEnv;
}

class UsageError extends Error {}

const USAGE = `usage: aeolus-secrets <command> [options]
commands:
  init                         create the keyring if none exists
  verify --db <path>           check a database read-only against the keyring
  backup --out <file>          write a passphrase-protected keyring backup
  restore --in <file>          recreate a missing keyring from a backup
  migrate --db <path>          encrypt the database's secrets (stop the backend first)
          [--reencrypt-plaintext]  also when plaintext appears after encryption
  adopt --db <path>            bind an unbound (restored) database to the existing keyring
  rotate --db <path>           new root key, every secret re-encrypted (stop the backend first);
                               also finishes an interrupted rotation
  prune --db <path>            list retired keys no stored secret uses (changes nothing)
          [--retention-days <n>]  default AEOLUS_KEY_RETENTION_DAYS or 400
          [--force]  ignore the retention period (keys in use are never removed)
          [--confirm-unrecoverable-backups]  remove them; backups needing them become unrecoverable
  rotate-credentials --db <path>  replace stored credentials (stop the backend first)
          [--jwt]           new JWT secret; every user signs in again
          [--mqtt-backend]  new backend broker password
          [--mqtt-shared]   new shared broker password (shared_password mode)
  recover --db <path> --discard-undecryptable
                               the keyring is lost and has no backup: new keyring, new
                               generated credentials, connectors disabled until re-entered;
                               Project API access stays suspended until access-recovery
  access-status --db <path>    whether Project API (machine) access is suspended, and why
  access-recovery --db <path>  revoke every Project API key and grant, then lift the suspension
          [--discard-untrusted-journal]  archive an untrusted access journal and start a new one
          [--force]  also when access is not suspended
  dashboard-recovery --db <path> --admin <username> [--password-file <path>]
                               dashboard sign-in is locked (accounts unverifiable): keep one
                               administrator with a new password, lock and demote the rest
  access-init --db <path> --trust-current-state
                               trust the current keys and grants of an installation that has
                               never recorded revocations
options: --keyring <path>  --passphrase-file <path>`;

const lookup = secretFieldLookup(BUNDLED_CONNECTOR_MODULES);

const FLAGS = [
  "--reencrypt-plaintext", "--force", "--confirm-unrecoverable-backups",
  "--jwt", "--mqtt-backend", "--mqtt-shared", "--discard-undecryptable",
  "--discard-untrusted-journal", "--trust-current-state",
];

function parseArgs(argv: string[]): { command: string; options: Map<string, string> } {
  const [command, ...rest] = argv;
  if (!command) throw new UsageError(USAGE);
  const options = new Map<string, string>();
  for (let i = 0; i < rest.length; i += 1) {
    const name = rest[i]!;
    if (name === "--passphrase" || name.startsWith("--passphrase=")) {
      throw new UsageError("A passphrase is never accepted on the command line (it would be visible in the process list and shell history). Use the prompt or --passphrase-file.");
    }
    if (FLAGS.includes(name)) {
      options.set(name, "true");
      continue;
    }
    if (!["--db", "--keyring", "--out", "--in", "--passphrase-file", "--retention-days", "--admin", "--password-file"].includes(name)) throw new UsageError(`Unknown option ${name}\n${USAGE}`);
    const value = rest[i + 1];
    if (value === undefined || value.startsWith("--")) throw new UsageError(`${name} needs a value`);
    options.set(name, value);
    i += 1;
  }
  return { command, options };
}

function keyringPath(options: Map<string, string>, env: NodeJS.ProcessEnv): string {
  const explicit = options.get("--keyring");
  if (explicit) return path.resolve(explicit);
  return resolveSecretsPaths(env.DB_PATH || "./data/aeolus.db", env).keyringFile;
}

async function readPassphrase(options: Map<string, string>, io: CliIo, confirm: boolean): Promise<string> {
  const file = options.get("--passphrase-file");
  if (file) return fs.readFileSync(file, "utf8").replace(/\r?\n$/, "");
  if (!io.prompt) throw new UsageError("No terminal for a passphrase prompt; use --passphrase-file <path>");
  const first = await io.prompt("Keyring backup passphrase: ");
  if (confirm && (await io.prompt("Repeat the passphrase: ")) !== first) throw new UsageError("The passphrases do not match");
  return first;
}

function init(options: Map<string, string>, io: CliIo): number {
  const file = keyringPath(options, io.env);
  const ring = generateKeyring();
  createKeyringExclusive(file, ring);
  io.out(`Created keyring ${file} (installation ${ring.installationId}, key ${ring.keys[0]!.id}).`);
  io.out("Back it up now, away from this host: aeolus-secrets backup --out <file>");
  return 0;
}

/**
 * Check a database against a keyring. Opens the database read-only. Prints locations,
 * counts and key ids, never a value. OK means the backend would start with this pair
 * and that every envelope decrypts at its own location.
 */
export function verifyDatabase(dbFile: string, ring: Keyring | null): { ok: boolean; lines: string[] } {
  const lines: string[] = [];
  const db = new Database(dbFile, { readonly: true, fileMustExist: true });
  try {
    const binding = readBinding(db);
    const marker = readMarker(db);
    const inventory = collectSecretValues(db, lookup);
    const envelopes = scanEnvelopes(db, lookup);
    const decision = decideBootstrap(binding, envelopes, ring);
    const plaintext = inventory.values.filter((item) => !isEnvelope(item.value));
    lines.push(`binding: ${binding ? `installation ${binding.installationId}, keys ${binding.keys.map((k) => k.id).join(", ")}` : "none (pre-H2 or fresh database)"}`);
    lines.push(`secrets: ${marker ? `${marker.state}${marker.state === "encrypted" ? (marker.cleanedAt ? ", cleaned" : ", clean pending") : ""}` : "not encrypted yet"}`);
    lines.push(`encrypted values: ${envelopes.count}${envelopes.keyIds.length ? ` (keys ${envelopes.keyIds.join(", ")})` : ""}`);
    lines.push(`plaintext secrets: ${plaintext.length}${plaintext.length ? ` (${plaintext.map((item) => describeLocation(item.location)).join(", ")})` : ""}`);
    if (inventory.unknownTypes.length) lines.push(`connectors of unregistered types, not examined: ${inventory.unknownTypes.length}`);
    let failed = 0;
    if (ring) {
      const keyFor = (id: string) => keyById(ring, id);
      let opened = 0;
      for (const item of inventory.values) {
        if (!isEnvelope(item.value)) continue;
        try {
          openSecret(item.value, keyFor, purposeOf(item.location), locationIdFor(item.location));
          opened += 1;
        } catch {
          failed += 1;
          lines.push(`cannot decrypt: ${describeLocation(item.location)}`);
        }
      }
      lines.push(`decrypted: ${opened}, failed: ${failed}`);
    }
    const plaintextAfterEncryption = marker?.state === "encrypted" && plaintext.length > 0;
    if (plaintextAfterEncryption) lines.push("plaintext after encryption: the backend would refuse to start (see migrate --reencrypt-plaintext)");
    const ok = decision.action !== "refuse" && failed === 0 && !plaintextAfterEncryption && (ring ? true : envelopes.count === 0 && !binding);
    lines.push(decision.action === "refuse" ? `result: FAIL — ${decision.reason}` : `result: ${ok ? "OK" : "FAIL"}`);
    return { ok, lines };
  } finally {
    db.close();
  }
}

/** Keyring and secrets directory for a command that names a database. */
function pathsFor(options: Map<string, string>, dbFile: string, env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const explicit = options.get("--keyring");
  if (!explicit) return env;
  const keyringFile = path.resolve(explicit);
  return { ...env, AEOLUS_KEYRING_FILE: keyringFile, AEOLUS_SECRETS_DIR: path.dirname(keyringFile) };
}

function migrate(options: Map<string, string>, io: CliIo): number {
  const dbOption = options.get("--db");
  if (!dbOption) throw new UsageError("migrate needs --db <path>");
  const dbFile = path.resolve(dbOption);
  const env = pathsFor(options, dbFile, io.env);
  const db = new Database(dbFile, { fileMustExist: true });
  try {
    const boot = bootstrapSecrets(db, dbFile, lookup, { env });
    io.out(`keyring: ${boot.paths.keyringFile} (installation ${boot.keyring.installationId}; ${boot.outcome})`);
    const report = migrateSecrets(db, boot.keyring, {
      lookup,
      checkpointDir: boot.paths.dir,
      dbPath: dbFile,
      reencryptPlaintext: options.has("--reencrypt-plaintext"),
    });
    io.out(`outcome: ${report.outcome}`);
    io.out(`encrypted now: ${report.encrypted.settings} setting(s), ${report.encrypted.connectorFields} connector field(s); envelopes verified: ${report.verified}`);
    for (const where of report.clearedPlaceholders) io.out(`placeholder cleared (enter the secret again): ${where}`);
    if (report.unknownConnectorTypes) io.out(`connectors of unregistered types, not examined: ${report.unknownConnectorTypes}`);
    if (report.malformedConnectors) io.out(`connectors with unreadable config, not examined: ${report.malformedConnectors}`);
    io.out(`cleanup (VACUUM, WAL truncation): ${report.cleaned ? "done" : "pending; rerun"}`);
    for (const file of report.plaintextCopies) io.out(`older copy that may hold plaintext (not deleted): ${file}`);
    if (report.outcome === "migrated") io.out("Database backups, snapshots and copies made before now still hold these secrets in plaintext.");
    if (boot.outcome === "create-keyring-and-bind") io.out("Back the new keyring up now, away from this host: aeolus-secrets backup --out <file>");
    return 0;
  } finally {
    db.close();
  }
}

function adopt(options: Map<string, string>, io: CliIo): number {
  const dbOption = options.get("--db");
  if (!dbOption) throw new UsageError("adopt needs --db <path>");
  const dbFile = path.resolve(dbOption);
  const env = pathsFor(options, dbFile, io.env);
  const keyringFile = resolveSecretsPaths(dbFile, env).keyringFile;
  const db = new Database(dbFile, { fileMustExist: true });
  try {
    const ring = adoptDatabase(db, keyringFile, lookup);
    io.out(`Bound ${dbFile} to keyring ${keyringFile} (installation ${ring.installationId}). Its secrets are encrypted at the next start, or now with: aeolus-secrets migrate --db ${dbFile}`);
    return 0;
  } finally {
    db.close();
  }
}
function verify(options: Map<string, string>, io: CliIo): number {
  const dbFile = options.get("--db");
  if (!dbFile) throw new UsageError("verify needs --db <path>");
  const file = keyringPath(options, io.env);
  let ring: Keyring | null = null;
  try {
    ring = loadKeyring(file);
  } catch (error) {
    if (!(error instanceof KeyringError && error.reason === "missing")) throw error;
    io.out(`keyring: ${file} is missing`);
  }
  if (ring) io.out(`keyring: ${file} (installation ${ring.installationId}, keys ${ring.keys.map((k) => `${k.id}:${k.status}`).join(", ")})`);
  const result = verifyDatabase(path.resolve(dbFile), ring);
  for (const line of result.lines) io.out(line);
  return result.ok ? 0 : 1;
}

async function backup(options: Map<string, string>, io: CliIo): Promise<number> {
  const out = options.get("--out");
  if (!out) throw new UsageError("backup needs --out <file>");
  const ring = loadKeyring(keyringPath(options, io.env));
  const passphrase = await readPassphrase(options, io, true);
  const sealed = createKeyringBackup(ring, passphrase);
  // Exclusive and private: an existing backup is never overwritten.
  const fd = fs.openSync(path.resolve(out), "wx", 0o600);
  try {
    fs.writeSync(fd, `${JSON.stringify(sealed, null, 2)}\n`);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  io.out(`Wrote keyring backup ${path.resolve(out)} (installation ${sealed.installationId}, keys ${sealed.keyIds.join(", ")}).`);
  io.out("Store it away from this host, and keep the passphrase separately. Database backups need it to be restorable.");
  return 0;
}

async function restore(options: Map<string, string>, io: CliIo): Promise<number> {
  const input = options.get("--in");
  if (!input) throw new UsageError("restore needs --in <file>");
  const file = keyringPath(options, io.env);
  if (fs.existsSync(file)) throw new UsageError(`A keyring already exists at ${file}; restore never replaces one`);
  const sealed = parseKeyringBackup(fs.readFileSync(path.resolve(input), "utf8"));
  const ring = openKeyringBackup(sealed, await readPassphrase(options, io, false));
  createKeyringExclusive(file, ring);
  io.out(`Restored keyring ${file} (installation ${ring.installationId}, keys ${ring.keys.map((k) => k.id).join(", ")}).`);
  return 0;
}

/** Database path and keyring file for an offline H2c command. */
function offlineTarget(command: string, options: Map<string, string>, io: CliIo): { dbFile: string; keyringFile: string } {
  const dbOption = options.get("--db");
  if (!dbOption) throw new UsageError(`${command} needs --db <path>`);
  const dbFile = path.resolve(dbOption);
  return { dbFile, keyringFile: resolveSecretsPaths(dbFile, pathsFor(options, dbFile, io.env)).keyringFile };
}

function rotate(options: Map<string, string>, io: CliIo): number {
  const { dbFile, keyringFile } = offlineTarget("rotate", options, io);
  const db = openDatabaseExclusive(dbFile);
  try {
    const report = rotateKey(db, keyringFile, { lookup });
    if (report.outcome === "resumed" && report.reencrypted === 0) {
      io.out(`Finished an interrupted rotation: ${report.fromKeyId} → ${report.toKeyId} (every secret verified under ${report.toKeyId} first).`);
    } else {
      io.out(`${report.outcome === "resumed" ? "Resumed an interrupted rotation" : "Rotated the root key"}: ${report.fromKeyId} → ${report.toKeyId}; ${report.reencrypted} secret(s) re-encrypted and verified.`);
    }
    io.out(`Key ${report.fromKeyId} is retired and kept, so database backups made before now stay restorable.`);
    io.out("Back up the keyring now: aeolus-secrets backup --out <file>. Older keyring backups cannot open this database.");
    return 0;
  } finally {
    db.close();
  }
}

function prune(options: Map<string, string>, io: CliIo): number {
  const { dbFile, keyringFile } = offlineTarget("prune", options, io);
  const configured = options.get("--retention-days") ?? io.env.AEOLUS_KEY_RETENTION_DAYS ?? String(DEFAULT_RETENTION_DAYS);
  if (!/^\d+$/.test(configured)) throw new UsageError("The retention period must be a whole number of days");
  const apply = options.has("--confirm-unrecoverable-backups");
  const db = openDatabaseExclusive(dbFile);
  try {
    const report = pruneKeys(db, keyringFile, { lookup, retentionDays: Number(configured), force: options.has("--force"), apply });
    for (const decision of report.decisions) io.out(`${decision.id} (${decision.status}): ${decision.prune ? (apply ? "removed" : "can be removed") : `kept, ${decision.reason}`}`);
    const candidates = report.decisions.filter((decision) => decision.prune).map((decision) => decision.id);
    if (!apply) {
      if (candidates.length === 0) io.out("No key can be removed.");
      else io.out(`Nothing was changed. Removing ${candidates.join(", ")} makes every database backup that needs them unrecoverable. To remove them, add --confirm-unrecoverable-backups.`);
      return 0;
    }
    if (report.pruned.length === 0) io.out("No key was removed.");
    else io.out(`Removed ${report.pruned.length} key(s). Database backups that need ${report.pruned.join(", ")} can no longer be restored, and keyring backups made before now still hold them.`);
    if (report.previousCopyReplaced) io.out("keyring.prev.json was rewritten so it no longer holds removed keys (overwriting is not secure erasure).");
    if (report.pruned.length > 0) io.out("Back up the keyring now: aeolus-secrets backup --out <file>.");
    return 0;
  } finally {
    db.close();
  }
}

function rotateCredentials(options: Map<string, string>, io: CliIo): number {
  const { dbFile, keyringFile } = offlineTarget("rotate-credentials", options, io);
  const kinds = (["jwt", "mqtt-backend", "mqtt-shared"] as const).filter((kind) => options.has(`--${kind}`));
  if (kinds.length === 0) throw new UsageError("rotate-credentials needs at least one of --jwt, --mqtt-backend, --mqtt-shared");
  const db = openDatabaseExclusive(dbFile);
  try {
    const report = replaceCredentials(db, loadKeyringForOperation(keyringFile), lookup, kinds as CredentialKind[], io.env);
    const state = (kind: CredentialKind) => report.activation.find((item) => item.credential === kind)?.state;
    io.out("Stored new values. Status: PENDING ACTIVATION — the old credentials stay valid until the backend starts (refresh tokens excepted, below).");
    if (report.rotated.includes("jwt")) {
      io.out(`  jwt: ${report.sessionsRevoked} refresh token(s) deleted now. Access tokens signed with the old secret are refused from the next backend start; every user then signs in again.`);
    }
    if (report.rotated.includes("mqtt-backend")) {
      io.out(state("mqtt-backend") === "not-enforced"
        ? "  mqtt-backend: stored. The broker is in open mode and checks no password, so neither the old nor the new one is enforced."
        : "  mqtt-backend: pending. The broker still accepts the OLD password until the backend starts and rewrites the broker password file.");
    }
    if (report.rotated.includes("mqtt-shared")) {
      io.out("  mqtt-shared: pending. The broker still accepts the OLD shared password until the backend starts and rewrites the broker password file. Administrators then see the new value in the dashboard (MQTT security); update the devices that use it.");
    }
    io.out("Start the backend now to activate them. No credential is printed.");
    return 0;
  } finally {
    db.close();
  }
}

function recover(options: Map<string, string>, io: CliIo): number {
  const { dbFile, keyringFile } = offlineTarget("recover", options, io);
  if (!options.has("--discard-undecryptable")) {
    throw new UsageError("recover permanently discards every encrypted secret, which cannot be recovered without the keyring. If a keyring backup exists, use: aeolus-secrets restore --in <backup>. Otherwise add --discard-undecryptable.");
  }
  const db = openDatabaseExclusive(dbFile);
  try {
    const report = recoverLostKeyring(db, keyringFile, lookup, { env: io.env });
    io.out(`Created a new keyring ${keyringFile} (installation ${report.installationId}, replacing ${report.previousInstallationId})${report.resumed ? ", continuing an interrupted recovery" : ""}.`);
    io.out(`Destroyed (cannot be recovered): ${report.destroyed.length ? report.destroyed.join(", ") : "none"}.`);
    io.out(`Replaced with new random values: ${report.replaced.join(", ")}.`);
    io.out("Recovered: none. No encrypted value can be recovered without its key.");
    io.out(`Revoked: ${report.sessionsRevoked} refresh token(s). Access tokens signed with the old database JWT secret are refused from the next backend start; every user signs in again.`);
    if (report.externalJwtSecret) io.out("JWT_SECRET is set: it, not the replaced database secret, signs access tokens. Access tokens it signed stay valid until they expire (15 minutes). Change JWT_SECRET to end them at once.");
    io.out(`Unaffected (stored as hashes): ${report.unaffected.users} user password(s), ${report.unaffected.perDeviceMqttCredentials} per-device MQTT credential(s).`);
    io.out(`Project API (machine) access is SUSPENDED: callers get 503. The record of revoked access was protected by the lost keys, so a key or grant revoked earlier could work again. ${report.machineAccessSuspended.credentials} key(s) and ${report.machineAccessSuspended.grants} grant(s) are not trusted and stay unusable.`);
    io.out(`Required next: aeolus-secrets access-recovery --db ${dbFile} --discard-untrusted-journal (or the recovery page in Endpoints). It revokes every Project API key and grant and starts a new record; then issue new keys and grants. Recover alone never makes them usable again.`);
    io.out("Dashboard sign-in is LOCKED as well: the accounts cannot be verified. With the backend stopped, run: aeolus-secrets dashboard-recovery --db <path> --admin <username>.");
    if (report.disabledConnectors.length === 0) io.out("No connector held an encrypted credential.");
    for (const item of report.disabledConnectors) io.out(`connector ${item.id} (${item.type}) disabled, ${item.fields.join(", ")} cleared; add it again in the dashboard with a new credential`);
    io.out("Not recoverable here: Aeolus Remote keys must be re-issued on the publishing installation; Hue bridges must be paired again. Devices using the shared MQTT password need its new value. Per-device MQTT credentials are unchanged.");
    io.out(`Recorded in system_settings.secrets_recovery. Back up the new keyring now: aeolus-secrets backup --out <file>. Database backups from before now cannot be opened with it.`);
    return 0;
  } finally {
    db.close();
  }
}

/**
 * Open the database exclusively and settle machine access as a backend start would,
 * after checking the keyring and database belong together (H2).
 */
function withMachineAccess<T>(command: string, options: Map<string, string>, io: CliIo, work: (service: MachineAccessService, db: Database.Database) => T): T {
  const { dbFile, keyringFile } = offlineTarget(command, options, io);
  const db = openDatabaseExclusive(dbFile);
  try {
    const keyring = loadKeyringForOperation(keyringFile);
    requireReadyState(db, keyring, lookup);
    const service = new MachineAccessService(db, { secretsDir: path.dirname(keyringFile), keyringFile, keyring }).start();
    return work(service, db);
  } finally {
    db.close();
  }
}

/** Event subscription approvals (F3-E2), mentioned only when there are any. */
const eventApprovalsLive = (n: number): string => (n > 0 ? `, and ${n} event subscription approval(s) are in force` : "");
const eventApprovalsEnded = (n: number, verb = "withdraws"): string => (n > 0 ? `, and ${verb} ${n} event subscription approval(s)` : "");

function printStatus(status: AccessStatus, io: CliIo): void {
  if (!status.suspended) {
    io.out(`Machine access: working. ${status.invalidates.credentials} Project API key(s) and ${status.invalidates.grants} grant(s) are live${eventApprovalsLive(status.invalidates.eventApprovals)}.`);
    return;
  }
  io.out(`Machine access: SUSPENDED (${status.reason}). Project API callers with a valid key and grant get 503.`);
  io.out(describeSuspension(status.reason));
  if (status.reapplied !== null) io.out(`Revocations re-applied to the restored database: ${status.reapplied}.`);
  io.out(`Recovery revokes ${status.invalidates.credentials} Project API key(s) and ${status.invalidates.grants} grant(s)${eventApprovalsEnded(status.invalidates.eventApprovals)}; new ones must be issued afterwards.`);
  io.out(status.reason === "initialisation-required"
    ? "To keep them, if you know they are all current: aeolus-secrets access-init --db <path> --trust-current-state. To revoke them all: aeolus-secrets access-recovery --db <path> --discard-untrusted-journal."
    : status.recovery === "journaled"
      ? "To recover: aeolus-secrets access-recovery --db <path>."
      : "To recover: aeolus-secrets access-recovery --db <path> --discard-untrusted-journal (the untrusted record is archived beside it, never deleted).");
}

function printDashboardLock(db: Database.Database, io: CliIo): void {
  const lock = dashboardLock(db);
  if (!lock) return;
  io.out(`Dashboard sign-in: LOCKED (${lock.reason}). The accounts could not be verified after a possible database restore, so nobody can sign in. Run: aeolus-secrets dashboard-recovery --db <path> --admin <username>. Machine-access recovery does not lift this.`);
}

function accessStatus(options: Map<string, string>, io: CliIo): number {
  return withMachineAccess("access-status", options, io, (service, db) => {
    printStatus(service.status(), io);
    printDashboardLock(db, io);
    return 0;
  });
}

async function readNewPassword(options: Map<string, string>, io: CliIo): Promise<string> {
  const file = options.get("--password-file");
  const password = file
    ? fs.readFileSync(file, "utf8").replace(/\r?\n$/, "")
    : await (async () => {
      if (!io.prompt) throw new UsageError("No terminal for a password prompt; use --password-file <path>");
      const first = await io.prompt("New administrator password: ");
      if ((await io.prompt("Repeat the password: ")) !== first) throw new UsageError("The passwords do not match");
      return first;
    })();
  if (password.length < 8) throw new UsageError("The password must be at least 8 characters");
  return password;
}

/**
 * Lift the dashboard lock (H3b) offline: one named administrator with a new password;
 * every other account locked and made a user. Never prints a password or hash.
 */
async function dashboardRecovery(options: Map<string, string>, io: CliIo): Promise<number> {
  const admin = options.get("--admin");
  if (!admin) throw new UsageError("dashboard-recovery needs --admin <username>: the one account that will be an administrator afterwards");
  const passwordHash = await bcrypt.hash(await readNewPassword(options, io), 12);
  return withMachineAccess("dashboard-recovery", options, io, (_service, db) => {
    const report = recoverDashboard(db, admin, passwordHash);
    io.out(`${report.admin.created ? "Created" : "Kept"} ${report.admin.username} as the only administrator, with the new password. ${report.sessionsEnded} session(s) ended.`);
    io.out(`Locked (cannot sign in until an administrator resets their password): ${report.lockedAccounts.length ? report.lockedAccounts.join(", ") : "none"}.`);
    io.out(`Made users (were administrators): ${report.demotedAdmins.length ? report.demotedAdmins.join(", ") : "none"}.`);
    io.out("Start the backend, sign in, and review every account: delete those that should not exist, reset the passwords and restore the roles of those that should.");
    return 0;
  });
}

const CLI_ACTOR = { actor: { userId: "cli", username: "aeolus-secrets" }, requestId: "aeolus-secrets" };

function accessRecovery(options: Map<string, string>, io: CliIo): number {
  return withMachineAccess("access-recovery", options, io, (service) => {
    const report = service.recover({ discardUntrustedJournal: options.has("--discard-untrusted-journal"), force: options.has("--force"), actor: CLI_ACTOR });
    io.out(`Revoked ${report.revokedCredentials} Project API key(s) and ${report.revokedGrants} grant(s)${eventApprovalsEnded(report.revokedEventApprovals, "withdrew")}.`);
    if (report.archivedJournal) io.out(`The untrusted access journal was moved to ${report.archivedJournal} (kept, never deleted). A new one was started and verified.`);
    io.out("Machine access is working again, with no keys or grants. Issue new keys and grants in Endpoints, and give the new keys to every consumer (Aeolus Remote connectors on other installations need them too).");
    return 0;
  });
}

function accessInit(options: Map<string, string>, io: CliIo): number {
  if (!options.has("--trust-current-state")) {
    throw new UsageError("access-init vouches for every current Project API key and grant. If you know none was revoked and then restored, add --trust-current-state. Otherwise run access-recovery to revoke them all.");
  }
  return withMachineAccess("access-init", options, io, (service) => {
    service.trustCurrentState(CLI_ACTOR);
    io.out("Trusted the current Project API keys and grants and started recording revocations. Machine access is working.");
    return 0;
  });
}

/** Run one command. Returns the exit code; never throws. */
export async function runCli(argv: string[], io: CliIo): Promise<number> {
  try {
    const { command, options } = parseArgs(argv);
    switch (command) {
      case "init": return init(options, io);
      case "verify": return verify(options, io);
      case "backup": return await backup(options, io);
      case "restore": return await restore(options, io);
      case "migrate": return migrate(options, io);
      case "adopt": return adopt(options, io);
      case "rotate": return rotate(options, io);
      case "prune": return prune(options, io);
      case "rotate-credentials": return rotateCredentials(options, io);
      case "recover": return recover(options, io);
      case "access-status": return accessStatus(options, io);
      case "access-recovery": return accessRecovery(options, io);
      case "access-init": return accessInit(options, io);
      case "dashboard-recovery": return await dashboardRecovery(options, io);
      default: throw new UsageError(`Unknown command ${command}\n${USAGE}`);
    }
  } catch (error) {
    io.err(error instanceof Error ? error.message : "Failed");
    return error instanceof UsageError ? 2 : 1;
  }
}

type TerminalInput = Readable & { readonly isRaw: boolean; setRawMode(enabled: boolean): void };

/** A hidden-input prompt on a terminal. */
export function terminalPrompt(
  question: string,
  stdin: TerminalInput = process.stdin,
  write: (text: string) => void = text => process.stderr.write(text),
): Promise<string> {
  return new Promise((resolve, reject) => {
    const wasRaw = stdin.isRaw;
    write(question);
    let value = "";
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === "\r" || char === "\n" || char === "\u0003") {
          // A resumed terminal keeps the CLI alive, even after cancellation.
          stdin.off("data", onData);
          stdin.pause();
          stdin.setRawMode(wasRaw);
          write("\n");
          if (char === "\u0003") reject(new UsageError("Cancelled"));
          else resolve(value);
          return;
        }
        if (char === "\u007f" || char === "\b") value = value.slice(0, -1); else value += char;
      }
    };
    stdin.setRawMode(true);
    stdin.setEncoding("utf8");
    stdin.on("data", onData);
    stdin.resume();
  });
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const io: CliIo = {
    out: (line) => process.stdout.write(`${line}\n`),
    err: (line) => process.stderr.write(`${line}\n`),
    prompt: process.stdin.isTTY ? terminalPrompt : undefined,
    env: process.env,
  };
  void runCli(process.argv.slice(2), io).then((code) => { process.exitCode = code; });
}
