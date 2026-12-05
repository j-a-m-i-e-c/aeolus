// src/auth/token-generation.ts — when the token service must reload what it caches (H3b).
//
// The token service caches the JWT signing secret and the "not before" time below for
// the life of the process. When the machine-access journal ends dashboard authority
// after a restore, it changes both in the database and bumps the generation, so the
// next signature or verification reads them again. A leaf module, so the journal and
// the token service do not import each other.

/** system_settings key: access tokens issued (iat) before this epoch-millisecond time are refused. */
export const TOKENS_NOT_BEFORE_SETTING = "auth_tokens_not_before";

let generation = 0;

/** Make the token service reload its signing secret and not-before time. */
export function invalidateTokenCache(): void {
  generation += 1;
}

export function tokenCacheGeneration(): number {
  return generation;
}
