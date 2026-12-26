import { expect, test } from "@playwright/test";
import { API_URL } from "./constants";

test("keyboard inspection announces device readings and skips empty snapshots", async ({ page }) => {
  // Keep the device and pane local to this page. A live registry snapshot would
  // replace the fixture and saving a layout would affect other signed-in tests.
  const deviceId = "history-sensor";
  const tabId = "tab-e2e-history";
  const createdAt = Date.now() - 60_000;
  await page.routeWebSocket(/\/ws(?:\?|$)/, () => {});
  await page.route(`${API_URL}/api/layout`, route => route.fulfill({ json: {
    revision: 1,
    tabs: [{ id: tabId, name: "E2E History", icon: "activity", order: 0, pinned: false, createdAt }],
    panes: [{ id: "history", tabId, paneType: "state-history", config: { deviceId }, x: 0, y: 0, w: 12, h: 9, createdAt }],
  } }));
  await page.route(`${API_URL}/api/devices`, route => route.fulfill({ json: [{
    id: deviceId, name: "Weather station", type: "sensor", capabilities: [], state: {}, integration: "mqtt", lastSeen: createdAt,
  }] }));
  await page.route(`${API_URL}/api/devices/${deviceId}/history?*`, route => route.fulfill({ json: [
    { deviceId, timestamp: createdAt, state: { humidity: 56, wind: 0 } },
    { deviceId, timestamp: createdAt - 60_000, state: { status: "idle" } },
    { deviceId, timestamp: createdAt - 120_000, state: { temperature: 2.25 } },
  ] }));
  await page.goto("/tab/e2e-history");
  const chart = page.getByRole("slider", { name: "Device history readings" });
  await expect(chart).toBeVisible();
  const prior = page.getByRole("button", { name: "Clear All", exact: true });
  // Start observing the accessibility tree before focus changes.
  const session = await page.context().newCDPSession(page);
  await session.send("Accessibility.enable");
  await prior.press("Tab");
  await expect(chart).toBeFocused();

  // Verify what Chromium exposes to assistive technology, including the zero.
  const reading = async () => {
    const { nodes } = await session.send("Accessibility.getFullAXTree");
    const slider = nodes.find(node => node.role?.value === "slider" && node.name?.value === "Device history readings");
    const property = (name: string) => slider?.properties?.find(prop => prop.name === name)?.value.value;
    return { position: slider?.value?.value, total: property("valuemax"), text: property("valuetext") };
  };
  const latest = /.+, humidity 56, wind 0$/;
  await expect(chart).toHaveAttribute("aria-valuetext", latest);
  await expect.poll(reading).toEqual({ position: 2, total: 2, text: expect.stringMatching(latest) });
  await page.keyboard.press("ArrowLeft");
  const earlier = /.+, temperature 2\.25$/;
  await expect(chart).toHaveAttribute("aria-valuetext", earlier);
  await expect.poll(reading).toEqual({ position: 1, total: 2, text: expect.stringMatching(earlier) });
  await session.detach();
  const tooltip = page.getByText("temperature:", { exact: true });
  await expect(tooltip).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(tooltip).toBeHidden();
  await expect(chart).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(prior).toBeFocused();
});
