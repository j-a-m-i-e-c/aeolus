import { randomUUID } from "node:crypto";
import { expect, test, type Locator } from "@playwright/test";
import { API_URL } from "./constants";
import { adminAuth, withIfMatch } from "./helpers";

test("resuming a dashboard panel pauses a different panel and keeps six live", async ({ page, request }) => {
  const auth = await adminAuth(request);
  const layoutUrl = `${API_URL}/api/layout`;
  const rulesUrl = `${API_URL}/api/automations`;
  const original = await request.get(layoutUrl, { headers: auth });
  await expect(original).toBeOK();
  const { tabs, panes, revision } = await original.json() as { tabs: unknown[]; panes: unknown[]; revision: number };
  expect(Number.isInteger(revision)).toBe(true);

  // Each pane owns a separate frame even when it displays the same project.
  const tab = `panels-${randomUUID()}`;
  const created = await request.post(rulesUrl, {
    headers: auth,
    data: {
      name: tab, ruleType: "script", triggerType: "none", enabled: true,
      project: {
        logicEntry: "logic/index.ts", uiEntry: "ui/index.tsx",
        files: [
          { path: "logic/index.ts", content: "export default function run() {}" },
          { path: "ui/index.tsx", content: 'export default function View() { return <span>Panel online</span>; }' },
        ],
      },
    },
  });
  await expect(created).toBeOK();
  const rule = await created.json() as { id: string; revision: number };
  let installedRevision: number | undefined;
  try {
    const createdAt = Date.now();
    const panels = Array.from({ length: 7 }, (_, i) => ({
      id: `${tab}-${i}`, tabId: tab, paneType: "automation", createdAt,
      x: (i % 2) * 6, y: Math.floor(i / 2) * 6, w: 6, h: 6,
      config: { ruleId: rule.id, ruleName: `Panel ${i + 1}` },
    }));
    const saved = await request.put(layoutUrl, {
      headers: withIfMatch(auth, revision),
      data: {
        tabs: [...tabs, { id: tab, name: tab, icon: "code", order: tabs.length, pinned: false, createdAt }],
        panes: [...panes, ...panels],
      },
    });
    await expect(saved).toBeOK();
    installedRevision = (await saved.json()).revision;
    expect(Number.isInteger(installedRevision)).toBe(true);

    await page.goto(`/tab/${tab}`);
    const cards = page.locator(".react-grid-item");
    const resume = page.getByRole("button", { name: `Resume panel for ${tab}`, exact: true });
    const paused = cards.filter({ has: resume });
    const pausedHeading = paused.getByText(/^Panel [1-7]$/);
    const frames = page.getByTitle("Custom UI sandbox", { exact: true });
    const checkContent = (frame: Locator) =>
      expect(frame.contentFrame().getByText("Panel online", { exact: true })).toBeVisible({ timeout: 20_000 });

    // Handshake order varies. Identify the paused pane by its dashboard heading
    // and wait for the authored component in every other pane before resuming.
    await expect(resume).toBeVisible({ timeout: 20_000 });
    await expect(resume).toHaveAccessibleDescription(/Display paused.*6 custom panels/);
    await expect(paused.getByTitle("Custom UI sandbox")).toHaveCount(0);
    await expect(frames).toHaveCount(6);
    await expect(cards.filter({ has: frames })).toHaveCount(6);
    await Promise.all((await frames.all()).map(checkContent));
    const heading = await pausedHeading.innerText();
    const originalCard = cards.filter({ has: page.getByText(heading, { exact: true }) });

    await resume.click();
    await checkContent(originalCard.getByTitle("Custom UI sandbox"));
    await expect(frames).toHaveCount(6);
    await expect(cards.filter({ has: frames })).toHaveCount(6);
    await expect(resume).toBeVisible();
    await expect(pausedHeading).not.toHaveText(heading);
    await expect(paused.getByTitle("Custom UI sandbox")).toHaveCount(0);
  } finally {
    // Restore only the revision installed here. Do not overwrite a later edit.
    try {
      if (installedRevision !== undefined) {
        await expect.soft(await request.put(layoutUrl, {
          headers: withIfMatch(auth, installedRevision), data: { tabs, panes },
        })).toBeOK();
      }
    } finally {
      await expect(await request.delete(`${rulesUrl}/${rule.id}`, {
        headers: withIfMatch(auth, rule.revision),
      })).toBeOK();
    }
  }
});
