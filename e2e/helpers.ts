// e2e/helpers.ts — Shared actions for the e2e specs.

import { expect, type APIRequestContext, type Page } from "@playwright/test";
import { ADMIN, API_URL } from "./constants";

/**
 * A cached admin bearer token for API-level setup.
 *
 * POST /api/auth/login is rate limited to 5 requests per minute per IP
 * (auth.routes.ts loginRateLimiter) — a deliberate security control, not a test
 * obstacle. Specs used to open a fresh API login for every seeding step, which on
 * a fast machine pushed the run over that cap and produced 429s that surface as
 * unrelated-looking UI failures several tests later.
 *
 * So this mints a token the way the SPA does: POST /api/auth/refresh, carrying the
 * httpOnly cookie that auth.setup.ts saved. The `request` fixture inherits the
 * project's storageState, so the cookie is already there. Refresh spends only
 * the global request budget. Falling back to /login keeps the helper usable
 * in contexts without saved state.
 *
 * Safe to cache: workers is 1 (playwright.config.ts) and the token outlives a run.
 */
let cachedAdminToken: string | undefined;

/** Bearer token for the admin, spending no login budget when a session exists. */
export async function adminToken(request: APIRequestContext): Promise<string> {
  if (cachedAdminToken) return cachedAdminToken;

  const refreshed = await request.post(`${API_URL}/api/auth/refresh`);
  if (refreshed.ok()) {
    cachedAdminToken = (await refreshed.json()).accessToken as string;
    return cachedAdminToken;
  }

  const res = await request.post(`${API_URL}/api/auth/login`, {
    data: { username: ADMIN.username, password: ADMIN.password },
  });
  expect(res.ok(), `admin login failed: ${res.status()} ${await res.text()}`).toBeTruthy();
  cachedAdminToken = (await res.json()).accessToken as string;
  return cachedAdminToken;
}

/** Authorization header for the admin, reusing the cached token. */
export async function adminAuth(request: APIRequestContext): Promise<{ Authorization: string }> {
  return { Authorization: `Bearer ${await adminToken(request)}` };
}

/** True when the backend has no admin yet (first-run). */
export async function isFreshBackend(page: Page): Promise<boolean> {
  const res = await page.request.get(`${API_URL}/api/auth/status`);
  if (!res.ok()) return false;
  const body = (await res.json()) as { needsSetup?: boolean };
  return body.needsSetup === true;
}

/** Run the first-run setup flow: create the admin and land on the dashboard. */
export async function createAdmin(page: Page): Promise<void> {
  await page.goto("/");
  await expect(
    page.getByRole("heading", { name: "Create Admin Account" }),
  ).toBeVisible();
  await page.locator("#setup-username").fill(ADMIN.username);
  await page.locator("#setup-password").fill(ADMIN.password);
  await page.locator("#setup-confirm-password").fill(ADMIN.password);
  await page.getByRole("button", { name: "Create Account" }).click();
  await expect(page).toHaveURL(/\/dashboard/);
  await page.waitForLoadState("networkidle");
}

/** Log in as the admin and land on the dashboard (assumes an admin exists). */
export async function login(page: Page): Promise<void> {
  await page.goto("/");
  await page.waitForLoadState("networkidle");

  // Already on dashboard (session restored)
  if (page.url().includes("/dashboard")) return;

  const loginVisible = await page.getByText("Sign in to your dashboard").isVisible({ timeout: 5000 }).catch(() => false);
  if (!loginVisible) {
    await page.waitForTimeout(1000);
    return;
  }

  await page.locator("#login-username").fill(ADMIN.username);
  await page.locator("#login-password").fill(ADMIN.password);
  await page.getByRole("button", { name: "Sign In" }).click();
  await page.waitForURL((url) => !url.pathname.includes("login"), { timeout: 15000 }).catch(() => {});
  await page.waitForTimeout(500);
}

/**
 * Get to an authenticated dashboard regardless of DB state.
 */
export async function ensureAdmin(page: Page): Promise<void> {
  if (await isFreshBackend(page)) {
    await createAdmin(page);
  } else {
    await login(page);
  }
}

/** Current server-owned dashboard layout revision for optimistic concurrency. */
export async function layoutRevision(
  request: APIRequestContext,
  headers: Record<string, string>,
): Promise<number> {
  const res = await request.get(`${API_URL}/api/layout`, { headers });
  expect(res.ok(), `layout read failed: ${res.status()} ${await res.text()}`).toBeTruthy();
  const revision = (await res.json() as { revision?: number }).revision;
  expect(Number.isInteger(revision), "layout response must include an integer revision").toBeTruthy();
  return revision as number;
}

/** Current server-owned Automation Project revision for optimistic concurrency. */
export async function projectRevision(
  request: APIRequestContext,
  automationId: string,
  headers: Record<string, string>,
): Promise<number> {
  const res = await request.get(`${API_URL}/api/automations/${automationId}/project`, { headers });
  expect(res.ok(), `project read failed: ${res.status()} ${await res.text()}`).toBeTruthy();
  const revision = (await res.json() as { revision?: number }).revision;
  expect(Number.isInteger(revision), "project response must include an integer revision").toBeTruthy();
  return revision as number;
}

export function withIfMatch(headers: Record<string, string>, revision: number): Record<string, string> {
  return { ...headers, "If-Match": `"${revision}"` };
}
