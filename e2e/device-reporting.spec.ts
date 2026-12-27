import { expect, test } from "@playwright/test";
import { API_URL } from "./constants";
import { adminAuth, ensureAdmin } from "./helpers";

test("a silent tank keeps its reading through a dashboard reload and recovers on a live report", async ({ page, request }) => {
  const headers = await adminAuth(request);
  const sensor = `tank${Date.now()}`;
  const topic = `sensor/${sensor}`;
  const endpoint = `${API_URL}/api/devices/sensor-${sensor}`;
  const publish = async () => {
    const response = await request.post(`${API_URL}/api/mqtt/publish`, {
      headers, data: { topic, payload: { level: 75 } },
    });
    expect(response.ok()).toBe(true);
  };
  const read = async () => (await request.get(endpoint, { headers })).json();
  const reports = page.getByRole("region", { name: "Live reports" });
  const openDetails = async () => {
    await page.getByRole("button", { name: "Search devices", exact: true }).click();
    await page.getByRole("combobox", { name: "Search devices or publish to a topic" }).fill(sensor);
    await page.getByRole("option", { name: new RegExp(sensor, "i") }).click();
    await expect(reports).toBeVisible();
  };

  await publish();
  await expect.poll(read).toMatchObject({
    state: { level: 75 }, lastReportAt: expect.any(Number), stateProvenance: { level: { origin: "mqtt" } },
  });
  const first = await read();
  expect(first).not.toHaveProperty("reportTimeoutSeconds");
  await ensureAdmin(page);
  await openDetails();
  await expect(reports).toContainText("Last live report");
  await expect(page.getByRole("dialog").getByText("MQTT report", { exact: true })).toBeVisible();
  await reports.getByRole("button", { name: "Edit timeout" }).click();
  await reports.getByLabel("Timeout (seconds)").fill("5");
  await reports.getByRole("button", { name: "Save timeout" }).click();
  await expect(reports.getByText("Overdue", { exact: true })).toBeVisible();
  await page.setViewportSize({ width: 390, height: 844 });
  await page.reload();
  await openDetails();
  await expect(reports.getByText("Overdue", { exact: true })).toBeVisible();
  await expect.poll(read).toMatchObject({
    lastReportAt: first.lastReportAt, reportTimeoutSeconds: 5, reportingStatus: "overdue", state: { level: 75 },
  });

  // An unchanged value is still a new report. The open panel should recover via WebSocket.
  await publish();
  await expect(reports.getByText("Reporting", { exact: true })).toBeVisible();
  expect((await read()).lastReportAt).toBeGreaterThan(first.lastReportAt);
  await reports.getByRole("button", { name: "Edit timeout" }).click();
  await reports.getByRole("button", { name: "Turn off timeout" }).click();
  await expect.poll(read).not.toHaveProperty("reportTimeoutSeconds");
});
