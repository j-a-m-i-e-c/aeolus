// User Service — CRUD operations for users
// Implements: createUser, getUser, getUserByUsername, listUsers,
//             updateUser, deleteUser, changePassword, verifyPassword

import crypto from "node:crypto";
import bcrypt from "bcrypt";
import { getDatabase } from "../db/database.js";
import { planApprovalWithdrawal } from "../project-api/publication-store.js";
import type { AuditContext } from "../project-api/audit.js";
import { applyReduction, passwordJournalContext, type ReductionPlan } from "../access/reductions.js";
import { withAuthorityReduction, withReduction } from "../access/service.js";
import { activeKey } from "../secrets/keyring.js";
import { sealSecret } from "../secrets/envelope.js";
import { secretCodec } from "../secrets/secret-store.js";
import { eventBus, USER_AUTHORITY_REDUCED } from "../core/event-bus.js";
import {
  BadRequestError,
  ConflictError,
  NotFoundError,
  UnauthorizedError,
} from "../api/middleware/error-handler.js";

const BCRYPT_COST = 12;
const MIN_PASSWORD_LENGTH = 8;

export interface User {
  id: string;
  username: string;
  passwordHash: string;
  role: "admin" | "user";
  groupId: string | null;
  createdAt: number;
  sessionDays: number;
  inactivityMinutes: number;
}

export interface UserListItem {
  id: string;
  username: string;
  role: "admin" | "user";
  groupId: string | null;
  createdAt: number;
  sessionDays: number;
  inactivityMinutes: number;
}

interface UserRow {
  id: string;
  username: string;
  password_hash: string;
  role: "admin" | "user";
  group_id: string | null;
  created_at: number;
  session_days?: number;
  inactivity_minutes?: number;
}

function rowToUser(row: UserRow): User {
  return {
    id: row.id,
    username: row.username,
    passwordHash: row.password_hash,
    role: row.role,
    groupId: row.group_id,
    createdAt: row.created_at,
    sessionDays: row.session_days ?? 7,
    inactivityMinutes: row.inactivity_minutes ?? 0,
  };
}

function rowToListItem(row: UserRow): UserListItem {
  return {
    id: row.id,
    username: row.username,
    role: row.role,
    groupId: row.group_id,
    createdAt: row.created_at,
    sessionDays: row.session_days ?? 7,
    inactivityMinutes: row.inactivity_minutes ?? 0,
  };
}

function validatePassword(password: string): void {
  if (password.length < MIN_PASSWORD_LENGTH) {
    throw new BadRequestError(
      `Password must be at least ${MIN_PASSWORD_LENGTH} characters`,
    );
  }
}

export function validateSessionPolicy(sessionDays: number, inactivityMinutes: number): void {
  if (![1, 7, 30].includes(sessionDays) || ![0, 30, 120, 480].includes(inactivityMinutes)) {
    throw new BadRequestError("Unsupported session policy");
  }
}

/**
 * Create a new user with hashed password.
 * Throws ConflictError if username already exists.
 * Throws BadRequestError if password is too short.
 */
export async function createUser(
  username: string,
  password: string,
  groupId: string | null,
  role: "admin" | "user" = "user",
  sessionDays = 7,
  inactivityMinutes = 0,
): Promise<User> {
  validatePassword(password);
  validateSessionPolicy(sessionDays, inactivityMinutes);

  const id = crypto.randomUUID();
  const passwordHash = await bcrypt.hash(password, BCRYPT_COST);
  const createdAt = Date.now();

  const db = getDatabase();
  try {
    db.prepare(
      `INSERT INTO users (id, username, password_hash, role, group_id, created_at, session_days, inactivity_minutes)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(id, username, passwordHash, role, groupId, createdAt, sessionDays, inactivityMinutes);
  } catch (err: unknown) {
    if (
      err instanceof Error &&
      err.message.includes("UNIQUE constraint failed")
    ) {
      throw new ConflictError("Username already exists");
    }
    throw err;
  }

  return {
    id,
    username,
    passwordHash,
    role,
    groupId,
    createdAt,
    sessionDays,
    inactivityMinutes,
  };
}

/**
 * Throw ConflictError if the system currently has only one admin. Shared by the
 * demotion path (updateUser) and the deletion path (deleteUser) so the two
 * cannot diverge. The count is evaluated at call time.
 */
function assertNotLastAdmin(): void {
  const db = getDatabase();
  const { count } = db
    .prepare("SELECT COUNT(*) as count FROM users WHERE role = 'admin'")
    .get() as { count: number };
  if (count <= 1) {
    throw new ConflictError("Cannot remove the last admin user");
  }
}

/**
 * Get a user by ID. Returns null if not found.
 */
export function getUser(id: string): User | null {
  const db = getDatabase();
  const row = db
    .prepare("SELECT * FROM users WHERE id = ?")
    .get(id) as UserRow | undefined;
  return row ? rowToUser(row) : null;
}

/**
 * Get a user by username. Returns null if not found.
 */
export function getUserByUsername(username: string): User | null {
  const db = getDatabase();
  const row = db
    .prepare("SELECT * FROM users WHERE username = ?")
    .get(username) as UserRow | undefined;
  return row ? rowToUser(row) : null;
}

/**
 * List all users without exposing password hashes.
 */
export function listUsers(): UserListItem[] {
  const db = getDatabase();
  const rows = db
    .prepare("SELECT id, username, role, group_id, created_at, session_days, inactivity_minutes FROM users")
    .all() as UserRow[];
  return rows.map(rowToListItem);
}

/**
 * Update a user's groupId and/or password.
 * Throws NotFoundError if user doesn't exist.
 * Throws BadRequestError if new password is too short.
 */
export async function updateUser(
  id: string,
  updates: {
    groupId?: string | null;
    password?: string;
    role?: "admin" | "user";
    sessionDays?: number;
    inactivityMinutes?: number;
  },
  actor?: UserChangeActor,
): Promise<User> {
  const db = getDatabase();

  const existing = getUser(id);
  if (!existing) {
    throw new NotFoundError("User not found");
  }

  // Role change (only when it actually differs). Demotion of the final admin is
  // refused before any write so the system can never be left without an admin.
  if (updates.role !== undefined && updates.role !== existing.role) {
    if (existing.role === "admin" && updates.role === "user") {
      assertNotLastAdmin();
      // One journaled reduction (H3b) that also withdraws the demoted admin's Project
      // API approvals (H3a); promoting them back later restores none (ADR-0027).
      reduceAccount(db, "user.demote", id, auditContext(actor));
    } else {
      db.prepare("UPDATE users SET role = ? WHERE id = ?").run(updates.role, id);
    }
  }

  if (updates.sessionDays !== undefined || updates.inactivityMinutes !== undefined) {
    const sessionDays = updates.sessionDays ?? existing.sessionDays;
    const inactivityMinutes = updates.inactivityMinutes ?? existing.inactivityMinutes;
    validateSessionPolicy(sessionDays, inactivityMinutes);
    db.prepare("UPDATE users SET session_days = ?, inactivity_minutes = ? WHERE id = ?")
      .run(sessionDays, inactivityMinutes, id);
    // Reductions take effect during refresh validation. Existing access JWTs
    // still live at most 15 minutes; policy does not revoke a password.
  }

  if (updates.password !== undefined) {
    validatePassword(updates.password);
    const passwordHash = await bcrypt.hash(updates.password, BCRYPT_COST);
    // Also revokes every refresh session, so a stolen/old session cannot keep minting
    // access tokens after an admin resets the password (audit High 2). Mirrors the
    // self-service `changePassword`.
    setPasswordHash(id, passwordHash);
  }

  if (updates.groupId !== undefined) {
    db.prepare("UPDATE users SET group_id = ? WHERE id = ?").run(
      updates.groupId,
      id,
    );
  }

  return getUser(id)!;
}

/**
 * Delete a user by ID.
 * Throws ConflictError if this is the last admin user.
 * Throws NotFoundError if user doesn't exist.
 * Cascades deletion to refresh_tokens via ON DELETE CASCADE.
 */
export function deleteUser(id: string, actor?: UserChangeActor): void {
  const db = getDatabase();

  const user = getUser(id);
  if (!user) {
    throw new NotFoundError("User not found");
  }

  // Prevent deleting the last admin
  if (user.role === "admin") {
    assertNotLastAdmin();
  }

  // One journaled reduction (H3b): the account and its sessions, and a deleted admin's
  // Project API approvals (H3a, ADR-0027).
  reduceAccount(db, "user.delete", id, auditContext(actor));
}

/**
 * Delete or demote an account through the machine-access journal, with the Project API
 * approvals it withdraws in the same intent. With approvals the change is refused when
 * the journal cannot record it (H3a); without, it is made unjournaled with a warning
 * (H3b, see withAuthorityReduction). Live sessions and sockets of the account end.
 */
function reduceAccount(db: ReturnType<typeof getDatabase>, op: "user.delete" | "user.demote", userId: string, ctx: AuditContext): void {
  const at = Date.now();
  const withdrawal = planApprovalWithdrawal(db, userId, ctx, op === "user.delete" ? "publisher-deleted" : "publisher-demoted", at);
  const plan: ReductionPlan = { op, targets: { userId, at, revokedBy: ctx.actor.userId, approvals: withdrawal.approvals } };
  const body = () => {
    withdrawal.audit();
    applyReduction(db, plan);
  };
  if (withdrawal.approvals) withReduction(db, plan, body);
  else withAuthorityReduction(db, plan, body);
  eventBus.emit(USER_AUTHORITY_REDUCED, { userId });
}

/**
 * Store a new password hash and end every refresh session of the account, journaled
 * (H3b). The intent carries the new bcrypt hash sealed under the keyring, never the
 * password, so a restored database gets the new verifier back, not the old one.
 */
function setPasswordHash(userId: string, passwordHash: string): void {
  const db = getDatabase();
  const sealed = sealSecret(passwordHash, activeKey(secretCodec().keyring), "journal-secret", passwordJournalContext(userId));
  const plan: ReductionPlan = { op: "user.password", targets: { userId, passwordHash: sealed, at: Date.now() } };
  withAuthorityReduction(db, plan, () => applyReduction(db, plan));
  eventBus.emit(USER_AUTHORITY_REDUCED, { userId });
}

/** Who made a user-management change, for the Project API audit history. */
export interface UserChangeActor {
  userId: string;
  username: string;
  requestId?: string;
}

function auditContext(actor: UserChangeActor | undefined): AuditContext {
  return {
    actor: actor ? { userId: actor.userId, username: actor.username } : { userId: "system", username: "user-management" },
    requestId: actor?.requestId ?? crypto.randomUUID(),
  };
}

/**
 * Change a user's password after verifying the current password.
 * Throws UnauthorizedError if current password is incorrect.
 * Throws BadRequestError if new password is too short.
 * Revokes all refresh tokens for the user after successful change.
 */
export async function changePassword(
  userId: string,
  currentPassword: string,
  newPassword: string,
): Promise<void> {
  const user = getUser(userId);
  if (!user) {
    throw new NotFoundError("User not found");
  }

  const isValid = await verifyPassword(user, currentPassword);
  if (!isValid) {
    throw new UnauthorizedError("Current password is incorrect");
  }

  validatePassword(newPassword);

  const passwordHash = await bcrypt.hash(newPassword, BCRYPT_COST);
  // Also revokes every refresh session of the user.
  setPasswordHash(userId, passwordHash);
}

/**
 * Verify a password against a user's stored hash.
 * Uses bcrypt.compare which provides timing-safe comparison.
 */
export async function verifyPassword(
  user: User,
  password: string,
): Promise<boolean> {
  return bcrypt.compare(password, user.passwordHash);
}
