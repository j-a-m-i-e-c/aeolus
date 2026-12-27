import { randomUUID } from "node:crypto";
import { expect, test } from "@playwright/test";
import { API_URL } from "./constants";
import { adminAuth, withIfMatch } from "./helpers";

const settings = `${API_URL}/api/system/automation-networking`;
const rules = `${API_URL}/api/automations`;
const subnet = "192.168.241.0/24";

interface Policy {
  enabled: boolean;
  networks: string[];
  revision: number;
  projects: { id: string; allowed: boolean }[];
}

test("an admin grants local HTTP to just one project, then revokes it and switches it off", async ({ page, request }) => {
  const headers = await adminAuth(request);
  const created: { id: string; revision: number }[] = [];
  const name = `Networking ${randomUUID()}`;
  const control = `Unselected ${randomUUID()}`;
  const tab = page.getByRole("button", { name: "Automation networking" });
  const toggle = page.getByRole("switch", { name: "Allow local HTTP requests" });
  const networks = page.getByRole("textbox", { name: "Approved networks" });
  const projects = page.getByRole("group", { name: "Automation Projects" });
  const selected = projects.getByRole("checkbox", { name });
  const unselected = projects.getByRole("checkbox", { name: control });

  let original: Policy | undefined;
  let savedRevision: number | undefined;
  const open = async () => {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === settings && r.request().method() === "GET"),
      tab.click(),
    ]);
    expect(response.ok()).toBeTruthy();
    return response.json() as Promise<Policy>;
  };
  const save = async () => {
    const [response] = await Promise.all([
      page.waitForResponse(r => r.url() === settings && r.request().method() === "PUT"),
      page.getByRole("button", { name: "Save changes", exact: true }).click(),
    ]);
    expect(response.ok()).toBeTruthy();
    const policy = await response.json() as Policy;
    savedRevision = policy.revision;
    await expect(page.getByRole("status").filter({ hasText: "Changes saved" })).toBeVisible();
    return policy;
  };

  try {
    // The disposable stack is guarded by global setup. Neither project has a
    // trigger or any network code. The subnet is only a settings value.
    for (const label of [name, control]) {
      const response = await request.post(rules, { headers, data: {
        name: label, ruleType: "script", triggerType: "none",
        project: {
          logicEntry: "logic/index.ts",
          files: [{ path: "logic/index.ts", content: "export default function run() {}" }],
        },
      } });
      expect(response.ok()).toBeTruthy();
      created.push(await response.json());
    }

    await page.goto("/security");
    original = await open();
    expect(original.enabled).toBe(false);
    expect(original.projects.filter(p => p.allowed)).toEqual([]);
    await expect(toggle).toBeChecked({ checked: false });
    await toggle.press("Space");
    await networks.fill(subnet);
    await selected.check();
    await expect(unselected).toBeChecked({ checked: false });
    const granted = await save();
    expect(granted.enabled).toBe(true);
    expect(granted.projects.filter(p => p.allowed).map(p => p.id)).toEqual([created[0].id]);

    await page.reload();
    expect((await open()).revision).toBe(granted.revision);
    await expect(toggle).toBeChecked();
    await expect(networks).toHaveValue(subnet);
    await expect(selected).toBeChecked();
    await expect(unselected).toBeChecked({ checked: false });
    await selected.uncheck();
    await toggle.press("Space");
    const revoked = await save();
    expect(revoked.enabled).toBe(false);
    expect(revoked.projects.filter(p => p.allowed)).toEqual([]);
  } finally {
    try {
      // Never fetch a newer revision to force a restore over someone else's save.
      if (original && savedRevision !== undefined) {
        const restore = await request.put(settings, { headers, data: {
          enabled: false, networks: original.networks, projectIds: [], revision: savedRevision,
        } });
        expect.soft(restore.ok()).toBeTruthy();
      }
    } finally {
      for (const rule of created) {
        const removed = await request.delete(`${rules}/${rule.id}`, { headers: withIfMatch(headers, rule.revision) });
        expect.soft(removed.ok()).toBeTruthy();
      }
    }
  }
});
