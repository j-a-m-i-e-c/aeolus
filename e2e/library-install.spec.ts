import { test, expect } from "@playwright/test";
import { API_URL } from "./constants";
import { adminAuth, withIfMatch } from "./helpers";

test("browsing other packages cannot duplicate a pending installation or change its receipt", async ({ page, request }) => {
  const headers = await adminAuth(request);
  const rules = `${API_URL}/api/automations`;
  const library = `${API_URL}/api/project-packages/library`;
  const run = Date.now().toString(36);
  const names = [`North ${run}`, `South ${run}`];
  const installed = `Copy ${run}`;
  const entries: string[] = [];
  const list = async () => {
    const response = await request.get(rules, { headers });
    expect(response.ok()).toBeTruthy();
    return await response.json() as Array<{ id: string; name: string; revision: number; enabled: boolean }>;
  };

  // Use real documents, receipts and server state. Hold only the browser's
  // first installation response after the new automation has been committed.
  let release!: () => void;
  const gate = new Promise<void>(resolve => { release = resolve; });
  let requests = 0;
  try {
    for (const [index, name] of names.entries()) {
      const created = await request.post(rules, {
        headers, data: {
          name, ruleType: "script", triggerType: "none",
          project: { files: [{ path: "logic/index.ts", content: "export default function run() {}" }] },
        },
      });
      expect(created.ok()).toBeTruthy();
      const { id, revision } = await created.json();
      const metadata = await request.put(`${rules}/${id}/package-metadata`, {
        headers: withIfMatch(headers, revision),
        data: { package: { id: `e2e.install.r${run}.p${index}`, name, version: "1.0.0" }, requirements: { roles: [], connectors: [] } },
      });
      expect(metadata.ok()).toBeTruthy();
      const exported = await request.get(`${rules}/${id}/package`, { headers: withIfMatch(headers, revision + 1) });
      expect(exported.ok()).toBeTruthy();
      const imported = await request.post(library, {
        headers: { ...headers, "Content-Type": "application/vnd.aeolus.project-package+json" },
        data: await exported.text(),
      });
      expect(imported.ok()).toBeTruthy();
      entries.push((await imported.json()).entry.id);
    }
    await page.route("**/api/project-packages/library/*/install", async route => {
      requests++;
      const response = await route.fetch();
      await gate;
      await route.fulfill({ response });
    });
    await page.goto("/library");
    const open = (name: string) => page.getByRole("button", { name: `Open ${name} 1.0.0`, exact: true }).click();
    await open(names[0]!);
    const field = page.getByLabel("Name", { exact: true });
    await field.fill(installed);
    await page.getByRole("button", { name: "Install as disabled automation" }).click();
    const copies = async () => (await list()).filter(rule => rule.name === installed);
    await expect.poll(copies).toHaveLength(1);
    await open(names[1]!);
    await expect(field).toHaveValue(names[1]!);
    await open(names[0]!);
    await expect(field).toHaveValue(installed);
    await expect(field).toBeDisabled();
    const pending = page.getByRole("button", { name: /Installing/ });
    await expect(pending).toBeDisabled();

    const nav = page.getByRole("complementary", { name: "Aeolus navigation" });
    await nav.getByText("Data", { exact: true }).click();
    await expect(page).toHaveURL(/\/data-store$/);
    await nav.getByText("Library", { exact: true }).click();
    await open(names[0]!);
    await expect(pending).toBeDisabled();
    release();
    await expect(page.getByText(`Installed “${installed}” as a disabled automation`, { exact: false })).toBeVisible();
    expect(requests).toBe(1);
    expect(await copies()).toEqual([expect.objectContaining({ enabled: false })]);
  } finally {
    release();
    for (const rule of await list()) {
      if (rule.name !== installed && !names.includes(rule.name)) continue;
      const deleted = await request.delete(`${rules}/${rule.id}`, { headers: withIfMatch(headers, rule.revision) });
      expect.soft(deleted.ok()).toBeTruthy();
    }
    for (const id of entries) expect.soft((await request.delete(`${library}/${id}`, { headers })).ok()).toBeTruthy();
  }
});
