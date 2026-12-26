// e2e/custom-tab.spec.ts — Create a custom dashboard tab and confirm it renders.
//
// Exercises the admin-only "Add Tab" flow in the sidebar, then verifies the new
// tab is navigable and its (empty) TabLayout renders the authoring controls.
// Self-sufficient: `ensureAdmin` sets up or logs in depending on DB state.

import { test, expect } from "@playwright/test";
import { ensureAdmin } from "./helpers";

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
