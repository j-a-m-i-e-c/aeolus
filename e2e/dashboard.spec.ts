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
    const search = page.getByRole("combobox", { name: "Search devices" });
    const stale = page.getByRole("option", { name: /Open MQTT tools/ });
    const opener = page.getByRole("link", { name: "System", exact: true });
    await opener.focus();
    const session = await page.context().newCDPSession(page);
    await session.send("Accessibility.enable");
    // Check the native accessibility tree relationship, not just visual highlighting.
    const activeResult = async () => {
      const { nodes } = await session.send("Accessibility.getFullAXTree");
      const input = nodes.find(node => node.role?.value === "combobox"
        && node.name?.value === "Search devices");
      const target = input?.properties?.find(prop => prop.name === "activedescendant")?.value.relatedNodes?.[0];
      const option = target && nodes.find(node => node.backendDOMNodeId === target.backendDOMNodeId);
      if (option?.role?.value !== "option" || !option.properties?.some(p => p.name === "selected" && p.value.value === true)) {
        return undefined;
      }
      return option.name?.value;
    };
    await page.keyboard.press("Control+k");
    await expect(search).toBeFocused();
    await page.keyboard.type("old/topic");
    await expect(stale).toBeVisible();

    // Reopen immediately, without waiting for the exit animation to unmount the input.
    await page.keyboard.press("Escape");
    await expect(opener).toBeFocused();
    await page.keyboard.press("Control+k");
    await expect(search).toBeFocused();
    await expect(search).toHaveValue("");
    await expect(stale).toHaveCount(0);
    await expect.poll(activeResult).toBe("Lower tank, sensor · Lower");
    await page.keyboard.press("ArrowDown");
    await expect.poll(activeResult).toBe("Upper tank, sensor · Upper");
    await expect(search).toBeFocused();
    await page.keyboard.press("Enter");
    await expect(page.getByRole("heading", { name: "Upper tank", exact: true })).toBeVisible();
    await expect(search).toHaveCount(0);
    await expect(opener).not.toBeFocused();
  });

  test("a topic in device search opens a blank MQTT form without sending a message", async ({ page }) => {
    let published = false;
    await page.route(`${API_URL}/api/mqtt/publish`, route => {
      published = true;
      return route.abort();
    });
    await page.goto("/dashboard");
    await page.getByRole("button", { name: "MQTT tools", exact: true }).waitFor();
    await page.keyboard.press("Control+k");
    await page.getByRole("combobox", { name: "Search devices" }).fill("example/unassigned");
    await page.getByRole("option", { name: /Open MQTT tools/ }).press("Enter");
    await expect(page.getByRole("heading", { name: "MQTT tools" })).toBeVisible();
    await expect(page.getByLabel("MQTT topic", { exact: true })).toHaveValue("");
    await expect(page.getByRole("button", { name: "Publish" })).toBeDisabled();
    expect(published).toBe(false);
  });

  test("leaving the palette with Tab reveals the dashboard in either direction", async ({ page }) => {
    await page.goto("/dashboard");
    const opener = page.getByRole("link", { name: "System", exact: true });
    const search = page.getByRole("combobox", { name: "Search devices" });
    for (const key of ["Tab", "Shift+Tab"]) {
      await opener.focus();
      await page.keyboard.press("Control+k");
      await expect(search).toBeFocused();
      await search.press(key);
      await expect(search).toHaveCount(0);
    }
  });
});

test("a missing custom tab bundle leaves navigation usable until a manual reload", async ({ page }) => {
  await page.route(`${API_URL}/api/layout`, route => route.fulfill({
    json: {
      revision: 1, panes: [],
      tabs: [{ id: "shed", name: "Shed", icon: "home", order: 0, pinned: false, createdAt: Date.now() }],
    },
  }));
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  let requested = false;
  // Block the asset for the whole outage, including preloads and retries.
  const bundle = "**/assets/TabLayout-*.js";
  await page.route(bundle, async route => {
    requested = true;
    await pending;
    await route.abort("failed");
  });

  await page.goto("/dashboard");
  const tab = page.getByRole("link", { name: "Shed", exact: true });
  await expect(tab).toBeVisible();
  expect(requested).toBe(false);
  await tab.press("Enter");
  const main = page.getByRole("main");
  await expect(main.getByRole("status")).toHaveText("Loading tab…");
  release();
  await expect(main.getByRole("alert")).toContainText("Could not load this tab");
  await expect(tab).toBeFocused();
  await page.getByRole("link", { name: "System", exact: true }).press("Enter");
  await expect(page.getByRole("heading", { name: "System", exact: true })).toBeVisible();
  await page.goBack();
  await expect(page).toHaveURL(/\/tab\/shed$/);
  await page.unroute(bundle);
  await page.reload();
  await expect(page.getByRole("button", { name: "Browse Panes" })).toBeVisible();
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
