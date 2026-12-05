import { z } from "zod";

/** The format is checked again by the store; this bounds the input. */
export const slugBodySchema = z.object({
  slug: z.string().min(3).max(48),
  reclaim: z.boolean().optional(),
}).strict();

export const publishBodySchema = z.object({
  contentHash: z.string().regex(/^[0-9a-f]{64}$/, "contentHash must be the SHA-256 hex digest returned by GET"),
}).strict();

export const auditQuerySchema = z.object({
  apiId: z.string().min(1).max(64).optional(),
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(200).optional(),
}).strict();

export const clientBodySchema = z.object({ name: z.string().min(1).max(100) }).strict();

/** Expiry as a millisecond timestamp, or null/absent for a key that does not expire. */
export const issueKeyBodySchema = z.object({ expiresAt: z.number().int().positive().nullable().optional() }).strict();

/**
 * `expiresAt` is the replacement key's expiry and must be given: a millisecond
 * timestamp, or null for none. It is never copied from the old key.
 * `overlapSeconds` is how long the old key keeps working: 0 (default) revokes it at once.
 */
export const rotateKeyBodySchema = z.object({
  expiresAt: z.number().int().positive().nullable(),
  overlapSeconds: z.number().int().min(0).max(7 * 24 * 3600).optional(),
}).strict();

/**
 * A test request through the real /api/exposed pipeline, made by the server over
 * loopback. `key` is used for that one request and is never stored, logged or audited.
 */
export const tryRequestBodySchema = z.object({
  routeId: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
  params: z.record(z.string().regex(/^[a-zA-Z][a-zA-Z0-9_]{0,63}$/), z.string().min(1).max(128)).optional(),
  key: z.string().min(1).max(200),
}).strict();

export const grantBodySchema = z.object({
  clientId: z.string().min(1).max(64),
  routeId: z.string().regex(/^[a-z][a-z0-9-]{0,62}$/),
}).strict();
/**
 * Access recovery revokes every machine credential and grant (H3a). The confirmation is a
 * fixed phrase, so no accidental or replayed empty request can trigger it; replacing an
 * untrusted access journal is a second, separate consent.
 */
export const ACCESS_RECOVERY_CONFIRMATION = "revoke-all-machine-access";
export const accessRecoveryBodySchema = z.object({
  confirm: z.literal(ACCESS_RECOVERY_CONFIRMATION),
  discardUntrustedJournal: z.boolean().optional(),
}).strict();
