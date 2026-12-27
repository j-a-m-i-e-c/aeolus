// e2e/custom-tab.spec.ts — Create a custom dashboard tab and confirm it renders.
//
// Exercises the admin-only "Add Tab" flow in the sidebar, then verifies the new
// tab is navigable and its (empty) TabLayout renders the authoring controls.
// Self-sufficient: `ensureAdmin` sets up or logs in depending on DB state.

import { test, expect, type WebSocketRoute } from "@playwright/test";
import { API_URL } from "./constants";
import { adminAuth, ensureAdmin, layoutRevision, withIfMatch } from "./helpers";

test("admin can create a custom tab and it renders", async ({ page }) => {
  await ensureAdmin(page);

  await expect(page).toHaveURL(/\/dashboard$/);
  const tabName = `E2E Room ${Date.now()}`;

  // Open the inline "Add Tab" form in the sidebar (admin only).
  await page.getByRole("button", { name: "Add Tab" }).click();
  await page.getByPlaceholder("Tab name…").fill(tabName);
  await page.getByRole("button", { name: "Add", exact: true }).click();

  // Adding a tab navigates straight to it (/tab/<slug>).
  await expect(page).toHaveURL(/\/tab\//);

  // The new tab appears in the sidebar nav…
  await expect(page.getByText(tabName)).toBeVisible();

  // …and its empty TabLayout shows the admin authoring controls.
  await expect(
    page.getByRole("button", { name: "Browse Panes" }),
  ).toBeVisible();
  // "New Automation", not "New Automation Pane" — ed8aa23 shortened the label when
  // panes and automations were unified for the public-demo admin surfaces.
  await expect(
    page.getByRole("button", { name: "New Automation" }),
  ).toBeVisible();

  // A real double-click fires two clicks first. After the rename, Back must
  // return to the dashboard and never revisit the old tab URL.
  await page.getByText(tabName, { exact: true }).dblclick();
  const rename = page.getByRole("textbox", { name: "Rename tab" });
  await rename.fill("!!!");
  await rename.press("Enter");
  await expect(rename).toBeFocused();
  await rename.fill(`${tabName} Renamed`);
  await rename.press("Enter");
  await expect(page).toHaveURL(/\/tab\/e2e-room-\d+-renamed$/);
  await page.goBack();
  await expect(page).toHaveURL(/\/dashboard$/);

  const pages = page.getByRole("navigation", { name: "System pages" });
  const system = pages.getByRole("link", { name: "System", exact: true });
  await expect(system).toHaveAttribute("aria-current", "page");
  await system.focus();
  await page.keyboard.press("Tab");
  await expect(pages.getByRole("link", { name: "Connectors" })).toBeFocused();
  await page.keyboard.press("Enter");
  await expect(page).toHaveURL(/\/connectors$/);

  const renamed = page.getByRole("link", { name: `${tabName} Renamed` });
  await renamed.press("Enter");
  await expect(renamed).toHaveAttribute("aria-current", "page");
  await expect(renamed).toBeFocused();
  await page.keyboard.press("Tab");
  const remove = page.getByRole("button", { name: `Delete tab ${tabName} Renamed` });
  await expect(remove).toBeFocused();
  await expect(remove).toHaveCSS("opacity", "1");
});

test("an unsaved tab survives a reconnect and retries against the original revision", async ({ page, request }) => {
  const url = `${API_URL}/api/layout`;
  const auth = await adminAuth(request);
  const original = await request.get(url, { headers: auth });
  expect(original.ok()).toBe(true);
  const { tabs, panes, revision } = await original.json() as { tabs: unknown[]; panes: unknown[]; revision: number };
  const tabName = `Retry Room ${Date.now()}`;
  const tab = page.getByRole("link", { name: tabName, exact: true });

  let socket!: WebSocketRoute;
  await page.routeWebSocket(/\/ws(?:\?|$)/, ws => {
    socket = ws;
    ws.connectToServer();
  });
  const attempts: string[] = [];
  await page.route(url, route => {
    const req = route.request();
    if (req.method() !== "PUT") return route.continue();
    attempts.push(req.headers()["if-match"]);
    if (attempts.length === 1) return route.fulfill({ status: 503, json: { error: "Unavailable" } });
    return route.continue();
  });

  try {
    await page.goto("/dashboard");
    await expect(page.getByText("WebSocket Live")).toBeVisible();
    await page.getByRole("button", { name: "Add Tab" }).click();
    await page.getByPlaceholder("Tab name…").fill(tabName);
    await page.getByRole("button", { name: "Add", exact: true }).click();
    const warning = page.getByRole("alert").filter({ hasText: "Could not confirm the layout was saved" });
    await expect(warning).toBeVisible();

    // The next real socket snapshot triggers a fresh read of the unchanged layout.
    const first = socket;
    const refreshed = page.waitForResponse(res => socket !== first && res.url() === url && res.request().method() === "GET");
    await first.close();
    const snapshot = await refreshed;
    expect(snapshot.ok()).toBe(true);
    expect(await snapshot.json()).toMatchObject({ revision });
    await expect(tab).toBeVisible();
    expect(attempts).toEqual([`"${revision}"`]);

    const saved = page.waitForResponse(res => res.url() === url && res.request().method() === "PUT");
    await warning.getByRole("button", { name: "Retry save" }).click();
    expect((await saved).ok()).toBe(true);
    expect(attempts).toEqual([`"${revision}"`, `"${revision}"`]);
    await expect(warning).toHaveCount(0);
    await page.reload();
    await expect(tab).toBeVisible();
  } finally {
    const current = await layoutRevision(request, auth);
    if (current !== revision) {
      expect(current).toBe(revision + 1);
      const reset = await request.put(url, { headers: withIfMatch(auth, current), data: { tabs, panes } });
      expect(reset.ok()).toBe(true);
    }
  }
});
