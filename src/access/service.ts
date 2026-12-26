// src/access/service.ts — machine-access journal protocol, startup decision and recovery (H3a).
//
// Every change that reduces machine access goes through reduce():
//
//   1. intent   append the intent (seq = J + 1) to the journal and fsync it
//   2. commit   one SQLite transaction: the reduction, and epoch = seq
//   3. mark     append commit(seq) and fsync; abort(seq) if step 2 failed
//
// It runs synchronously in the one backend process, refuses re-entry and refuses to
// start inside an open transaction, so nothing changes the planned state between the
// plan and the commit. If the intent cannot be made durable the change is refused and
// machine access is suspended.
//
// At startup, after H2 has finished, start() compares the database epoch E with the
// journal (see the H3 design's startup table) and replays what the database missed.
// A database older than committed withdrawals is suspended: Project API callers get a
// fixed 503 until an admin runs recovery, which revokes every machine credential and
// grant. Clearing the suspension never restores access.

import { randomBytes, randomUUID } from "node:crypto";
import type { Database as DatabaseType } from "better-sqlite3";
import { activeKey, keyById, writeKeyringMetadata, type Keyring } from "../secrets/keyring.js";
import type { RootKey } from "../secrets/envelope.js";
import { writeAudit, type AuditContext } from "../project-api/audit.js";
import { createSecretCodec } from "../secrets/secret-store.js";
import { invalidateTokenCache, TOKENS_NOT_BEFORE_SETTING } from "../auth/token-generation.js";
import { lockDashboard } from "../auth/dashboard-lock.js";
import logger from "../logger.js";
import {
  archiveJournal, cleanJournalTemporaryFiles, createJournal, journalDir, JournalWriteError, JournalWriter, readJournal,
  type JournalEntry, type JournalPoint, type VerifiedJournal,
} from "./journal.js";
import { applyReduction, checkTargets, emptyEffect, liveMachineAuthority, type ReductionEffect, type ReductionPlan } from "./reductions.js";

export type SuspensionReason =
  | "restore-detected"
  | "journal-missing"
  | "journal-untrusted"
  | "journal-replaced"
  | "journal-older"
  | "journal-mismatch"
  | "initialisation-required"
  | "journal-unwritable"
  | "recovery-in-progress"
  | "keyring-recovered";

/** Suspensions whose journal cannot show whether the database was restored (H3b). */
const UNVERIFIABLE: SuspensionReason[] = ["journal-missing", "journal-untrusted", "journal-replaced", "journal-older", "journal-mismatch"];

/** What this start did beyond the machine-access decision, for the backend to act on (H3b). */
export interface StartupOutcome {
  restoreDetected: boolean;
  /** Refresh sessions ended and whether the database JWT secret was replaced; null when neither happened. */
  dashboardInvalidated: { sessions: number; jwtSecretRotated: boolean } | null;
  /** Dashboard sign-in was locked until an offline dashboard recovery (the accounts cannot be verified). */
  dashboardLocked: boolean;
  /** MQTT device usernames whose credentials replay removed: the broker must refuse them. */
  revokedMqttUsernames: string[];
}

/** Crash points for tests. A hook that throws SimulatedCrash stops there as a crash would. */
export type AccessPoint =
  | "after-intent" | "in-transaction" | "after-db-commit" | "after-mark" | "in-replay"
  | "recovery-revoked" | "recovery-archived" | "recovery-genesis" | "recovery-marker"
  | JournalPoint;

/**
 * What an administrator is told about a suspension: the cause in plain terms, without
 * journal internals. Shown by the CLI, the admin API and the Endpoints recovery page.
 */
const SUSPENSION_TEXT: Record<SuspensionReason, string> = {
  "restore-detected": "The database was restored from an earlier copy. Access that was revoked after that copy was made has been revoked again, but other keys and grants from the copy cannot be confirmed as current.",
  "keyring-recovered": "The secrets keyring was lost and replaced. The record of revoked access was protected by the lost keys, so no earlier revocation can be confirmed.",
  "journal-missing": "The record of revoked access is missing from the secrets volume, so no earlier revocation can be confirmed.",
  "journal-untrusted": "The record of revoked access is damaged or was changed, or the keys that protect it are not available, so no earlier revocation can be confirmed.",
  "journal-replaced": "The record of revoked access was replaced by a different one, so no earlier revocation can be confirmed.",
  "journal-older": "The secrets volume is older than the database, so the record of revoked access is incomplete.",
  "journal-mismatch": "The database and the record of revoked access disagree, so no earlier revocation can be confirmed.",
  "initialisation-required": "This installation has API keys or grants from before revocations were recorded. Confirm that the current keys and grants are trusted, or revoke them all.",
  "journal-unwritable": "A revocation could not be recorded on the secrets volume, so access changes are refused until it is writable again. Check free space and permissions, then restart the backend.",
  "recovery-in-progress": "An access recovery was interrupted. Every machine credential and grant is already revoked; run the recovery again to finish it.",
};

export function describeSuspension(reason: SuspensionReason | null): string {
  return reason === null ? "Machine access is working normally." : SUSPENSION_TEXT[reason];
}

/** Thrown by test fault hooks: never answered with an abort record, as a real crash is not. */
export class SimulatedCrash extends Error {
  readonly simulatedCrash = true;
}

export class MachineAccessError extends Error {
  constructor(readonly code: "unavailable" | "not-suspended" | "needs-discard" | "not-allowed" | "durability", message: string) {
    super(message);
    this.name = "MachineAccessError";
  }
}

export interface AccessStatus {
  suspended: boolean;
  reason: SuspensionReason | null;
  /** What recovery would do: append to the trusted journal, or replace an untrusted one. */
  recovery: "journaled" | "discard-untrusted-journal";
  /** What recovery would revoke now, including event subscription approvals (F3-E2). */
  invalidates: { credentials: number; grants: number; eventApprovals: number };
  /** Withdrawals re-applied from the journal when a restore was detected. */
  reapplied: number | null;
}

export interface RecoveryReport {
  mode: "journaled" | "discard-untrusted-journal";
  revokedCredentials: number;
  revokedGrants: number;
  /** Event subscription approvals withdrawn (F3-E2). */
  revokedEventApprovals: number;
  /** Where an untrusted journal was moved, when one was. */
  archivedJournal: string | null;
}

/** What the stores and routes depend on. */
export interface MachineAccess {
  /**
   * Make `plan` durable in the journal, then run `apply` in one transaction with it.
   * `apply` receives the sequence of the intent just made durable, which an event
   * reduction records in its decisions.
   */
  reduce<T>(plan: ReductionPlan, apply: (journalSeq: number) => T): T;
  suspended(): boolean;
}

interface StateRow {
  epoch: number;
  suspended: number;
  suspended_reason: SuspensionReason | null;
  suspended_detail: string | null;
  recovery_id: string | null;
}

const SYSTEM: AuditContext = { actor: { userId: "system", username: "access-journal" }, requestId: "access-journal" };

/** WAL and synchronous=FULL on the connection that commits journaled changes, or refuse. */
export function ensureDurableConnection(db: DatabaseType): void {
  try {
    db.pragma("synchronous = FULL");
  } catch {
    // reported below
  }
  const mode = String(db.pragma("journal_mode", { simple: true })).toLowerCase();
  const sync = Number(db.pragma("synchronous", { simple: true }));
  if (mode !== "wal" || sync !== 2) {
    throw new MachineAccessError("durability", `The database must use WAL with synchronous=FULL for journaled access changes (found journal_mode=${mode}, synchronous=${sync}); refusing to start`);
  }
}

export interface MachineAccessOptions {
  secretsDir: string;
  keyringFile: string;
  keyring: Keyring;
  now?: () => number;
  fault?: (point: AccessPoint) => void;
}

export class MachineAccessService implements MachineAccess {
  private ring: Keyring;
  private readonly dir: string;
  private readonly now: () => number;
  private journal: VerifiedJournal | null = null;
  private writer: JournalWriter | null = null;
  private trust: "trusted" | "untrusted" | "absent" = "absent";
  private broken = false;
  private busy = false;
  private lastSeq = 0;
  /** The database epoch this process last saw or wrote; nothing else writes it while running. */
  private epoch = 0;
  private cachedSuspended = true;
  private readonly startup: StartupOutcome = { restoreDetected: false, dashboardInvalidated: null, dashboardLocked: false, revokedMqttUsernames: [] };

  constructor(private readonly db: DatabaseType, private readonly options: MachineAccessOptions) {
    this.ring = options.keyring;
    this.dir = journalDir(options.secretsDir);
    this.now = options.now ?? Date.now;
  }

  // ─── State ────────────────────────────────────────────────────────────────

  private state(): StateRow {
    let row: StateRow | undefined;
    try {
      row = this.db.prepare("SELECT epoch, suspended, suspended_reason, suspended_detail, recovery_id FROM machine_access_state WHERE id = 1").get() as StateRow | undefined;
    } catch {
      row = undefined; // no table: a database from before H3a
    }
    if (!row) throw new MachineAccessError("unavailable", "The machine access state is missing from the database. Start the backend once to bring the database up to date.");
    return row;
  }

  private setEpoch(epoch: number): void {
    this.db.prepare("UPDATE machine_access_state SET epoch = ?, updated_at = ? WHERE id = 1").run(epoch, this.now());
  }

  private setSuspended(reason: SuspensionReason, detail: Record<string, unknown> | null = null, recoveryId: string | null = null): void {
    this.db.prepare("UPDATE machine_access_state SET suspended = 1, suspended_reason = ?, suspended_detail = ?, recovery_id = ?, updated_at = ? WHERE id = 1")
      .run(reason, detail ? JSON.stringify(detail) : null, recoveryId, this.now());
    this.cachedSuspended = true;
  }

  private clearSuspension(): void {
    this.db.prepare("UPDATE machine_access_state SET suspended = 0, suspended_reason = NULL, suspended_detail = NULL, recovery_id = NULL, updated_at = ? WHERE id = 1").run(this.now());
    this.cachedSuspended = false;
  }

  private keyFor = (id: string): RootKey | undefined => keyById(this.ring, id);

  private load(): void {
    const read = readJournal(this.dir, this.keyFor, this.ring.installationId);
    this.journal = read.status === "ok" ? read.journal : null;
    this.trust = read.status === "ok" ? "trusted" : read.status;
    this.writer = this.journal ? new JournalWriter(this.journal, activeKey(this.ring), this.keyFor, this.ring.installationId, this.options.fault) : null;
    this.lastSeq = this.journal?.lastSeq ?? 0;
  }

  private writeMarker(genesis: string): void {
    const ring: Keyring = { ...this.ring, accessJournal: { genesis, initialisedAt: this.now() } };
    writeKeyringMetadata(this.options.keyringFile, ring);
    this.ring = ring;
  }

  /** Journal trouble while running: refuse further changes and suspend machine access. */
  private fail(reason: SuspensionReason): void {
    this.broken = true;
    try {
      this.setSuspended(reason);
    } catch {
      this.cachedSuspended = true;
    }
  }

  // ─── Startup ──────────────────────────────────────────────────────────────

  /** Verify the journal against the database and settle it. Call once, after H2 startup. */
  start(): this {
    ensureDurableConnection(this.db);
    cleanJournalTemporaryFiles(this.dir);
    this.load();
    const before = this.state();
    let reason: SuspensionReason | null = null;
    let detail: Record<string, unknown> | null = null;
    try {
      ({ reason, detail } = this.reconcile(before));
    } catch (error) {
      if (!(error instanceof JournalWriteError)) throw error;
      reason = "journal-unwritable";
    }
    const after = this.state();
    if (reason) {
      // A verified restore or first-time trust decision suspends machine access
      // but still allows dashboard sign-in. Losing journal trust supersedes either.
      // Persist that transition with the lock so restarts honour a subsequent
      // offline dashboard recovery. Keep an unfinished recovery's reason and ID.
      const prior = after.suspended_reason;
      const canReplaceReason = !after.suspended || prior === "journal-unwritable";
      const dashboardWasTrusted = prior === "restore-detected" || prior === "initialisation-required";
      if (UNVERIFIABLE.includes(reason) && (canReplaceReason || dashboardWasTrusted)) {
        const invalidation = this.db.transaction(() => {
          const result = this.invalidateDashboardAuthority();
          lockDashboard(this.db, reason, this.now());
          this.setSuspended(reason, detail);
          return result;
        })();
        this.startup.dashboardLocked = true;
        this.reportDashboardInvalidation(invalidation);
      } else if (canReplaceReason) {
        this.setSuspended(reason, detail);
      }
      if (reason === "journal-unwritable") this.broken = true;
    } else if (after.suspended && after.suspended_reason === "journal-unwritable") {
      this.clearSuspension();
    }
    const settled = this.state();
    this.cachedSuspended = settled.suspended === 1;
    this.epoch = settled.epoch;
    return this;
  }

  private reconcile(state: StateRow): { reason: SuspensionReason | null; detail: Record<string, unknown> | null } {
    const marker = this.ring.accessJournal;
    const none = { reason: null, detail: null };
    if (this.trust === "absent") {
      if (marker) return { reason: "journal-missing", detail: null };
      if (state.epoch !== 0) return { reason: "journal-missing", detail: null };
      const live = liveMachineAuthority(this.db, this.now());
      if (live.credentials > 0 || live.grants > 0 || live.eventApprovals > 0) return { reason: "initialisation-required", detail: null };
      if (state.suspended) return { reason: "initialisation-required", detail: null };
      this.initialise(0, null);
      return none;
    }
    if (this.trust === "untrusted" || !this.journal) return { reason: "journal-untrusted", detail: null };
    const journal = this.journal;
    if (marker && marker.genesis !== journal.genesisHash) return { reason: "journal-replaced", detail: null };
    if (!marker) this.writeMarker(journal.genesisHash);
    this.writer!.discardTornTail();

    const E = state.epoch;
    const J = journal.lastSeq;
    const entries = journal.entries;
    const last = entries.at(-1);
    if (E > J) return { reason: "journal-older", detail: null };
    const olderThanJournal = E < journal.startEpoch;
    if (!olderThanJournal && E !== journal.startEpoch && !entries.some((entry) => entry.seq === E && entry.status !== "aborted")) {
      return { reason: "journal-mismatch", detail: null };
    }
    const pending = entries.filter((entry) => entry.seq > E && entry.status !== "aborted");
    if (!olderThanJournal && pending.length === 0) {
      if (last && last.status === "unmarked" && last.seq === E) this.writer!.mark(E, "commit", this.now());
      return none;
    }
    if (!olderThanJournal && pending.length === 1 && pending[0] === last && last.status === "unmarked") {
      this.replay([last], last.seq, false);
      this.writer!.mark(last.seq, "commit", this.now());
      return none;
    }
    // The database is older than withdrawals that were committed: re-apply them all, then
    // suspend. A database older than a recovery journal also missed the recovery itself,
    // which revoked everything that existed when the journal began.
    const recovery: JournalEntry[] = olderThanJournal && journal.recoveryId
      ? [{ seq: journal.startEpoch, op: "access.recovery", targets: { recoveryId: journal.recoveryId, at: journal.genesisAt }, at: journal.genesisAt, status: "committed" }]
      : [];
    // A database older than a recovery journal predates the untrusted history that recovery
    // replaced: its accounts cannot be vouched for, so dashboard sign-in stays locked.
    const effect = this.replay([...recovery, ...pending], J, true, recovery.length > 0);
    this.startup.restoreDetected = true;
    if (last && last.status === "unmarked") this.writer!.mark(last.seq, "commit", this.now());
    return { reason: "restore-detected", detail: { reapplied: pending.length, ...effect } };
  }

  private replay(entries: JournalEntry[], epoch: number, detected: boolean, lockAccounts = false): ReductionEffect {
    const total = emptyEffect();
    const invalidation = this.db.transaction(() => {
      for (const entry of entries) {
        const plan = checkTargets(entry.op, entry.targets);
        // The entry's own seq: event decisions name the durable record they come from.
        const effect = applyReduction(this.db, plan, { keyFor: this.keyFor, journalSeq: entry.seq, replay: true });
        for (const key of Object.keys(total) as Array<keyof ReductionEffect>) total[key] += effect[key];
        if (plan.op === "mqtt.credential.delete" && effect.mqttCredentials > 0) this.startup.revokedMqttUsernames.push(plan.targets.username);
      }
      this.options.fault?.("in-replay");
      this.setEpoch(epoch);
      if (detected) {
        const result = this.invalidateDashboardAuthority(total);
        if (lockAccounts) lockDashboard(this.db, "older-than-recovery", this.now());
        const current = this.state();
        // An unfinished recovery keeps its reason and id; the replay still applies.
        if (current.suspended !== 1 || current.suspended_reason === "journal-unwritable") this.setSuspended("restore-detected", { reapplied: entries.length, ...total });
        writeAudit(this.db, SYSTEM, "access.restore-detected", { metadata: { reapplied: entries.length, ...total } }, this.now());
        return result;
      }
      return null;
    })();
    if (invalidation) {
      this.startup.dashboardLocked = lockAccounts;
      this.reportDashboardInvalidation(invalidation);
    }
    return total;
  }

  /**
   * H3b: a restored database (or one whose journal cannot be trusted to show whether it
   * was restored) may hold sessions, signing secrets and tokens that were ended after it
   * was copied. End every refresh session, give the database-managed JWT secret a new
   * value through H2, and refuse access tokens issued before now, so nobody keeps
   * authority the database can no longer vouch for: everyone signs in again, against the
   * replayed accounts. An externally supplied JWT_SECRET is not changed (and not claimed
   * to be); the not-before time ends its tokens instead. Call inside a transaction.
   */
  private invalidateDashboardAuthority(total?: ReductionEffect) {
    const sessions = this.db.prepare("DELETE FROM refresh_tokens").run().changes;
    if (total) total.sessions += sessions;
    const external = Boolean(process.env.JWT_SECRET);
    if (!external) {
      const sealed = createSecretCodec(this.ring).sealSetting("jwt_secret", randomBytes(32).toString("base64url"));
      this.db.prepare("INSERT INTO system_settings (key, value) VALUES ('jwt_secret', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(sealed);
    }
    // To the millisecond: tokens carry their issue time in ms, so none issued earlier in this second survives.
    const notBefore = this.now();
    this.db.prepare("INSERT INTO system_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(TOKENS_NOT_BEFORE_SETTING, String(notBefore));
    return { sessions, jwtSecretRotated: !external };
  }

  // Only announce the change once the enclosing transaction has committed.
  private reportDashboardInvalidation(result: NonNullable<StartupOutcome["dashboardInvalidated"]>): void {
    this.startup.dashboardInvalidated = result;
    invalidateTokenCache();
    logger.warn(
      result,
      !result.jwtSecretRotated
        ? "Dashboard sessions ended and access tokens issued before now refused. JWT_SECRET is set outside Aeolus and was not changed: replace it to end its signing authority (docs/reference/operations.md, Machine access after a restore)"
        : "Dashboard sessions ended, the JWT signing secret replaced and earlier access tokens refused: everyone signs in again",
    );
  }

  private initialise(startEpoch: number, recoveryId: string | null): string {
    const genesis = createJournal(this.dir, activeKey(this.ring), this.ring.installationId, { startEpoch, recoveryId }, this.now(), this.options.fault);
    this.writeMarker(genesis);
    this.load();
    return genesis;
  }

  // ─── Reductions ───────────────────────────────────────────────────────────

  suspended(): boolean {
    return this.cachedSuspended;
  }

  /** What the last start() did for dashboard and broker authority. */
  startupOutcome(): StartupOutcome {
    return { ...this.startup, revokedMqttUsernames: [...this.startup.revokedMqttUsernames] };
  }

  /** The journal is trusted, writable and consistent with the database. */
  private writable(state: StateRow): boolean {
    if (this.trust !== "trusted" || this.broken || !this.writer || !this.journal) return false;
    return state.suspended !== 1 || state.suspended_reason === "restore-detected";
  }

  reduce<T>(plan: ReductionPlan, apply: (journalSeq: number) => T): T {
    if (this.busy) throw new MachineAccessError("not-allowed", "A machine access change is already in progress");
    if (this.db.inTransaction) throw new MachineAccessError("not-allowed", "A machine access change cannot start inside an open transaction");
    const state = this.state();
    if (!this.writable(state) || !this.writer) {
      throw new MachineAccessError("unavailable", "Machine access changes are refused because the access journal is unavailable. Machine access is suspended; see the recovery page in Endpoints.");
    }
    if (state.epoch !== this.epoch) {
      this.fail("journal-mismatch");
      throw new MachineAccessError("unavailable", "The database and the access journal disagree; machine access is suspended");
    }
    checkTargets(plan.op, plan.targets as Record<string, unknown>);
    const seq = this.lastSeq + 1;
    const at = this.now();
    this.busy = true;
    try {
      try {
        this.writer.intent(seq, plan.op, plan.targets as Record<string, unknown>, at);
      } catch (error) {
        if (error instanceof SimulatedCrash) throw error;
        this.fail("journal-unwritable");
        throw new MachineAccessError("unavailable", "The access journal could not record this change, so it was not made. Machine access is suspended until the journal is writable.");
      }
      this.lastSeq = seq;
      this.options.fault?.("after-intent");
      let result: T;
      try {
        result = this.db.transaction(() => {
          const value = apply(seq);
          this.options.fault?.("in-transaction");
          this.setEpoch(seq);
          return value;
        })();
      } catch (error) {
        if (error instanceof SimulatedCrash) throw error;
        try {
          this.writer.mark(seq, "abort", this.now());
          this.journal!.entries.push({ seq, op: plan.op, targets: plan.targets as Record<string, unknown>, at, status: "aborted" });
        } catch {
          this.fail("journal-unwritable");
        }
        throw error;
      }
      this.epoch = seq;
      this.journal!.entries.push({ seq, op: plan.op, targets: plan.targets as Record<string, unknown>, at, status: "committed" });
      this.options.fault?.("after-db-commit");
      try {
        this.writer.mark(seq, "commit", this.now());
      } catch (error) {
        if (error instanceof SimulatedCrash) throw error;
        // The change is committed; the next start marks it. Further changes wait for a writable journal.
        this.fail("journal-unwritable");
      }
      this.options.fault?.("after-mark");
      return result;
    } finally {
      this.busy = false;
    }
  }

  // ─── Status and recovery ──────────────────────────────────────────────────

  private recoveryMode(state: StateRow): "journaled" | "discard-untrusted-journal" {
    const discard: Array<SuspensionReason | null> = ["journal-missing", "journal-untrusted", "journal-replaced", "journal-older", "journal-mismatch", "initialisation-required", "recovery-in-progress", "keyring-recovered"];
    return this.trust === "trusted" && !this.broken && !discard.includes(state.suspended === 1 ? state.suspended_reason : null) ? "journaled" : "discard-untrusted-journal";
  }

  status(): AccessStatus {
    const state = this.state();
    let reapplied: number | null = null;
    if (state.suspended_detail) {
      try {
        const detail = JSON.parse(state.suspended_detail) as { reapplied?: unknown };
        reapplied = typeof detail.reapplied === "number" ? detail.reapplied : null;
      } catch {
        reapplied = null;
      }
    }
    return {
      suspended: state.suspended === 1,
      reason: state.suspended === 1 ? state.suspended_reason : null,
      recovery: this.recoveryMode(state),
      invalidates: liveMachineAuthority(this.db, this.now()),
      reapplied,
    };
  }

  /**
   * Revoke every machine credential and grant, and lift the suspension. With a trusted
   * journal this is one journaled operation. Otherwise it needs `discardUntrustedJournal`:
   * the credentials are revoked in the database first (machine access stays suspended),
   * then the untrusted journal is archived and a new one started, the keyring records it,
   * and only after verifying the new journal is the suspension lifted. Each step can be
   * repeated after a crash.
   */
  recover(options: { discardUntrustedJournal?: boolean; force?: boolean; actor?: AuditContext } = {}): RecoveryReport {
    if (this.busy || this.db.inTransaction) throw new MachineAccessError("not-allowed", "A machine access change is already in progress");
    const ctx = options.actor ?? SYSTEM;
    const state = this.state();
    if (state.suspended !== 1 && !options.force) {
      throw new MachineAccessError("not-suspended", "Machine access is not suspended. To revoke all machine access anyway (after restoring the database and the secrets volume together), use --force.");
    }
    const mode = this.recoveryMode(state);
    if (mode === "journaled") {
      const recoveryId = randomUUID();
      const at = this.now();
      const effect = this.reduce({ op: "access.recovery", targets: { recoveryId, at } }, (journalSeq) => {
        const done = applyReduction(this.db, { op: "access.recovery", targets: { recoveryId, at } }, { journalSeq });
        this.clearSuspension();
        writeAudit(this.db, ctx, "access.recovery", { metadata: { mode, revokedCredentials: done.credentials, revokedGrants: done.grants, revokedEventApprovals: done.eventApprovals } }, at);
        return done;
      });
      this.cachedSuspended = this.state().suspended === 1;
      return { mode, revokedCredentials: effect.credentials, revokedGrants: effect.grants, revokedEventApprovals: effect.eventApprovals, archivedJournal: null };
    }
    if (!options.discardUntrustedJournal) {
      throw new MachineAccessError("needs-discard", "The access journal cannot be trusted, so recovery must replace it. Confirm that the untrusted journal may be archived and a new one started.");
    }
    return this.recoverDiscarding(state, ctx);
  }

  private recoverDiscarding(state: StateRow, ctx: AuditContext): RecoveryReport {
    const fault = this.options.fault;
    const resuming = state.suspended === 1 && state.suspended_reason === "recovery-in-progress" && state.recovery_id !== null;
    const recoveryId = resuming ? state.recovery_id! : randomUUID();
    const at = this.now();
    let effect: ReductionEffect = emptyEffect();
    // R1: revoke everything in the database and bump the epoch, still suspended. A copy
    // of the database from before this step is older than the new journal's start.
    // The new journal starts at that epoch, and its genesis records this recovery: that
    // is the durable record event decisions name (replay uses the same number, §6a).
    const startEpoch = resuming ? state.epoch : state.epoch + 1;
    this.db.transaction(() => {
      effect = applyReduction(this.db, { op: "access.recovery", targets: { recoveryId, at } }, { journalSeq: startEpoch });
      if (!resuming) this.setEpoch(startEpoch);
      this.setSuspended("recovery-in-progress", null, recoveryId);
      writeAudit(this.db, ctx, "access.recovery", { metadata: { mode: "discard-untrusted-journal", step: "revoked", revokedCredentials: effect.credentials, revokedGrants: effect.grants, revokedEventApprovals: effect.eventApprovals } }, at);
    })();
    fault?.("recovery-revoked");
    const epoch = this.state().epoch;

    // R2: a new journal starting at that epoch, the untrusted one archived (never deleted).
    let archived: string | null = null;
    const existing = readJournal(this.dir, this.keyFor, this.ring.installationId);
    let genesis: string;
    if (existing.status === "ok" && existing.journal.recoveryId === recoveryId && existing.journal.startEpoch === epoch && existing.journal.entries.length === 0) {
      genesis = existing.journal.genesisHash;
    } else {
      // A directory without segments (a crash before the first one was linked) holds no
      // journal and is reused; anything else is archived.
      cleanJournalTemporaryFiles(this.dir);
      if (existing.status !== "absent") archived = archiveJournal(this.dir, at);
      fault?.("recovery-archived");
      genesis = createJournal(this.dir, activeKey(this.ring), this.ring.installationId, { startEpoch: epoch, recoveryId }, at, fault);
    }
    fault?.("recovery-genesis");

    // R3: the keyring records the new genesis.
    this.writeMarker(genesis);
    fault?.("recovery-marker");

    // R4: verify, then lift the suspension.
    this.load();
    this.broken = false;
    const journal = this.journal;
    if (this.trust !== "trusted" || !journal || journal.genesisHash !== this.ring.accessJournal?.genesis || journal.recoveryId !== recoveryId || journal.lastSeq !== epoch) {
      throw new MachineAccessError("unavailable", "The new access journal could not be verified; machine access stays suspended. Run access recovery again.");
    }
    this.db.transaction(() => {
      this.clearSuspension();
      writeAudit(this.db, ctx, "access.recovery", { metadata: { mode: "discard-untrusted-journal", step: "completed" } }, this.now());
    })();
    this.epoch = epoch;
    return { mode: "discard-untrusted-journal", revokedCredentials: effect.credentials, revokedGrants: effect.grants, revokedEventApprovals: effect.eventApprovals, archivedJournal: archived };
  }

  /**
   * First-time trust for an installation that has never had a journal but already holds
   * machine credentials or grants: an admin vouches for the current state explicitly.
   */
  trustCurrentState(actor: AuditContext = SYSTEM): void {
    const state = this.state();
    if (this.trust !== "absent" || this.ring.accessJournal || state.epoch !== 0
      || (state.suspended === 1 && state.suspended_reason !== "initialisation-required")) {
      throw new MachineAccessError("not-allowed", "The current state can be trusted only on an installation that has never had an access journal. Use access recovery instead.");
    }
    this.initialise(0, null);
    this.db.transaction(() => {
      this.clearSuspension();
      writeAudit(this.db, actor, "access.trust-established", { metadata: liveMachineAuthority(this.db, this.now()) }, this.now());
    })();
    this.epoch = 0;
  }
}

/**
 * For H2 keyring recovery (secrets/recovery.ts), inside its transaction: the journal was
 * signed with the lost keys, so no revocation history can be trusted. Machine access is
 * suspended until access recovery revokes every machine credential and grant (H3a
 * decision 2, option A). A no-op on a schema without the table.
 */
export function suspendForKeyringRecovery(db: DatabaseType, at: number): void {
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'machine_access_state'").get()) return;
  db.prepare("UPDATE machine_access_state SET suspended = 1, suspended_reason = 'keyring-recovered', suspended_detail = NULL, recovery_id = NULL, updated_at = ? WHERE id = 1").run(at);
  // Nor can the dashboard accounts be vouched for: sign-in is locked until dashboard recovery.
  lockDashboard(db, "keyring-recovered", at);
}

/**
 * Run a store change in a transaction: through the journal when it reduces machine
 * access (`plan` is set), directly when it only adds or changes nothing.
 */
export function withReduction<T>(db: DatabaseType, plan: ReductionPlan | null, body: (journalSeq: number | null) => T): T {
  if (!plan) return db.transaction(() => body(null))();
  return machineAccess().reduce(plan, (journalSeq) => db.transaction(() => body(journalSeq))());
}

/**
 * Whether a plan ends event subscription approvals, which never fall back to an unjournaled
 * change (E2-3). `access.recovery` withdraws every approval, so it is one of them.
 */
function endsEventApprovals(plan: ReductionPlan): boolean {
  return plan.op === "event.subscriptions.reduce" || plan.op === "access.recovery"
    || (plan.op === "api.delete" && Boolean(plan.targets.events));
}

/**
 * Run a dashboard or MQTT credential reduction (H3b) through the journal. When the
 * journal cannot record it (machine access is suspended for an unusable journal), the
 * change is still made, unjournaled, with a warning: refusing a logout, a password change
 * or a revocation would keep that authority usable now, while a journal that cannot be
 * trusted already cannot prove a later restore. Machine access stays suspended until
 * recovery. A change that also withdraws Project API approvals is not made this way: it
 * goes through withReduction and is refused, as in H3a.
 */
export function withAuthorityReduction<T>(db: DatabaseType, plan: ReductionPlan, body: () => T): T {
  try {
    return withReduction(db, plan, body);
  } catch (error) {
    if (!(error instanceof MachineAccessError) || error.code !== "unavailable") throw error;
    // F3-E2 (E2-3): an event approval never ends without a durable intent.
    if (endsEventApprovals(plan)) throw error;
    logger.warn({ op: plan.op }, "The access journal could not record this change, so it was made without a journal record: a database restored to before it may not undo it");
    return db.transaction(body)();
  }
}

/** Verify and settle the journal at startup. Throws only when durability cannot be established. */
export function startMachineAccess(db: DatabaseType, options: MachineAccessOptions): MachineAccessService {
  return new MachineAccessService(db, options).start();
}

// ─── The installed instance ─────────────────────────────────────────────────

let installed: MachineAccess | null = null;

/** Install the service for this process (startup), or remove it (null). */
export function installMachineAccess(access: MachineAccess | null): void {
  installed = access;
}

/** The installed service. Throws when none is installed, so no reduction skips the journal. */
export function machineAccess(): MachineAccess {
  if (!installed) throw new MachineAccessError("unavailable", "Machine access changes are unavailable: the access journal has not been started");
  return installed;
}

/**
 * For unit tests of the stores only (installed by the Vitest setup file): runs the
 * change without a journal. Never installed by the backend.
 */
let unjournaledSeq = 0;
export const unjournaledMachineAccessForTests: MachineAccess = {
  reduce: (_plan, apply) => apply(++unjournaledSeq),
  suspended: () => false,
};
