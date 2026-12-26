// e2e/dashboard.spec.ts — Dashboard renders after login.

import { test, expect } from "@playwright/test";
import { API_URL } from "./constants";
import { ensureAdmin } from "./helpers";

test.describe("dashboard", () => {
  test("renders content after login", async ({ page }) => {
    await ensureAdmin(page);

    // Dashboard shows either WelcomeScreen (fresh DB) or SystemPage (devices exist)
    const content = page
      .getByRole("heading", { name: "Welcome to Aeolus" })
      .or(page.getByRole("heading", { name: "System" }));
    await expect(content).toBeVisible({ timeout: 10000 });
  });

  test("the command palette reopens with focus and selects a fresh result by keyboard", async ({ page }) => {
    // Keep the two devices local to this page, including across socket snapshots.
    await page.routeWebSocket(/\/ws(?:\?|$)/, () => {});
    await page.route(`${API_URL}/api/devices`, route => route.fulfill({
      json: ["Lower", "Upper"].map(id => ({
        id, name: `${id} tank`, type: "sensor", state: {}, capabilities: [], integration: "test", lastSeen: Date.now(),
      })),
    }));
    await page.goto("/dashboard");
    await expect(page.getByRole("heading", { name: "System", exact: true })).toBeVisible();
    const search = page.getByRole("textbox", { name: "Search devices or publish to a topic" });
    const stale = page.getByRole("button", { name: /Publish to old\/topic/ });
    await page.keyboard.press("Control+k");
    await expect(search).toBeFocused();
    await page.keyboard.type("old/topic");
    await expect(stale).toBeVisible();

    // Reopen immediately, without waiting for the exit animation to unmount the input.
    await page.keyboard.press("Escape");
    await page.keyboard.press("Control+k");
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("");
    await expect(stale).toHaveCount(0);
    await expect(page.getByRole("button", { name: /Upper tank/ })).toBeVisible();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name: "Upper tank", exact: true })).toBeVisible();
    await expect(search).toHaveCount(0);
  });
});

test("saved custom tab icons load from the production bundle, including older aliases", async ({ page }) => {
  await page.route(`${API_URL}/api/layout`, route => route.fulfill({
    json: {
      revision: 1,
      panes: [],
      tabs: ["heart-handshake", "alert-circle", "circle-alert"].map((icon, order) => ({
        id: `tab-${order}`, name: `Saved ${icon}`, icon, order, pinned: false, createdAt: Date.now(),
      })),
    },
  }));
  await page.goto("/dashboard");
  const iconFor = (name: string) => page.getByRole("link", { name: `Saved ${name}`, exact: true }).locator("span[aria-hidden] svg");
  await expect(iconFor("heart-handshake")).toHaveClass(/lucide-heart-handshake/);
  // Both older spellings should load the same alert glyph, not the Layout placeholder.
  for (const alias of ["alert-circle", "circle-alert"]) {
    await expect(iconFor(alias)).toHaveClass(/lucide-circle-(?:alert|exclamation-point)/);
  }
});
