import { randomUUID } from "node:crypto";
import { test, expect, type APIRequestContext } from "@playwright/test";
import { API_URL } from "./constants";
import { adminAuth } from "./helpers";

const store = `${API_URL}/api/data-store`;

async function storage(request: APIRequestContext) {
  const headers = await adminAuth(request);
  const read = async () => {
    const response = await request.get(`${store}/config`, { headers });
    expect(response.ok()).toBeTruthy();
    return await response.json() as {
      enabled: boolean; maxStorageMb: number; maxRecordsPerCollection: number; maxCollections: number;
    };
  };
  const { enabled, ...limits } = await read();
  const enable = () => request.post(`${store}/enable`, { headers, data: limits });
  const disable = () => request.post(`${store}/disable`, { headers });
  const restore = async () => {
    expect.soft((await enable()).ok()).toBeTruthy();
    if (!enabled) expect.soft((await disable()).ok()).toBeTruthy();
  };
  return { headers, read, enabled, enable, disable, restore };
}

test("setup retries a failed configuration read without reapplying the original limits", async ({ page, request }) => {
  const history = await storage(request);
  let enables = 0;
  try {
    if (history.enabled) expect((await history.disable()).ok()).toBeTruthy();
    await page.goto("/data-store");
    const settings = page.getByRole("button", { name: "Storage Settings" });
    await settings.click();
    const records = page.getByLabel("Max Records Per Collection");
    await records.fill("1000");
    const config = "**/api/data-store/config";
    page.on("request", req => {
      if (req.method() === "POST" && req.url().endsWith("/api/data-store/enable")) enables++;
    });
    await page.route(config, route => route.fulfill({ status: 503, json: { error: "Unavailable" } }));
    const enable = page.getByRole("button", { name: "Enable historical Collections" });
    await enable.click();
    const refresh = page.getByRole("button", { name: "Refresh configuration" });
    await expect(refresh).toBeVisible();
    expect(await history.read()).toMatchObject({ enabled: true, maxRecordsPerCollection: 1_000 });

    // Another administrator raises the limit before the first one recovers.
    const changed = await request.put(`${store}/config`, {
      headers: history.headers, data: { maxRecordsPerCollection: 100_000 },
    });
    expect(changed.ok()).toBeTruthy();
    await page.getByRole("button", { name: /^Collections\b/ }).click();
    await settings.click();
    await expect(enable).toBeDisabled();
    await page.unroute(config);
    await refresh.click();
    await expect(enable).toBeHidden();
    await expect(records).toHaveValue("100000");
    expect((await history.read()).maxRecordsPerCollection).toBe(100_000);
    expect(enables).toBe(1);
  } finally {
    await history.restore();
  }
});

test("a delayed collection receipt cannot clear the next edit", async ({ page, request }) => {
  const history = await storage(request);
  const original = `collection-${randomUUID()}`;
  const next = `next-${randomUUID()}`;
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let creates = 0;
  const list = async () => {
    const response = await request.get(`${store}/collections`, { headers: history.headers });
    expect(response.ok()).toBeTruthy();
    return (await response.json() as Array<{ name: string }>).map(row => row.name);
  };
  try {
    if (!history.enabled) expect((await history.enable()).ok()).toBeTruthy();
    await page.goto("/data-store");
    await page.getByRole("button", { name: /^Collections\b/ }).click();
    await page.getByRole("button", { name: "New Collection" }).click();
    const name = page.getByLabel("Name", { exact: true });
    await name.fill(original);
    await page.route("**/api/data-store/collections", async route => {
      if (route.request().method() !== "POST") return route.continue();
      creates++;
      const response = await route.fetch();
      await pending;
      await route.fulfill({ response });
    });
    const create = page.getByRole("button", { name: "Create", exact: true });
    await create.click();
    await expect.poll(list).toContain(original);
    await name.fill(next);
    await expect(create).toBeDisabled();
    release();
    await expect(page.getByText(original, { exact: true }).first()).toBeVisible();
    await expect(name).toHaveValue(next);
    await expect(create).toBeEnabled();
    expect(creates).toBe(1);
    expect(await list()).not.toContain(next);
  } finally {
    release();
    for (const name of await list()) {
      if (name !== original && name !== next) continue;
      expect.soft((await request.delete(`${store}/collections/${name}`, { headers: history.headers })).ok()).toBeTruthy();
    }
    if (!history.enabled) expect.soft((await history.disable()).ok()).toBeTruthy();
  }
});
