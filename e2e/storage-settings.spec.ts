import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { test, expect, type APIRequestContext } from "@playwright/test";
import { API_URL } from "./constants";
import { adminAuth } from "./helpers";

const store = `${API_URL}/api/data-store`;

async function prepareStorage(request: APIRequestContext) {
  const headers = await adminAuth(request);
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

  const restore = async () => {
    expect.soft((await request.put(url, { headers, data: before })).ok()).toBeTruthy();
    if (!enabled) expect.soft((await request.post(`${store}/disable`, { headers })).ok()).toBeTruthy();
  };
  return { headers, url, getConfig, restore };
}

test("a failed refresh cannot make the next settings edit reinstate an old record limit", async ({ page, request }) => {
  const { getConfig, restore } = await prepareStorage(request);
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
    await restore();
  }
});

test("a stale settings save leaves the newer limit intact and shows the unsaved proposal", async ({ page, request }) => {
  const { headers, url, getConfig, restore } = await prepareStorage(request);
  try {
    await page.goto("/data-store");
    await page.getByRole("button", { name: "Storage Settings" }).click();
    const limit = page.getByLabel("Max Collections", { exact: true });
    await expect(limit).toHaveValue("50");
    await limit.fill("60");
    await page.getByRole("button", { name: "Save Changes" }).click();

    const changed = await request.put(url, { headers, data: { maxCollections: 70 } });
    expect(changed.ok()).toBeTruthy();
    const writes: number[] = [];
    page.on("response", response => {
      if (response.url() === url && response.request().method() === "PUT") writes.push(response.status());
    });
    await page.getByRole("button", { name: "Apply Changes" }).click();
    const conflict = page.getByRole("alert").filter({ hasText: "Storage settings changed" });
    await expect(conflict).toContainText("60");
    await expect(limit).toHaveValue("70");
    expect((await getConfig()).maxCollections).toBe(70);
    expect(writes).toEqual([409]);
  } finally {
    await restore();
  }
});

test("a missed deletion notification cannot let a stale confirmation delete a replacement collection", async ({ page, request }) => {
  const { headers, restore } = await prepareStorage(request);
  const name = `replace-${randomUUID()}`;
  const url = `${store}/collections/${name}`;
  try {
    const created = await request.post(`${store}/collections`, { headers, data: { name } });
    expect(created.status()).toBe(201);
    // Lose only the live notification. All reads and mutations use the real server.
    await page.routeWebSocket(/\/ws(?:\?|$)/, () => {});
    await page.goto("/data-store");
    await page.getByRole("button", { name: /^Collections\b/ }).click();
    await page.getByRole("button", { name }).click();
    await page.getByRole("button", { name: "Delete", exact: true }).click();
    const confirm = page.getByRole("button", { name: "Delete Forever" });
    await expect(confirm).toBeVisible();

    expect((await request.delete(url, { headers })).ok()).toBeTruthy();
    const replacement = await request.post(`${url}/records`, { headers, data: { payload: { reading: 42 } } });
    expect(replacement.status()).toBe(201);
    const conflict = page.waitForResponse(response => response.url() === url && response.request().method() === "DELETE");
    await confirm.click();
    expect((await conflict).status()).toBe(409);
    await expect(confirm).toBeHidden();
    const kept = await request.get(`${url}/records`, { headers });
    expect(kept.ok()).toBeTruthy();
    expect((await kept.json()).records).toMatchObject([{ payload: { reading: 42 } }]);
  } finally {
    expect.soft([200, 404]).toContain((await request.delete(url, { headers })).status());
    await restore();
  }
});

test("a signed-in operator can inspect readings and download CSV with the keyboard", async ({ page, request }) => {
  const { headers, restore } = await prepareStorage(request);
  const name = `export-${randomUUID()}`;
  const url = `${store}/collections/${name}`;
  try {
    const timestamp = Date.now() - 1000;
    const earlier = await request.post(`${url}/records`, { headers, data: { timestamp: timestamp - 500, payload: { reading: 0 } } });
    expect(earlier.status()).toBe(201);
    const created = await request.post(`${url}/records`, { headers, data: { timestamp, payload: { reading: 42 } } });
    expect(created.status()).toBe(201);
    await page.goto("/data-store");
    await page.getByRole("button", { name: /^Collections\b/ }).click();
    const card = page.getByRole("button", { name });
    await card.press("Enter");
    const back = page.getByRole("button", { name: "All collections" });
    await expect(back).toBeFocused();
    const chart = page.getByRole("slider", { name: "Collection readings" });
    await page.getByRole("button", { name: "reading", exact: true }).press("Tab");
    await expect(chart).toBeFocused();
    await page.keyboard.press("Home");
    await expect(chart).toHaveAttribute("aria-valuetext", /reading 0$/);
    await page.keyboard.press("ArrowRight");
    await expect(chart).toHaveAttribute("aria-valuetext", /reading 42$/);

    const [file] = await Promise.all([
      page.waitForEvent("download"),
      page.getByRole("button", { name: "Export CSV" }).press("Space"),
    ]);
    expect(file.suggestedFilename()).toBe(`${name}.csv`);
    expect(await readFile(await file.path(), "utf8")).toBe(`timestamp,reading\n${timestamp},42\n${timestamp - 500},0\n`);
    await back.press("Enter");
    await expect(card).toBeFocused();
  } finally {
    expect.soft([200, 404]).toContain((await request.delete(url, { headers })).status());
    await restore();
  }
});
