import { randomUUID } from "node:crypto";
import { test, expect } from "@playwright/test";
import { API_URL } from "./constants";
import { adminAuth, withIfMatch } from "./helpers";

test("a saved condition without a provider keeps just its own rule visibly inactive", async ({ request, page }) => {
  const headers = await adminAuth(request);
  const root = API_URL + "/api/automations";
  const layout = API_URL + "/api/layout";
  const original = await request.get(layout, { headers });
  await expect(original).toBeOK();
  const { tabs, panes, revision } = await original.json();
  const tab = `condition-${randomUUID()}`;
  const created: Array<{ id: string; revision: number }> = [];
  let installed: number | undefined;
  const create = async (name: string, conditionType?: string) => {
    const result = await request.post(root, { headers, data: {
      name, triggerType: "mqtt", triggerTopic: `test/${tab}`, actionType: "log", actionTarget: "fixture",
      conditionType, conditionValue: conditionType ? "60" : undefined,
    } });
    await expect(result).toBeOK();
    const rule = await result.json() as { id: string; revision: number; runtime: { state: string } };
    created.push(rule);
    return rule;
  };

  try {
    // The disposable stack has no Hue instance to provide this condition.
    const guarded = await create(`guarded-${tab}`, "brightness_above");
    const other = await create(`neighbour-${tab}`);
    expect(guarded.runtime).toMatchObject({ state: "not-running", reason: "registration-failed" });
    expect(other.runtime.state).toBe("running");
    const createdAt = Date.now();
    const result = await request.put(layout, { headers: withIfMatch(headers, revision), data: {
      tabs: [...tabs, { id: tab, name: tab, icon: "code", order: tabs.length, pinned: false, createdAt }],
      panes: [...panes, { id: `${tab}-rules`, tabId: tab, x: 0, y: 0, w: 12, h: 24, createdAt, paneType: "automation-rules", config: {} }],
    } });
    await expect(result).toBeOK();
    installed = (await result.json()).revision;
    expect(Number.isInteger(installed)).toBe(true);
    await page.goto(`/tab/${tab}`);
    const row = (name: string) => page.locator("div.rounded-xl").filter({ hasText: name }).last();
    const guardedRow = row(`guarded-${tab}`);
    const neighbour = row(`neighbour-${tab}`);
    const warning = guardedRow.getByRole("alert");
    await expect(warning).toContainText(/saved condition is unavailable/i);
    await expect(neighbour).toBeVisible();
    await expect(neighbour.getByRole("alert")).toHaveCount(0);
    await guardedRow.getByTitle("Disable").click();
    await expect(warning).toHaveCount(0);
    await guardedRow.getByTitle("Enable", { exact: true }).click();
    await expect(warning).toContainText(/saved condition is unavailable/i);
    const fire = await request.post(`${root}/${guarded.id}/fire`, { headers, data: {} });
    expect(fire.status()).toBe(404);
    const rules = await request.get(root, { headers });
    await expect(rules).toBeOK();
    expect(await rules.json()).toEqual(expect.arrayContaining([
      expect.objectContaining({ id: guarded.id, enabled: true, conditionType: "brightness_above", conditionValue: "60" }),
      expect.objectContaining({ id: other.id, runtime: expect.objectContaining({ state: "running" }) }),
    ]));
  } finally {
    try {
      if (installed !== undefined) {
        await expect.soft(await request.put(layout, {
          headers: withIfMatch(headers, installed), data: { tabs, panes },
        })).toBeOK();
      }
    } finally {
      for (const rule of created) {
        await expect.soft(await request.delete(`${root}/${rule.id}`, {
          headers: withIfMatch(headers, rule.revision),
        })).toBeOK();
      }
    }
  }
});
