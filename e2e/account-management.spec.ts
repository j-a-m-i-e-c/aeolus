import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { API_URL } from "./constants";
import { adminAuth, ensureAdmin } from "./helpers";

test("a lost group acknowledgement refreshes the options without replaying the write or losing a user draft", async ({ page, request }) => {
  await ensureAdmin(page);
  const headers = await adminAuth(request);
  const groups = `${API_URL}/api/auth/groups`;
  const name = `Test group ${randomUUID().slice(0, 12)}`;
  let groupId: string | undefined;
  let writes = 0;

  await page.route(groups, async route => {
    if (route.request().method() !== "POST") return route.continue();
    writes++;
    // Commit through the real API, then drop only the browser's reply.
    const response = await route.fetch();
    if (response.status() !== 201) return route.fulfill({ response });
    groupId = (await response.json() as { id: string }).id;
    await route.abort("failed");
  });

  try {
    await page.goto("/security");
    await page.getByRole("button", { name: "Add User" }).click();
    const draft = page.getByPlaceholder("username", { exact: true });
    await draft.fill("unfinished-user");
    await page.getByRole("button", { name: "Add Group" }).click();
    const form = page.getByRole("heading", { name: "Create Group" }).locator("..");
    await form.getByPlaceholder("e.g. Family, Guests").fill(name);
    await form.getByRole("button", { name: "Create", exact: true }).click();

    await expect(page.getByRole("alert").filter({ hasText: name })).toContainText("Could not confirm");
    const group = page.getByRole("combobox", { name: "Group", exact: true });
    await expect(group.getByRole("option", { name, exact: true })).toHaveCount(1);
    await group.selectOption({ label: name });
    await expect(draft).toHaveValue("unfinished-user");
    expect(writes).toBe(1);
    expect(groupId).toBeTruthy();
  } finally {
    if (groupId) {
      const result = await request.delete(`${groups}/${encodeURIComponent(groupId)}`, { headers });
      expect(result.ok()).toBeTruthy();
    }
  }
});
