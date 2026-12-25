import { randomUUID } from "node:crypto";
import { expect, test, type Page } from "@playwright/test";
import { API_URL, BASE_URL } from "./constants";
import { enterSecret } from "./credential-safety";
import { adminAuth, withIfMatch } from "./helpers";

// Keep the reader's one-time credentials out of browser recordings.
test.use({ trace: "off", video: "off", screenshot: "off" });

const navigation = (page: Page) => page.getByRole("complementary", { name: "Aeolus navigation" });

test("a reader can reopen the assigned dashboard without other tabs or admin controls", async ({ browser, page, request }) => {
  const headers = await adminAuth(request);
  const layout = `${API_URL}/api/layout`;
  const groups = `${API_URL}/api/auth/groups`;
  const users = `${API_URL}/api/auth/users`;
  const before = await request.get(layout, { headers });
  expect(before.ok()).toBeTruthy();
  const { revision, tabs, panes } = await before.json() as { revision: number; tabs: unknown[]; panes: unknown[] };
  expect(Number.isInteger(revision)).toBe(true);

  const run = randomUUID().slice(0, 12);
  const username = `reader-${run}`;
  const password = randomUUID();
  const createdAt = Date.now();
  const [shared, privateTab] = ["Shared", "Private"].map((label, i) => ({
    id: `tab-${run}-${i}`, name: `${label} ${run}`, icon: "activity", order: tabs.length + i, pinned: false, createdAt,
  }));
  const pane = {
    id: `pane-${run}`, tabId: shared.id, paneType: "event-log", config: { ruleName: `Activity ${run}` },
    x: 0, y: 0, w: 12, h: 5, createdAt,
  };
  let installedRevision: number | undefined;
  let groupId: string | undefined;
  let userId: string | undefined;
  try {
    const saved = await request.put(layout, {
      headers: withIfMatch(headers, revision),
      data: { tabs: [...tabs, shared, privateTab], panes: [...panes, pane] },
    });
    expect(saved.ok()).toBeTruthy();
    installedRevision = (await saved.json()).revision;
    expect(Number.isInteger(installedRevision)).toBe(true);
    const group = await request.post(groups, {
      headers, data: { name: `Readers ${run}`, tabAssignments: [{ tabId: shared.id, permission: "read" }] },
    });
    expect(group.status()).toBe(201);
    groupId = (await group.json()).id;
    const user = await request.post(users, { headers, data: { username, password, groupId, role: "user" } });
    expect(user.status()).toBe(201);
    userId = (await user.json()).id;

    // Prove that the other tab and authoring controls exist on this same layout.
    await page.goto(`/tab/shared-${run}`);
    const admin = navigation(page);
    await expect(admin.getByText(privateTab.name, { exact: true })).toBeVisible();
    await expect(admin.getByText("Security", { exact: true })).toBeVisible();
    await expect(admin.getByText("Library", { exact: true })).toBeVisible();
    await expect(admin.getByRole("button", { name: "Add Tab" })).toBeVisible();
    await expect(page.getByTitle("Pane settings")).toBeVisible();
    await expect(page.getByRole("button", { name: "New Automation" })).toBeVisible();

    // Never replace the admin refresh cookie used by the rest of the suite.
    const isolated = await browser.newContext({ baseURL: BASE_URL, storageState: { cookies: [], origins: [] } });
    try {
      const reader = await isolated.newPage();
      await reader.goto("/");
      await reader.locator("#login-username").fill(username);
      await enterSecret(reader.locator("#login-password"), password);
      await reader.getByRole("button", { name: "Sign In" }).click();
      const nav = navigation(reader);
      await nav.getByText(shared.name, { exact: true }).click();

      const checkReader = async () => {
        await expect(nav.getByText(username, { exact: true })).toBeVisible();
        await expect(nav.getByText(shared.name, { exact: true })).toBeVisible();
        await expect(reader.getByText(pane.config.ruleName, { exact: true })).toBeVisible();
        await expect(reader.getByRole("button", { name: /^Event Log/i })).toBeVisible();
        for (const name of [privateTab.name, "Security", "Library"]) {
          await expect(nav.getByText(name, { exact: true })).toHaveCount(0);
        }
        await expect(nav.getByRole("button", { name: "Add Tab" })).toHaveCount(0);
        await expect(reader.getByTitle("Pane settings")).toHaveCount(0);
        await expect(reader.getByRole("button", { name: "New Automation" })).toHaveCount(0);
      };
      await checkReader();
      await reader.reload();
      await checkReader();
    } finally {
      await isolated.close();
    }
  } finally {
    if (userId) expect.soft((await request.delete(`${users}/${userId}`, { headers })).ok()).toBeTruthy();
    if (groupId) expect.soft((await request.delete(`${groups}/${groupId}`, { headers })).ok()).toBeTruthy();
    if (installedRevision !== undefined) {
      const restored = await request.put(layout, { headers: withIfMatch(headers, installedRevision), data: { tabs, panes } });
      expect.soft(restored.ok()).toBeTruthy();
    }
  }
});
