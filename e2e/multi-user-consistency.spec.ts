// e2e/multi-user-consistency.spec.ts — ADR-0026 simultaneous-client verification.
//
// These tests deliberately start two independent Chromium contexts against the
// same site. Both clients read the same server revision before either writes.
// Exactly one stale write may commit; the other must fail rather than silently
// replacing the first client's work.

import { test, expect, type BrowserContext, type Page, type APIRequestContext } from "@playwright/test";
import { API_URL, BASE_URL, STORAGE_STATE } from "./constants";
import { adminAuth, layoutRevision, projectRevision, withIfMatch } from "./helpers";

const TAB_ID = "tab-e2e-concurrency";
const TAB_NAME = "E2E Concurrency";
const TAB_SLUG = "e2e-concurrency";
const RULE_NAME = "E2E Concurrent Save";

function project(marker: string) {
  return {
    logicEntry: "logic/index.ts",
    uiEntry: null as string | null,
    files: [{ path: "logic/index.ts", content: `export default async function run() { state.set("winner", "${marker}"); }` }],
  };
}

async function seed(request: APIRequestContext) {
  const auth = await adminAuth(request);
  const rules = await (await request.get(`${API_URL}/api/automations`, { headers: auth })).json() as Array<{ id: string; name: string }>;
  let ruleId = rules.find((rule) => rule.name === RULE_NAME)?.id;
  if (ruleId) {
    const revision = await projectRevision(request, ruleId, auth);
    const reset = await request.put(`${API_URL}/api/automations/${ruleId}/project`, {
      headers: withIfMatch(auth, revision), data: project("baseline"),
    });
    expect(reset.ok()).toBeTruthy();
  } else {
    const created = await request.post(`${API_URL}/api/automations`, {
      headers: auth,
      data: { name: RULE_NAME, ruleType: "script", triggerType: "mqtt", triggerTopic: "sensor/e2e/concurrency", project: project("baseline") },
    });
    expect(created.ok()).toBeTruthy();
    ruleId = (await created.json()).id as string;
  }

  const revision = await layoutRevision(request, auth);
  const now = Date.now();
  const layout = await request.put(`${API_URL}/api/layout`, {
    headers: withIfMatch(auth, revision),
    data: {
      tabs: [{ id: TAB_ID, name: TAB_NAME, icon: "code", order: 0, pinned: false, createdAt: now }],
      panes: [{ id: `${TAB_ID}-pane`, tabId: TAB_ID, paneType: "automation", config: { ruleId, ruleName: RULE_NAME }, x: 0, y: 0, w: 12, h: 20, createdAt: now }],
    },
  });
  expect(layout.ok()).toBeTruthy();
  return { auth, ruleId };
}

async function openSecondContext(browser: import("@playwright/test").Browser): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ storageState: STORAGE_STATE, baseURL: BASE_URL });
  return { context, page: await context.newPage() };
}

async function openEditor(page: Page): Promise<void> {
  await page.goto(`/tab/${TAB_SLUG}`);
  await expect(page.getByText(RULE_NAME).first()).toBeVisible({ timeout: 20_000 });
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(page.locator(".monaco-editor").first()).toBeVisible({ timeout: 30_000 });
}

async function replaceLogic(page: Page, marker: string): Promise<void> {
  const source = project(marker).files[0].content;
  await page.locator(".monaco-editor").first().click();
  await page.keyboard.press("Control+A");
  await page.keyboard.insertText(source);
  await expect(page.locator(".monaco-editor").first()).toContainText(marker);
}

async function apiToken(page: Page): Promise<string> {
  return page.evaluate(async (apiUrl) => {
    const response = await fetch(`${apiUrl}/api/auth/refresh`, { method: "POST", credentials: "include" });
    if (!response.ok) throw new Error(`refresh failed: ${response.status}`);
    const body = await response.json() as { accessToken: string };
    return body.accessToken;
  }, API_URL);
}

test.describe("ADR-0026 — simultaneous clients", () => {
  test("two real editors cannot silently overwrite the same Automation Project", async ({ page, browser, request }) => {
    test.slow();
    const seeded = await seed(request);
    const other = await openSecondContext(browser);
    try {
      await Promise.all([openEditor(page), openEditor(other.page)]);
      await replaceLogic(page, "editor-a");
      await replaceLogic(other.page, "editor-b");

      const saveA = page.getByRole("button", { name: "Save Automation", exact: true });
      const saveB = other.page.getByRole("button", { name: "Save Automation", exact: true });
      await Promise.all([saveA.click(), saveB.click()]);

      // One editor returns to status; the stale one stays open with its draft.
      await expect.poll(async () => Number(await saveA.isVisible()) + Number(await saveB.isVisible()), { timeout: 20_000 }).toBe(1);
      const firstLost = await saveA.isVisible();
      const losingPage = firstLost ? page : other.page;
      // A dashboard conflict can also be visible. Only the automation warning counts.
      await expect(losingPage.getByText(/This automation changed (?:in another browser|on the server)/i)).toBeVisible({ timeout: 20_000 });
      await expect(losingPage.locator(".monaco-editor").first()).toContainText(firstLost ? "editor-a" : "editor-b");

      const stored = await (await request.get(`${API_URL}/api/automations/${seeded.ruleId}/project`, { headers: seeded.auth })).json() as { files: Array<{ path: string; content: string }> };
      const source = stored.files.find((file) => file.path === "logic/index.ts")!.content;
      expect(source).toBe(project(firstLost ? "editor-b" : "editor-a").files[0].content);
    } finally {
      await other.context.close();
    }
  });

  test("two browser layout writes from the same revision produce one commit and one conflict", async ({ page, browser, request }) => {
    await seed(request);
    const other = await openSecondContext(browser);
    try {
      await Promise.all([page.goto(`/tab/${TAB_SLUG}`), other.page.goto(`/tab/${TAB_SLUG}`)]);
      const [tokenA, tokenB] = await Promise.all([apiToken(page), apiToken(other.page)]);
      const response = await request.get(`${API_URL}/api/layout`, { headers: await adminAuth(request) });
      expect(response.ok()).toBeTruthy();
      const baseline: { revision: number; tabs: Array<{ id: string }>; panes: unknown[] } = await response.json();
      expect(baseline.tabs.some(tab => tab.id === TAB_ID)).toBe(true);

      const write = (target: Page, token: string, suffix: string) => target.evaluate(async ({ apiUrl, token, baseline, tabId, suffix }) => {
        const tabs = baseline.tabs.map(tab => tab.id === tabId ? { ...tab, name: `E2E Concurrency ${suffix}` } : tab);
        const response = await fetch(`${apiUrl}/api/layout`, {
          method: "PUT",
          headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}`, "If-Match": `"${baseline.revision}"` },
          body: JSON.stringify({ tabs, panes: baseline.panes }),
        });
        return response.status;
      }, { apiUrl: API_URL, token, baseline, tabId: TAB_ID, suffix });

      const statuses = await Promise.all([write(page, tokenA, "A"), write(other.page, tokenB, "B")]);
      expect(statuses.sort((a, b) => a - b)).toEqual([200, 409]);
    } finally {
      await other.context.close();
    }
  });

  test("a stale browser cannot delete an automation after another browser advances its revision", async ({ page, browser, request }) => {
    const seeded = await seed(request);
    const other = await openSecondContext(browser);
    try {
      await Promise.all([page.goto(`/tab/${TAB_SLUG}`), other.page.goto(`/tab/${TAB_SLUG}`)]);
      const auth = await adminAuth(request);
      const baselineRevision = await projectRevision(request, seeded.ruleId, auth);
      const advanced = await request.put(`${API_URL}/api/automations/${seeded.ruleId}/project`, {
        headers: withIfMatch(auth, baselineRevision),
        data: project("advanced-before-delete"),
      });
      expect(advanced.ok()).toBeTruthy();

      const staleDelete = await request.delete(`${API_URL}/api/automations/${seeded.ruleId}`, {
        headers: withIfMatch(auth, baselineRevision),
      });
      expect(staleDelete.status()).toBe(409);

      const stillThere = await request.get(`${API_URL}/api/automations/${seeded.ruleId}/project`, { headers: auth });
      expect(stillThere.ok()).toBeTruthy();
    } finally {
      await other.context.close();
    }
  });
  test("a stale dashboard cannot combine old trigger metadata with a newer project revision", async ({ page, request }) => {
    test.slow();
    const { auth, ruleId } = await seed(request);
    // Miss the other editor's change notification. All reads and writes use
    // the real API, including the project read after clicking Edit.
    await page.routeWebSocket(/\/ws(?:\?|$)/, () => {});
    await page.goto(`/tab/${TAB_SLUG}`);
    const edit = page.getByRole("button", { name: "Edit", exact: true });
    await expect(edit).toBeVisible();

    const url = `${API_URL}/api/automations/${ruleId}`;
    const before = await projectRevision(request, ruleId, auth);
    const updated = {
      name: `Edited ${ruleId}`, triggerType: "mqtt", triggerTopic: "sensor/e2e/updated",
      project: project("changed-before-open"),
    };
    const advanced = await request.put(url, { headers: withIfMatch(auth, before), data: updated });
    expect(advanced.ok()).toBe(true);
    try {
      const revision = await projectRevision(request, ruleId, auth);
      expect(revision).toBeGreaterThan(before);

      await edit.click();
      await expect(page.getByText(/automation changed while loading/i)).toBeVisible();
      await expect(page.getByText("MQTT · sensor/e2e/updated")).toBeVisible();
      await expect(page.getByRole("button", { name: "Save Automation", exact: true })).toHaveCount(0);
      expect(await projectRevision(request, ruleId, auth)).toBe(revision);

      await edit.click();
      await expect(page.getByPlaceholder("Automation name")).toHaveValue(updated.name);
      await expect(page.locator(".monaco-editor").first()).toBeVisible({ timeout: 30_000 });
      const saved = page.waitForResponse(res => res.url() === url && res.request().method() === "PUT");
      await page.getByRole("button", { name: "Save Automation", exact: true }).click();
      const response = await saved;
      expect(response.ok()).toBe(true);
      expect(response.request().headers()["if-match"]).toBe(`"${revision}"`);
      expect(response.request().postDataJSON()).toMatchObject(updated);
      const stored = await request.get(`${url}/project`, { headers: auth });
      expect(stored.ok()).toBe(true);
      expect(await stored.json()).toMatchObject(updated.project);
    } finally {
      // The shared fixture is looked up by name on subsequent runs.
      const current = await projectRevision(request, ruleId, auth);
      const reset = await request.put(url, {
        headers: withIfMatch(auth, current),
        data: { name: RULE_NAME, triggerType: "mqtt", triggerTopic: "sensor/e2e/concurrency", project: project("baseline") },
      });
      expect(reset.ok()).toBe(true);
    }
  });

});
