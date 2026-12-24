// Use a real snapshot and a real WebSocket write. Only the delivery of the GET is delayed.
import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";
import { API_URL } from "./constants";
import { adminAuth, withIfMatch } from "./helpers";

test("a delayed collection snapshot cannot erase a newer live row", async ({ page, request }) => {
  const headers = await adminAuth(request);
  const store = `${API_URL}/api/data-store`;
  const collection = `pane-${randomUUID()}`;
  const url = `${store}/collections/${collection}`;
  const layoutUrl = `${API_URL}/api/layout`;
  const layoutBefore = await request.get(layoutUrl, { headers });
  expect(layoutBefore.ok()).toBeTruthy();
  const { tabs, panes, revision } = await layoutBefore.json();
  expect(Number.isInteger(revision)).toBe(true);
  const write = async (reading: string) => {
    const response = await request.post(`${url}/records`, { headers, data: { payload: { reading } } });
    expect(response.status()).toBe(201);
  };
  const config = await request.get(`${store}/config`, { headers });
  expect(config.ok()).toBeTruthy();
  const { enabled, maxStorageMb, maxRecordsPerCollection, maxCollections } = await config.json();
  const stats = await request.get(`${store}/stats`, { headers });
  expect(stats.ok()).toBeTruthy();
  expect(maxStorageMb - (await stats.json()).estimatedStorageMb).toBeGreaterThan(1);
  expect(maxRecordsPerCollection).toBeGreaterThanOrEqual(2);
  if (!enabled) {
    const res = await request.post(`${store}/enable`, {
      headers, data: { maxStorageMb, maxRecordsPerCollection, maxCollections },
    });
    expect(res.ok()).toBeTruthy();
  }

  let created = false;
  let installedRevision: number | undefined;
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  try {
    const result = await request.post(`${store}/collections`, { headers, data: { name: collection } });
    expect(result.status()).toBe(201);
    created = true;
    await write("snapshot-only");
    const tabId = `tab-${collection}`;
    const createdAt = Date.now();
    const layout = await request.put(layoutUrl, {
      headers: withIfMatch(headers, revision),
      data: {
        tabs: [...tabs, { id: tabId, name: collection, icon: "activity", order: tabs.length, pinned: false, createdAt }],
        panes: [...panes, { id: collection, tabId, paneType: "data-collection", config: { collection }, x: 0, y: 0, w: 12, h: 9, createdAt }],
      },
    });
    expect(layout.ok()).toBeTruthy();
    installedRevision = (await layout.json()).revision;
    expect(Number.isInteger(installedRevision)).toBe(true);

    let connected = false;
    page.on("websocket", socket => socket.on("framereceived", ({ payload }) => {
      if (typeof payload === "string" && JSON.parse(payload).type === "snapshot") connected = true;
    }));
    let captured = false;
    await page.route(`**/collections/${collection}/records?*`, async route => {
      const response = await route.fetch();
      captured = response.ok();
      await gate;
      await route.fulfill({ response });
    });
    await page.goto(`/tab/${collection}`);
    await expect.poll(() => ({ captured, connected })).toEqual({ captured: true, connected: true });
    await write("live-only");
    const rows = page.getByRole("row");
    await expect(rows.filter({ hasText: "live-only" })).toHaveCount(1);
    release();
    await expect(rows.filter({ hasText: "snapshot-only" })).toHaveCount(1);
    await expect(rows.filter({ hasText: "live-only" })).toHaveCount(1);
  } finally {
    release();
    if (installedRevision !== undefined) {
      const restored = await request.put(layoutUrl, {
        headers: withIfMatch(headers, installedRevision), data: { tabs, panes },
      });
      expect.soft(restored.ok()).toBeTruthy();
    }
    if (created) expect.soft((await request.delete(url, { headers })).ok()).toBeTruthy();
    if (!enabled) expect.soft((await request.post(`${store}/disable`, { headers })).ok()).toBeTruthy();
  }
});
