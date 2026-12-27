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
  await expect(page.getByRole("button", { name: /^Clear/i })).toHaveCount(0);
  const prior = page.getByRole("button", { name: "Refresh", exact: true });
  // Start observing the accessibility tree before focus changes.
  const session = await page.context().newCDPSession(page);
  await session.send("Accessibility.enable");
  await prior.press("Tab");
  await expect(chart).toBeFocused();

  // Chromium 161 stores aria-valuetext separately from the value returned by
  // DevTools (blink inspector_type_builder_helper.cc). Exercise the native
  // accessible-name algorithm too. A range control contributes its *reading*
  // when referenced by aria-labelledby. Never copy the reading into the probe.
  const chartId = await chart.evaluate(element => {
    element.id ||= "e2e-history-chart";
    const probe = document.createElement("div");
    probe.setAttribute("role", "group");
    probe.setAttribute("aria-labelledby", element.id);
    const reference = document.createElement("div");
    reference.setAttribute("role", "slider");
    reference.setAttribute("aria-label", "Reference slider");
    reference.setAttribute("aria-valuenow", "1");
    reference.setAttribute("aria-valuetext", "Reference reading");
    document.body.append(probe, reference);
    return element.id;
  });
  const reading = async () => {
    const { nodes } = await session.send("Accessibility.getFullAXTree");
    const slider = nodes.find(node => node.role?.value === "slider" && node.name?.value === "Device history readings");
    const property = (name: string) => slider?.properties?.find(prop => prop.name === name)?.value.value;
    const probe = nodes.find(node => node.role?.value === "group" && node.name?.sources?.some(
      source => source.attribute === "aria-labelledby" && source.attributeValue?.value === chartId,
    ));
    const text = probe?.name?.value;
    // An empty direct field is acceptable only if the independent reference
    // has the same DevTools limitation. The computed reading is always required.
    const reference = nodes.find(node => node.role?.value === "slider" && node.name?.value === "Reference slider");
    const referenceText = reference?.properties?.find(prop => prop.name === "valuetext")?.value.value;
    const direct = property("valuetext");
    const agrees = referenceText === "Reference reading" ? direct === text : referenceText === "" && direct === "";
    return { position: slider?.value?.value, total: property("valuemax"), text, agrees };
  };
  const latest = /.+, humidity 56, wind 0$/;
  await expect(chart).toHaveAttribute("aria-valuetext", latest);
  await expect.poll(reading).toEqual({ position: 2, total: 2, agrees: true, text: expect.stringMatching(latest) });
  await page.keyboard.press("ArrowLeft");
  const earlier = /.+, temperature 2\.25$/;
  await expect(chart).toHaveAttribute("aria-valuetext", earlier);
  await expect.poll(reading).toEqual({ position: 1, total: 2, agrees: true, text: expect.stringMatching(earlier) });
  await session.detach();
  const tooltip = page.getByText("temperature:", { exact: true });
  await expect(tooltip).toBeVisible();
  await page.keyboard.press("Escape");
  await expect(tooltip).toBeHidden();
  await expect(chart).toBeFocused();
  await page.keyboard.press("Shift+Tab");
  await expect(prior).toBeFocused();
});
