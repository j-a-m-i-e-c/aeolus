// src/auth/dashboard-lock.ts — dashboard sign-in after a journal that cannot vouch for the
// accounts (H3b).
//
// When the machine-access journal is missing, damaged, replaced or otherwise cannot be
// verified, or the keyring was lost, nothing can show whether the database was restored.
// It may hold admins deleted since, old password hashes and old roles. Ending sessions and
// tokens is then not enough: login() would accept those accounts again. So the dashboard
// is locked: no sign-in, refresh, setup or demo session, for any account, until an
// operator runs `aeolus-secrets dashboard-recovery` offline. Recovering machine access
// never lifts this lock.
//
// Recovery keeps one named administrator, with a new password the operator supplies, and
// takes every other account's authority away: every other password is locked and every
// other admin becomes a user. Nothing unverifiable is reinstated; the administrator resets
// the passwords and roles that should work again.
//
// The lock lives in the database. A database restored later is checked against the
// journal again at its next start, and locked again if that cannot be verified.
import { randomUUID } from "node:crypto";
import type { Database as DatabaseType } from "better-sqlite3";
import { LOCKED_PASSWORD_HASH } from "../access/reductions.js";
import { TOKENS_NOT_BEFORE_SETTING } from "./token-generation.js";

/** system_settings key: present while dashboard sign-in is locked. JSON { reason, at }. */
export const DASHBOARD_LOCK_SETTING = "dashboard_accounts_unverified";

export interface DashboardLock {
  reason: string;
  at: number;
}

/** The lock, or null when dashboard sign-in is open. */
export function dashboardLock(db: DatabaseType): DashboardLock | null {
  const row = db.prepare("SELECT value FROM system_settings WHERE key = ?").get(DASHBOARD_LOCK_SETTING) as { value: string } | undefined;
  if (!row) return null;
  try {
    const value = JSON.parse(row.value) as Partial<DashboardLock>;
    return { reason: typeof value.reason === "string" ? value.reason : "unknown", at: typeof value.at === "number" ? value.at : 0 };
  } catch {
    // A damaged lock is still a lock.
    return { reason: "unknown", at: 0 };
  }
}

/** Lock dashboard sign-in. Keeps an existing lock's reason and time. Call inside a transaction. */
export function lockDashboard(db: DatabaseType, reason: string, at: number): void {
  db.prepare("INSERT INTO system_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING").run(DASHBOARD_LOCK_SETTING, JSON.stringify({ reason, at }));
}

export interface DashboardRecoveryReport {
  admin: { id: string; username: string; created: boolean };
  /** Other accounts whose passwords were locked. */
  lockedAccounts: string[];
  /** Other administrators made users. */
  demotedAdmins: string[];
  sessionsEnded: number;
}

/**
 * Lift the lock (offline, database opened exclusively): `username` becomes, or is created
 * as, the one administrator, with `passwordHash` (bcrypt, from the operator's new
 * password). Every other account is locked and demoted; every session ends; tokens issued
 * before now are refused. Refused when the dashboard is not locked.
 */
export function recoverDashboard(db: DatabaseType, username: string, passwordHash: string, now = Date.now()): DashboardRecoveryReport {
  if (!dashboardLock(db)) throw new Error("Dashboard sign-in is not locked; there is nothing to recover. Manage accounts in the dashboard.");
  if (!passwordHash.startsWith("$2")) throw new Error("The new password must be a bcrypt hash");
  return db.transaction(() => {
    const existing = db.prepare("SELECT id FROM users WHERE username = ?").get(username) as { id: string } | undefined;
    const id = existing?.id ?? randomUUID();
    if (existing) {
      db.prepare("UPDATE users SET password_hash = ?, role = 'admin' WHERE id = ?").run(passwordHash, id);
    } else {
      db.prepare("INSERT INTO users (id, username, password_hash, role, created_at) VALUES (?, ?, ?, 'admin', ?)").run(id, username, passwordHash, now);
    }
    const others = db.prepare("SELECT username, role, password_hash FROM users WHERE id <> ? ORDER BY username").all(id) as Array<{ username: string; role: string; password_hash: string }>;
    db.prepare("UPDATE users SET password_hash = ? WHERE id <> ?").run(LOCKED_PASSWORD_HASH, id);
    db.prepare("UPDATE users SET role = 'user' WHERE id <> ? AND role = 'admin'").run(id);
    const sessionsEnded = db.prepare("DELETE FROM refresh_tokens").run().changes;
    db.prepare("INSERT INTO system_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(TOKENS_NOT_BEFORE_SETTING, String(now));
    db.prepare("DELETE FROM system_settings WHERE key = ?").run(DASHBOARD_LOCK_SETTING);
    return {
      admin: { id, username, created: !existing },
      lockedAccounts: others.filter((user) => user.password_hash !== LOCKED_PASSWORD_HASH).map((user) => user.username),
      demotedAdmins: others.filter((user) => user.role === "admin").map((user) => user.username),
      sessionsEnded,
    };
  })();
}
