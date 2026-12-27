import { expect, test } from "@playwright/test";
import { API_URL } from "./constants";

test("the route owns search, activity and reading warnings even without a pane", async ({ page }) => {
  const now = Date.now();
  const selection = (seconds: number) => ({
    deviceIds: ["tank"], projectIds: [], homeProjectIds: [], collections: [],
    warnings: [{ deviceId: "tank", field: "level", seconds }],
  });
  const tabs = ["Water", "Overview", "Empty"].map((name, order) => ({
    id: name.toLowerCase(), name, order, icon: "activity", pinned: false, createdAt: now,
    resources: order === 2 ? { ...selection(120), deviceIds: [], warnings: [] } : selection(order ? 1800 : 120),
  }));
  const device = { type: "sensor", integration: "kasa", capabilities: [], lastSeen: now, state: {} };
  // Page-local data only. Never overwrite the shared layout.
  await page.routeWebSocket(/\/ws(?:\?|$)/, () => {});
  await page.route(`${API_URL}/api/layout`, route => route.fulfill({ json: { revision: 1, tabs, panes: [] } }));
  await page.route(`${API_URL}/api/devices`, route => route.fulfill({ json: [
    { ...device, id: "tank", name: "Header tank", state: { level: 70, battery: 90 }, stateProvenance: {
      level: { origin: "connector", receivedAt: now - 660_000 }, battery: { origin: "connector", receivedAt: now - 60_000 },
    } },
    { ...device, id: "kitchen", name: "Kitchen" },
  ] }));

  await page.goto("/tab/water");
  const readings = page.getByRole("button", { name: /^Readings/ });
  await expect(readings).toContainText("1 overdue");
  await page.getByRole("button", { name: "Activity", exact: true }).click();
  await expect(page.getByText(/No recent events from this tab/)).toBeVisible();
  await page.getByRole("button", { name: "Search devices", exact: true }).click();
  await expect(page.getByRole("option")).toHaveCount(1);
  await page.getByRole("option", { name: /Header tank/ }).click();
  await expect(page.getByRole("region", { name: "Live reports" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Edit timeout" })).toHaveCount(0);

  // Browser navigation must dismiss the old detail, even with the same device.
  await page.evaluate(() => {
    history.pushState({}, "", "/tab/overview");
    window.dispatchEvent(new PopStateEvent("popstate"));
  });
  await expect(page.getByRole("region", { name: "Tools for Overview" })).toBeVisible();
  await expect(page.getByRole("region", { name: "Live reports" })).toHaveCount(0);
  await expect(readings).not.toContainText("overdue");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/tab/empty");
  await expect(page.getByRole("button", { name: "Search devices", exact: true })).toBeVisible();
  await page.keyboard.press("Control+k");
  await expect(page.getByText(/No devices available here/)).toBeVisible();
  await expect(page.getByRole("option")).toHaveCount(0);
});
