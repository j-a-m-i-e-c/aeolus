import { readFileSync } from "node:fs";
import { expect, test, type Page } from "@playwright/test";
import { API_URL } from "./constants";
import { adminAuth, ensureAdmin, withIfMatch } from "./helpers";

const lines = readFileSync(new URL("../README.md", import.meta.url), "utf8").split(/\r?\n/);

async function pasteExample(page: Page, path: "logic/index.ts" | "ui/index.tsx") {
  const marker = `<!-- example: reading ${path} -->`;
  const start = lines.indexOf(marker);
  expect(start, marker).toBeGreaterThanOrEqual(0);
  expect(lines.lastIndexOf(marker), marker).toBe(start);
  expect(lines[start + 1]).toBe("```" + path.split(".").at(-1));
  const end = lines.indexOf("```", start + 2);
  expect(end, marker).toBeGreaterThan(start + 2);

  // Monaco switches models asynchronously when the reader selects UI.
  const editor = page.locator(`.monaco-editor[data-uri$="/${path}"]`);
  await expect(editor).toBeVisible({ timeout: 30_000 });
  // insertText simulates typing. Monaco would add matching braces a second time.
  const content = lines.slice(start + 2, end).join("\n");
  await page.evaluate(text => navigator.clipboard.writeText(text), content);
  await editor.click();
  await page.keyboard.press("Control+A");
  await page.keyboard.press("Control+V");
  return { path, content };
}

test("the README project saves a simulated reading and displays it after a refresh", async ({ page, request }) => {
  test.slow(); // First load of the real project editor.
  const headers = await adminAuth(request);
  const rules = `${API_URL}/api/automations`;
  const layout = `${API_URL}/api/layout`;
  const tabName = `README ${Date.now()}`;
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const readLayout = async () => {
    const response = await request.get(layout, { headers });
    expect(response.ok()).toBe(true);
    return await response.json() as {
      revision: number;
      tabs: { id: string; name: string }[];
      panes: { tabId: string; config: { ruleId?: string } }[];
    };
  };

  let saved: { id: string; revision: number } | undefined;
  try {
    await ensureAdmin(page);
    await button("Add Tab").click();
    await page.getByPlaceholder("Tab name…").fill(tabName);
    await button("Add").click();
    await expect(page.getByRole("link", { name: tabName })).toHaveAttribute("aria-current", "page");
    await button("New Automation").click();
    await page.getByPlaceholder("Automation name").fill("Tank reading");
    await button("None").click();
    await page.context().grantPermissions(["clipboard-write"], { origin: new URL(page.url()).origin });
    const logic = await pasteExample(page, "logic/index.ts");
    await button("UI").click();
    const ui = await pasteExample(page, "ui/index.tsx");

    const [created] = await Promise.all([
      page.waitForResponse(res => res.url() === rules && res.request().method() === "POST"),
      button("Save Automation").click(),
    ]);
    expect(created.ok()).toBe(true);
    saved = await created.json() as { id: string; revision: number };
    expect(created.request().postDataJSON()).toMatchObject({ project: { files: [logic, ui] } });
    const panel = page.frameLocator('iframe[src*="sandbox.html"]');
    const reading = panel.getByRole("button", { name: "42% (simulated)", exact: true });
    await panel.getByRole("button", { name: "Simulate a reading", exact: true }).click();
    await expect(reading).toBeVisible();

    // The pane binding is saved separately, on a debounce after project creation.
    await expect.poll(async () => (await readLayout()).panes.map(pane => pane.config.ruleId),
      { intervals: [500, 1000] }).toContain(saved.id);
    await page.reload();
    await expect(reading).toBeVisible({ timeout: 20_000 });
  } finally {
    const { tabs, panes, revision } = await readLayout();
    const tab = tabs.find(item => item.name === tabName);
    if (tab) {
      const removed = await request.put(layout, {
        headers: withIfMatch(headers, revision),
        data: { tabs: tabs.filter(item => item.id !== tab.id), panes: panes.filter(pane => pane.tabId !== tab.id) },
      });
      expect.soft(removed.ok()).toBe(true);
    }
    if (saved) {
      const deleted = await request.delete(`${rules}/${saved.id}`, { headers: withIfMatch(headers, saved.revision) });
      expect.soft(deleted.ok()).toBe(true);
    }
  }
});
