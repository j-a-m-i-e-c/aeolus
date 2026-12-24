// Real historical records, layout and chart on the guarded disposable stack.
import { test, expect } from "@playwright/test";
import { API_URL } from "./constants";
import { adminAuth, layoutRevision, withIfMatch } from "./helpers";

test("sparse HTTP history leaves gaps and exposes exact window counts", async ({ page, request }) => {
  const headers = await adminAuth(request);
  const store = `${API_URL}/api/data-store`;
  const records = `${store}/collections/${encodeURIComponent("_metrics:history:http")}/records`;
  const get = async (url: string) => {
    const res = await request.get(url, { headers });
    expect(res.ok()).toBeTruthy();
    return res.json();
  };
  const { enabled, maxStorageMb, maxRecordsPerCollection, maxCollections } = await get(`${store}/config`);
  const stats = await get(`${store}/stats`);
  // Refuse a crowded fixture instead of evicting rows or changing storage limits.
  expect(maxStorageMb - stats.estimatedStorageMb).toBeGreaterThan(1);
  expect(maxRecordsPerCollection - stats.totalRecords).toBeGreaterThan(10);

  // End yesterday, outside live writes. Reuse this day's fixture on reruns.
  const hour = 3_600_000;
  const end = Math.floor(Date.now() / (24 * hour)) * 24 * hour - hour;
  const readings = [[end - 5 * hour, 17], [end - hour, 43]] as const;
  const prior = await get(`${records}?from=${end - 6 * hour}&to=${end}`);
  const rows = prior.records as Array<{ timestamp: number; tags?: { fixture?: string } }>;
  expect(rows.every(row => row.tags?.fixture === "e2e-sparse-http"), "fixture window already contains other records").toBe(true);

  if (!enabled) {
    const res = await request.post(`${store}/enable`, {
      headers, data: { maxStorageMb, maxRecordsPerCollection, maxCollections },
    });
    expect(res.ok()).toBeTruthy();
  }
  try {
    for (const [timestamp, totalRequests] of readings) {
      if (rows.some(row => row.timestamp === timestamp)) continue;
      const res = await request.post(records, {
        headers, data: { timestamp, payload: { timestamp, totalRequests }, tags: { fixture: "e2e-sparse-http" } },
      });
      expect(res.status()).toBe(201);
    }
    const tabId = "tab-e2e-metrics";
    const createdAt = Date.now();
    const layout = await request.put(`${API_URL}/api/layout`, {
      headers: withIfMatch(headers, await layoutRevision(request, headers)),
      data: {
        tabs: [{ id: tabId, name: "E2E Metrics", icon: "activity", order: 0, pinned: false, createdAt }],
        panes: [{ id: "e2e-sparse", tabId, paneType: "metrics-charts", config: {}, x: 0, y: 0, w: 12, h: 9, createdAt }],
      },
    });
    expect(layout.ok()).toBeTruthy();
    await page.clock.setFixedTime(end);
    await page.goto("/tab/e2e-metrics");
    await page.getByRole("button", { name: "6h", exact: true }).click();
    const figure = page.getByRole("figure", { name: "HTTP Requests" });
    const chart = figure.getByRole("img");
    await expect(chart).toHaveAccessibleName("HTTP Requests · 2 window ends · 4 h span");
    // Two windows four hours apart should leave the middle third empty.
    // Check the visible geometry, including any extra line between the dots.
    await expect.poll(() => chart.evaluate((svg: SVGSVGElement) => {
      const width = svg.viewBox.baseVal.width;
      const paths = Array.from(svg.querySelectorAll("path"));
      const separated = paths.some(path => path.getBBox().width > width / 2);
      return separated && paths.every(path => {
        const length = path.getTotalLength();
        for (let d = 0; d <= length; d++) {
          const x = path.getPointAtLength(d).x;
          if (x > width / 3 && x < 2 * width / 3) return false;
        }
        return true;
      });
    })).toBe(true);
    await figure.locator("summary").click();
    await expect(figure.getByRole("columnheader", { name: "per window" })).toBeVisible();
    for (const [timestamp, count] of readings) {
      const row = figure.getByRole("row").filter({ has: page.locator(`time[datetime="${new Date(timestamp).toISOString()}"]`) });
      await expect(row.getByRole("cell", { name: String(count), exact: true })).toBeVisible();
      await expect(row.getByRole("cell", { name: "unknown" })).toBeVisible();
    }
  } finally {
    if (!enabled) expect((await request.post(`${store}/disable`, { headers })).ok()).toBeTruthy();
  }
});
