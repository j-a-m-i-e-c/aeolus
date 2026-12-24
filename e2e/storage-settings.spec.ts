import { test, expect } from "@playwright/test";
import { API_URL } from "./constants";
import { adminAuth } from "./helpers";

test("a failed refresh cannot make the next settings edit reinstate an old record limit", async ({ page, request }) => {
  const headers = await adminAuth(request);
  const store = `${API_URL}/api/data-store`;
  const url = `${store}/config`;
  const getConfig = async () => {
    const response = await request.get(url, { headers });
    expect(response.ok()).toBeTruthy();
    return response.json();
  };
  const { enabled, maxStorageMb, maxRecordsPerCollection, maxCollections } = await getConfig();
  const before = { maxStorageMb, maxRecordsPerCollection, maxCollections };
  const start = { maxStorageMb, maxRecordsPerCollection: 1_000, maxCollections: 50 };
  const setup = enabled
    ? await request.put(url, { headers, data: start })
    : await request.post(`${store}/enable`, { headers, data: start });
  expect(setup.ok()).toBeTruthy();

  const changes: unknown[] = [];
  const settings = page.getByRole("button", { name: "Storage Settings" });
  const save = async () => {
    await page.getByRole("button", { name: "Save Changes" }).click();
    await page.getByRole("button", { name: "Apply Changes" }).click();
  };
  try {
    await page.goto("/data-store");
    await settings.click();
    const records = page.getByLabel("Max Records Per Collection");
    await expect(records).toHaveValue("1000");

    // Only the first post-commit read fails. Both PUTs reach the disposable server.
    let failRead = true;
    await page.route("**/api/data-store/config", async route => {
      if (route.request().method() === "PUT") changes.push(route.request().postDataJSON());
      else if (changes.length && failRead) {
        failRead = false;
        await route.fulfill({ status: 503, json: { error: "Unavailable" } });
        return;
      }
      await route.continue();
    });
    await records.fill("100000");
    await save();
    const refresh = page.getByRole("button", { name: "Refresh configuration" });
    await expect(refresh).toBeVisible();
    await page.getByRole("button", { name: "Collections", exact: true }).click();
    await settings.click();
    await expect(records).toBeDisabled();
    await expect(page.getByRole("button", { name: "Save Changes" })).toBeDisabled();
    await refresh.click();
    await expect(refresh).toBeHidden();
    await expect(records).toHaveValue("100000");

    await page.getByLabel("Max Collections", { exact: true }).fill("60");
    await save();
    await expect.poll(getConfig).toMatchObject({ maxRecordsPerCollection: 100_000, maxCollections: 60 });
    expect(changes).toEqual([{ maxRecordsPerCollection: 100_000 }, { maxCollections: 60 }]);
  } finally {
    expect.soft((await request.put(url, { headers, data: before })).ok()).toBeTruthy();
    if (!enabled) expect.soft((await request.post(`${store}/disable`, { headers })).ok()).toBeTruthy();
  }
});
