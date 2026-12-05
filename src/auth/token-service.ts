// Token Service — JWT signing/verification and refresh token lifecycle
// Implements: generateAccessToken, verifyAccessToken, generateRefreshToken,
//             validateRefreshToken, revokeRefreshToken, revokeAllUserTokens, getSecret

import crypto from "node:crypto";
import jwt from "jsonwebtoken";
import { getDatabase } from "../db/database.js";
import { insertSecretSettingIfAbsent, readSecretSetting } from "../secrets/secret-store.js";
import logger from "../logger.js";
import { withAuthorityReduction } from "../access/service.js";
import { applyReduction, type ReductionPlan } from "../access/reductions.js";
import { tokenCacheGeneration, TOKENS_NOT_BEFORE_SETTING } from "./token-generation.js";

// ─── Types ───────────────────────────────────────────────────────────────────

export interface AccessTokenPayload {
  userId: string;
  username: string;
  role: "admin" | "user";
  groupId: string | null;
  /**
   * Session kind. Absent ⇒ treated as "normal" everywhere (backward
   * compatible). "public-demo" sessions are constrained by the PublicDemoGuard
   * (public-demo-mode spec).
   */
  sessionType?: "normal" | "public-demo";
}

export interface RefreshTokenRecord {
  id: string;
  userId: string;
  tokenHash: string;
  expiresAt: number;
  createdAt: number;
  lastActivityAt: number;
}

// ─── Constants ───────────────────────────────────────────────────────────────

const ACCESS_TOKEN_EXPIRY = "15m"; // 15 minutes
const DAY_MS = 24 * 60 * 60 * 1000;

// ─── Secret Management ───────────────────────────────────────────────────────

let cachedSecret: string | null = null;
let cachedNotBefore: number | null = null;
let cachedGeneration = tokenCacheGeneration();

/**
 * Reset the cached secret. Used for testing only.
 * @internal
 */
export function _resetSecretCache(): void {
  cachedSecret = null;
  cachedNotBefore = null;
}

/** Drop the caches when the machine-access journal has replaced what they hold (H3b). */
function refreshCaches(): void {
  const generation = tokenCacheGeneration();
  if (generation === cachedGeneration) return;
  cachedGeneration = generation;
  _resetSecretCache();
}

/**
 * Access tokens issued before this time (epoch ms) are refused: set when a restore is
 * detected (H3b), so an externally supplied JWT_SECRET cannot keep earlier tokens alive.
 */
function tokensNotBefore(): number {
  refreshCaches();
  if (cachedNotBefore !== null) return cachedNotBefore;
  const row = getDatabase().prepare("SELECT value FROM system_settings WHERE key = ?").get(TOKENS_NOT_BEFORE_SETTING) as { value: string } | undefined;
  const value = row ? Number(row.value) : 0;
  cachedNotBefore = Number.isFinite(value) ? value : 0;
  return cachedNotBefore;
}

/**
 * When a token was issued, in epoch milliseconds. Tokens carry `iatMs`, which must lie in
 * the second `iat` names; a token without it (signed before it existed) counts as issued
 * at the start of its `iat` second, the earliest it can have been, so a cutoff inside
 * that second refuses it.
 */
function issuedAtMs(decoded: { iat?: unknown; iatMs?: unknown }): number | null {
  if (typeof decoded.iat !== "number") return null;
  const ms = decoded.iatMs;
  return typeof ms === "number" && Number.isSafeInteger(ms) && Math.floor(ms / 1000) === decoded.iat ? ms : decoded.iat * 1000;
}

function decodeVerified(token: string): AccessTokenPayload & { iat: number; exp: number } {
  const decoded = jwt.verify(token, getSecret(), { algorithms: ["HS256"] }) as AccessTokenPayload & { iat: number; exp: number; iatMs?: unknown };
  const issued = issuedAtMs(decoded);
  // Issued at or after the cutoff is accepted; anything earlier, even in the same second, is not.
  if (issued === null || issued < tokensNotBefore()) throw new jwt.JsonWebTokenError("token issued before dashboard authority was reset");
  return decoded;
}

/**
 * Get or generate the JWT signing secret.
 * Priority: JWT_SECRET env var → system_settings table → generate and store new key.
 */
export function getSecret(): string {
  refreshCaches();
  if (cachedSecret) return cachedSecret;

  // 1. Check environment variable
  const envSecret = process.env.JWT_SECRET;
  if (envSecret) {
    cachedSecret = envSecret;
    logger.info("Using JWT secret from JWT_SECRET environment variable");
    return cachedSecret;
  }

  // 2. Check database (stored encrypted; see src/secrets/secret-store.ts)
  const db = getDatabase();
  const stored = readSecretSetting(db, "jwt_secret");

  if (stored !== null) {
    cachedSecret = stored;
    logger.info("Loaded JWT secret from database");
    return cachedSecret;
  }

  // 3. Generate new 256-bit key and store it, encrypted
  const newSecret = crypto.randomBytes(32).toString("base64url");
  if (!insertSecretSettingIfAbsent(db, "jwt_secret", newSecret)) {
    throw new Error("A JWT secret was stored concurrently; refusing to sign with a different one");
  }
  cachedSecret = newSecret;
  logger.info("Generated and stored new JWT secret in database");
  return cachedSecret;
}

// ─── Access Token Operations ─────────────────────────────────────────────────

/**
 * Generate a signed JWT access token with HS256.
 * Payload includes userId, username, role, groupId and (when present)
 * sessionType claims. Expires in 15 minutes by default; `expiresInMinutes`
 * overrides this (used for longer-lived public-demo sessions).
 */
export function generateAccessToken(
  payload: AccessTokenPayload,
  options?: { expiresInMinutes?: number },
): string {
  const secret = getSecret();
  const now = Date.now();
  const claims: Record<string, unknown> = {
    userId: payload.userId,
    username: payload.username,
    role: payload.role,
    groupId: payload.groupId,
    // The issue time to the millisecond (H3b): the restore cutoff compares against it.
    iat: Math.floor(now / 1000),
    iatMs: now,
  };
  // Only include the claim when it is a demo session, so normal tokens are
  // byte-for-byte identical to the pre-feature output.
  if (payload.sessionType && payload.sessionType !== "normal") {
    claims.sessionType = payload.sessionType;
  }
  const signOptions: jwt.SignOptions = { algorithm: "HS256", expiresIn: ACCESS_TOKEN_EXPIRY };
  if (options?.expiresInMinutes !== undefined) {
    // jwt accepts a number of seconds for expiresIn.
    signOptions.expiresIn = options.expiresInMinutes * 60;
  }
  return jwt.sign(claims, secret, signOptions);
}

/**
 * Verify an access token's signature and expiry.
 * Returns the decoded payload or throws on invalid/expired tokens.
 */
export function verifyAccessToken(token: string): AccessTokenPayload {
  const decoded = decodeVerified(token);
  return {
    userId: decoded.userId,
    username: decoded.username,
    role: decoded.role,
    groupId: decoded.groupId,
    sessionType: decoded.sessionType === "public-demo" ? "public-demo" : "normal",
  };
}

/**
 * Verify an access token and also return its expiry as epoch milliseconds.
 * Used by the WebSocket server to close a connection when its token expires
 * (the client reconnects with a freshly refreshed token).
 */
export function verifyAccessTokenWithExpiry(token: string): {
  payload: AccessTokenPayload;
  expiresAt: number;
} {
  const decoded = decodeVerified(token);
  return {
    payload: {
      userId: decoded.userId,
      username: decoded.username,
      role: decoded.role,
      groupId: decoded.groupId,
      sessionType: decoded.sessionType === "public-demo" ? "public-demo" : "normal",
    },
    expiresAt: decoded.exp * 1000,
  };
}

/**
 * The account behind a verified access token, as the database holds it now (H3b).
 * Null when the account no longer exists. The role and group come from the database,
 * never the token, so a token issued before a demotion or deletion carries none of the
 * authority the account has lost.
 */
export function currentAuthority(payload: AccessTokenPayload): Required<AccessTokenPayload> | null {
  const row = getDatabase().prepare("SELECT username, role, group_id FROM users WHERE id = ?").get(payload.userId) as
    { username: string; role: "admin" | "user"; group_id: string | null } | undefined;
  if (!row) return null;
  return { userId: payload.userId, username: row.username, role: row.role, groupId: row.group_id, sessionType: payload.sessionType ?? "normal" };
}
// ─── Refresh Token Operations ────────────────────────────────────────────────

function dbSessionPolicy(userId: string): { sessionDays: number; inactivityMinutes: number } {
  const row = getDatabase().prepare("SELECT session_days, inactivity_minutes FROM users WHERE id = ?")
    .get(userId) as { session_days: number; inactivity_minutes: number } | undefined;
  return { sessionDays: row?.session_days ?? 7, inactivityMinutes: row?.inactivity_minutes ?? 0 };
}

/** Mark deliberate user activity from a refresh request; silent keepalive does not count. */
export function touchRefreshActivity(token: string): void {
  getDatabase().prepare("UPDATE refresh_tokens SET last_activity_at = ? WHERE token_hash = ?")
    .run(Date.now(), hashToken(token));
}

/**
 * Hash a raw refresh token using SHA-256.
 */
function hashToken(rawToken: string): string {
  return crypto.createHash("sha256").update(rawToken).digest("hex");
}

/**
 * Generate an opaque refresh token (32 bytes, base64url encoded).
 * Stores the SHA-256 hash with the user's configured absolute session expiry.
 * Returns the raw token (to be sent to the client).
 */
export function generateRefreshToken(userId: string): string {
  const rawToken = crypto.randomBytes(32).toString("base64url");
  const tokenHash = hashToken(rawToken);
  const now = Date.now();
  const policy = dbSessionPolicy(userId);
  const expiresAt = now + policy.sessionDays * DAY_MS;
  const id = crypto.randomUUID();

  const db = getDatabase();
  db.prepare(
    "INSERT INTO refresh_tokens (id, user_id, token_hash, expires_at, created_at, last_activity_at) VALUES (?, ?, ?, ?, ?, ?)",
  ).run(id, userId, tokenHash, expiresAt, now, now);

  return rawToken;
}

/**
 * Validate a refresh token by hashing it and looking up in the database.
 * Returns the token record if valid and not expired, or null otherwise.
 */
export function validateRefreshToken(token: string): RefreshTokenRecord | null {
  const tokenHash = hashToken(token);
  const db = getDatabase();

  const row = db
    .prepare("SELECT id, user_id, token_hash, expires_at, created_at, last_activity_at FROM refresh_tokens WHERE token_hash = ?")
    .get(tokenHash) as
    | { id: string; user_id: string; token_hash: string; expires_at: number; created_at: number; last_activity_at: number | null }
    | undefined;

  if (!row) return null;

  // Check expiry
  const policy = dbSessionPolicy(row.user_id);
  const idleExpired = policy.inactivityMinutes > 0 &&
    Date.now() - (row.last_activity_at ?? row.created_at) > policy.inactivityMinutes * 60_000;
  // Admin policy reductions apply at the next refresh, including to sessions
  // minted before the policy changed. No sliding absolute session lifetime.
  if (row.expires_at < Date.now() || row.created_at + policy.sessionDays * DAY_MS < Date.now() || idleExpired) {
    // Token expired — clean it up
    db.prepare("DELETE FROM refresh_tokens WHERE id = ?").run(row.id);
    return null;
  }

  return {
    id: row.id,
    userId: row.user_id,
    tokenHash: row.token_hash,
    expiresAt: row.expires_at,
    createdAt: row.created_at,
    lastActivityAt: row.last_activity_at ?? row.created_at,
  };
}

/** End sessions through the machine-access journal (H3b), by session id, never by token. */
function revokeSessions(sessionIds: string[], userId: string | null): void {
  const db = getDatabase();
  const plan: ReductionPlan = { op: "sessions.revoke", targets: { sessionIds, userId, at: Date.now() } };
  withAuthorityReduction(db, plan, () => applyReduction(db, plan));
}

/**
 * Revoke a specific refresh token (logout). Journaled by its session id, so a restored
 * database cannot bring the session back.
 */
export function revokeRefreshToken(token: string): void {
  const row = getDatabase().prepare("SELECT id FROM refresh_tokens WHERE token_hash = ?").get(hashToken(token)) as { id: string } | undefined;
  if (row) revokeSessions([row.id], null);
}

/**
 * Revoke all refresh tokens for a given user.
 */
export function revokeAllUserTokens(userId: string): void {
  revokeSessions([], userId);
}
