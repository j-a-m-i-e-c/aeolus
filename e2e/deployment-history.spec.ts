// e2e/deployment-history.spec.ts — F2-D3 in a real browser against the disposable stack:
// edit an Automation Project, break it, see the failure, open its deployment history,
// review the earlier version and its diff, restore it with a note, and see the restored
// version running, while the published Project API serves exactly what it served before.
//
// Setup uses the API for what is not under test (creating the automation, publishing its
// API, a client with one key and grant, the pane). A previous run's automation and client
// are removed first, so the run starts from version 1 every time.
import { test, expect, type APIRequestContext, type Page } from "@playwright/test";
import { API_URL } from "./constants";
import { adminAuth, ensureAdmin, layoutRevision, projectRevision, withIfMatch } from "./helpers";
import { scrubCredentials } from "./credential-safety";

// The run handles an API key: no traces, videos or automatic screenshots (see
// e2e/credential-safety.ts). Playwright accepts these only at the top level.
test.use({ trace: "off", video: "off", screenshot: "off" });

const TAB_ID = "tab-e2e-history";
const TAB_NAME = "E2E History";
const TAB_SLUG = "e2e-history";
const RULE_NAME = "E2E Deployment History";
const CLIENT_NAME = "E2E history reader";
const ROUTES = { version: 1, routes: [{ id: "version", method: "GET", path: "/version", handler: "version", response: { type: "object" } }] };
const WORKING_LOGIC = `export default async function run() {\n  state.set("health", "ok");\n}`;
// No braces: Monaco auto-closes them as the text goes in, which would not compile.
const BROKEN_LOGIC = `export default async () => Promise.reject(new Error("broken on purpose"));`;
const PROJECT = {
  logicEntry: "logic/index.ts",
  uiEntry: null,
  files: [
    { path: "logic/index.ts", content: WORKING_LOGIC },
    { path: "api/routes.json", content: JSON.stringify(ROUTES) },
    { path: "api/handlers.ts", content: `export function version() { return { served: "approved snapshot" }; }` },
  ],
};

interface Seeded { ruleId: string; auth: { Authorization: string }; slug: string; key: string; clientId: string; snapshotId: string }

async function removePrevious(request: APIRequestContext, auth: { Authorization: string }): Promise<void> {
  const rules = await (await request.get(`${API_URL}/api/automations`, { headers: auth })).json() as Array<{ id: string; name: string }>;
  for (const rule of rules.filter((candidate) => candidate.name === RULE_NAME)) {
    const revision = await projectRevision(request, rule.id, auth);
    const removed = await request.delete(`${API_URL}/api/automations/${rule.id}`, { headers: withIfMatch(auth, revision) });
    expect(removed.ok(), `delete failed: ${removed.status()}`).toBeTruthy();
  }
  await retireClients(request, auth);
}

/** Revoke every key of this spec's clients and disable them. */
async function retireClients(request: APIRequestContext, auth: { Authorization: string }): Promise<void> {
  const listed = await (await request.get(`${API_URL}/api/project-apis/clients`, { headers: auth })).json() as { clients: Array<{ id: string; name: string; status: string }> };
  for (const client of listed.clients.filter((candidate) => candidate.name === CLIENT_NAME)) {
    const detail = await (await request.get(`${API_URL}/api/project-apis/clients/${client.id}`, { headers: auth })).json() as { credentials: Array<{ id: string; revokedAt: number | null }> };
    for (const credential of detail.credentials.filter((candidate) => candidate.revokedAt === null)) {
      expect((await request.post(`${API_URL}/api/project-apis/clients/${client.id}/keys/${credential.id}/revoke`, { headers: auth })).ok()).toBeTruthy();
    }
    if (client.status !== "disabled") expect((await request.post(`${API_URL}/api/project-apis/clients/${client.id}/disable`, { headers: auth })).ok()).toBeTruthy();
  }
}

async function seed(request: APIRequestContext): Promise<Seeded> {
  const auth = await adminAuth(request);
  await removePrevious(request, auth);
  const created = await request.post(`${API_URL}/api/automations`, {
    headers: auth,
    data: { name: RULE_NAME, ruleType: "script", triggerType: "mqtt", triggerTopic: "sensor/e2e/history", project: PROJECT },
  });
  expect(created.ok(), `create failed: ${created.status()} ${await created.text()}`).toBeTruthy();
  const ruleId = (await created.json()).id as string;

  // Publish its API and give one client one key and one grant.
  const slug = `e2e-history-${Date.now().toString(36)}`;
  expect((await request.put(`${API_URL}/api/project-apis/${ruleId}/slug`, { headers: auth, data: { slug } })).ok()).toBeTruthy();
  const reviewed = await (await request.get(`${API_URL}/api/project-apis/${ruleId}`, { headers: auth })).json() as { declared: { contentHash: string } };
  const published = await request.post(`${API_URL}/api/project-apis/${ruleId}/publish`, { headers: auth, data: { contentHash: reviewed.declared.contentHash } });
  expect(published.status(), await published.text()).toBe(201);
  const snapshotId = (await published.json()).id as string;
  const client = await (await request.post(`${API_URL}/api/project-apis/clients`, { headers: auth, data: { name: CLIENT_NAME } })).json() as { id: string };
  const issued = await (await request.post(`${API_URL}/api/project-apis/clients/${client.id}/keys`, { headers: auth, data: {} })).json() as { key: string };
  expect((await request.post(`${API_URL}/api/project-apis/${ruleId}/grants`, { headers: auth, data: { clientId: client.id, routeId: "version" } })).status()).toBe(201);

  const now = new Date().toISOString();
  const layout = await request.put(`${API_URL}/api/layout`, {
    headers: withIfMatch(auth, await layoutRevision(request, auth)),
    data: {
      tabs: [{ id: TAB_ID, name: TAB_NAME, icon: "history", order: 0, pinned: false, createdAt: now }],
      panes: [{ id: `${TAB_ID}-pane-0`, tabId: TAB_ID, x: 0, y: 0, w: 12, h: 24, createdAt: now, paneType: "automation", config: { ruleId, ruleName: RULE_NAME } }],
    },
  });
  expect(layout.ok(), `layout failed: ${layout.status()}`).toBeTruthy();
  return { ruleId, auth, slug, key: issued.key, clientId: client.id, snapshotId };
}

/** What a caller of the published API gets, and the publication state, without printing the key. */
async function publishedState(request: APIRequestContext, seeded: Seeded) {
  const served = await request.get(`${API_URL}/api/exposed/v1/${seeded.slug}/version`, { headers: { Authorization: `Bearer ${seeded.key}` } });
  const api = await (await request.get(`${API_URL}/api/project-apis/${seeded.ruleId}`, { headers: seeded.auth })).json() as { published: { id: string; contentHash: string } | null };
  return { status: served.status(), body: await served.json(), snapshotId: api.published?.id ?? null, contentHash: api.published?.contentHash ?? null };
}

async function fire(request: APIRequestContext, seeded: Seeded): Promise<void> {
  const fired = await request.post(`${API_URL}/api/automations/${seeded.ruleId}/fire`, { headers: seeded.auth, data: {} });
  expect(fired.status(), `fire failed: ${fired.status()}`).toBeLessThan(500);
}

/** Replace the logic entry's source in the editor and save it. */
async function saveLogic(page: Page, source: string): Promise<void> {
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(page.locator(".monaco-editor").first()).toBeVisible({ timeout: 30_000 });
  await page.getByRole("button", { name: "Logic", exact: true }).click();
  await page.locator(".monaco-editor").first().click();
  await page.keyboard.press("Control+A");
  await page.keyboard.press("Delete");
  await page.keyboard.insertText(source);
  await page.getByRole("button", { name: "Save Automation", exact: true }).click();
  await expect(page.getByRole("button", { name: "History", exact: true })).toBeVisible({ timeout: 20_000 });
}

test.describe("Deployment history", () => {
  // The key never enters the page here, but a failure snapshot must not be able to
  // record one whatever the page shows: scrub before the page closes.
  test.afterEach(async ({ page }, testInfo) => {
    if (testInfo.status !== testInfo.expectedStatus) await scrubCredentials(page).catch(() => undefined);
  });
  test.afterAll(async ({ request }) => {
    await retireClients(request, await adminAuth(request));
  });

  test("edit, break, restore an earlier version with a note, and keep the published API unchanged", async ({ page, request }) => {
    test.slow(); // Monaco, a compile per save and per preview, and several round trips.
    await ensureAdmin(page);
    const seeded = await seed(request);
    const before = await publishedState(request, seeded);
    expect(before).toMatchObject({ status: 200, body: { served: "approved snapshot" }, snapshotId: seeded.snapshotId });

    // ── Edit and break it ──
    await page.goto(`/tab/${TAB_SLUG}`);
    await expect(page.getByText(RULE_NAME).first()).toBeVisible({ timeout: 20_000 });
    await saveLogic(page, BROKEN_LOGIC);

    // ── See the failure ──
    await fire(request, seeded);
    await expect(page.getByText(/broken on purpose/).first()).toBeVisible({ timeout: 20_000 });

    // ── Open the history ──
    await page.getByRole("button", { name: "History", exact: true }).click();
    const dialog = page.getByRole("dialog", { name: "Deployment history" });
    await expect(dialog).toBeVisible();
    const versions = dialog.getByRole("list", { name: "Versions" });
    await expect(versions.locator('[data-generation="2"]')).toContainText("Active");
    await expect(versions.locator('[data-generation="1"]')).toContainText("Created");

    // ── Preview version 1: what changes, and what does not ──
    await dialog.getByRole("button", { name: "Review version 1" }).click();
    const review = dialog.getByRole("region", { name: "Restore version 1" });
    await expect(review.getByText(/Readings, automation state, execution and command history/)).toBeVisible({ timeout: 20_000 });
    await expect(review.getByText(/Callers keep getting the published API snapshot, which matches/)).toBeVisible();
    await review.getByRole("button", { name: /logic\/index\.ts/ }).click();
    const diff = review.getByLabel("Changes to logic/index.ts");
    await expect(diff.locator('[data-diff="removed"]').filter({ hasText: "broken on purpose" })).toBeVisible();
    await expect(diff.locator('[data-diff="added"]').filter({ hasText: 'state.set("health", "ok")' })).toBeVisible();

    // ── Restore it, with a note ──
    await review.getByPlaceholder(/Why this version is being restored/).fill("Version 2 throws on every run");
    await review.getByRole("button", { name: "Restore version 1" }).click();
    await expect(dialog.getByText("Version 1 was restored as version 3. Running version 3.")).toBeVisible({ timeout: 60_000 });
    const restored = versions.locator('[data-generation="3"]');
    await expect(restored).toContainText("Active");
    await expect(restored).toContainText("Restored from version 1");
    await expect(restored).toContainText("Version 2 throws on every run");
    await dialog.getByRole("button", { name: "Close", exact: true }).first().click();
    await expect(dialog).toBeHidden();

    // ── The restored version runs ──
    const project = await (await request.get(`${API_URL}/api/automations/${seeded.ruleId}/project`, { headers: seeded.auth })).json() as { files: Array<{ path: string; content: string }> };
    expect(project.files.find((file) => file.path === "logic/index.ts")?.content).toBe(WORKING_LOGIC);
    await fire(request, seeded);
    await expect.poll(async () => {
      const history = await (await request.get(`${API_URL}/api/automations/history?ruleId=${seeded.ruleId}&limit=1`, { headers: seeded.auth })).json() as Array<{ success?: boolean; deploymentGeneration?: number }>;
      return history[0] ? { success: history[0].success, generation: history[0].deploymentGeneration } : null;
    }, { timeout: 20_000 }).toEqual({ success: true, generation: 3 });

    // ── The published API is exactly as it was ──
    expect(await publishedState(request, seeded)).toEqual(before);
  });
});
