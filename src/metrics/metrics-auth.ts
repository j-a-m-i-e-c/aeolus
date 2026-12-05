// Metrics Auth Guard — Bearer token middleware for the /metrics Prometheus endpoint
// This guard is ONLY for the Prometheus scrape endpoint, NOT for /api/metrics/summary (which uses JWT)
import { createHash, timingSafeEqual } from "node:crypto";
import type { Request, Response, NextFunction } from "express";

/** Body returned while no scrape token is configured. Deliberately says nothing about the cause. */
export const METRICS_UNAVAILABLE_BODY = { error: "Metrics are not available" } as const;

/** The configured scrape token, or null when unset or blank. */
export function configuredMetricsToken(env: NodeJS.ProcessEnv = process.env): string | null {
  const token = env.METRICS_TOKEN;
  return token !== undefined && token.trim() !== "" ? token : null;
}

/**
 * Compares two secrets in time independent of where they differ. Both sides are
 * hashed to fixed-length SHA-256 digests first, so inputs of unequal length are
 * compared safely instead of throwing or returning early on the length.
 */
export function tokensMatch(presented: string, expected: string): boolean {
  const a = createHash("sha256").update(presented, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}

/**
 * Guards GET /metrics. The endpoint is closed by default:
 * - METRICS_TOKEN unset or blank: 503 with a non-disclosing body, metrics are never served;
 * - METRICS_TOKEN set: requires `Authorization: Bearer <token>`, else 401.
 *
 * Reads process.env.METRICS_TOKEN on each request so it can be changed at runtime.
 */
export function metricsAuthGuard(
  request: Request,
  response: Response,
  next: NextFunction,
): void {
  const metricsToken = configuredMetricsToken();
  if (metricsToken === null) {
    response.status(503).json(METRICS_UNAVAILABLE_BODY);
    return;
  }
  const authHeader = request.headers.authorization;
  const match = typeof authHeader === "string" ? /^Bearer (.+)$/i.exec(authHeader) : null;
  if (!match || !tokensMatch(match[1], metricsToken)) {
    response.setHeader("WWW-Authenticate", "Bearer");
    response.status(401).json({ error: "Unauthorized" });
    return;
  }
  next();
}
