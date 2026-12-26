// e2e/automation-project.spec.ts — Multi-file Automation Project authoring in a real browser.
//
// Unit tests substitute Monaco. This spec uses the actual editor to navigate
// the tree, edit a module, add a module, import it
// from the logic entry, save, reload and confirm the tree survived, then break
// the build and confirm the failure is reported, non-destructive, and
// recoverable.
//
// Setup uses the API to create the automation and its pane, mirroring exactly
// what demo/seed/lib.mjs does, so the browser drives production-shaped data
// rather than a bespoke fixture. Each test re-seeds a known baseline so they can
// run in any order and be re-run against a dirty database.

import { test, expect, type Page, type APIRequestContext } from "@playwright/test";
import { API_URL } from "./constants";
import { adminAuth, layoutRevision, projectRevision, withIfMatch } from "./helpers";

const TAB_ID = "tab-e2e-project";
const TAB_NAME = "E2E Project";
/** Custom tabs are routed by slugified name (see tabNameToSlug). */
const TAB_SLUG = TAB_NAME.trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");
const RULE_NAME = "E2E Project Automation";

/** The baseline project each test starts from. */
const INITIAL_PROJECT = {
  logicEntry: "logic/index.ts",
  uiEntry: "ui/index.tsx",
  files: [
    {
      path: "logic/index.ts",
      content: [
        `import { LABEL } from "./constants";`,
        `export default async function run(context: EventContext) {`,
        `  state.set("label", LABEL);`,
        `}`,
      ].join("\n"),
    },
    { path: "logic/constants.ts", content: `export const LABEL = "initial-label";` },
    { path: "ui/index.tsx", content: `export default function View() {\n  return <div>project ui</div>;\n}` },
  ],
};

interface Seeded {
  ruleId: string;
  auth: { Authorization: string };
}

/**
 * Ensure the project automation, tab and pane exist, and reset the project to
 * the baseline. Returns the rule id and an auth header for assertions.
 */
async function seedBaseline(request: APIRequestContext): Promise<Seeded> {
  const auth = await adminAuth(request);

  const existing = await (await request.get(`${API_URL}/api/automations`, { headers: auth })).json() as
    Array<{ id: string; name: string }>;
  const found = existing.find((rule) => rule.name === RULE_NAME);

  let ruleId: string;
  if (found) {
    ruleId = found.id;
    const revision = await projectRevision(request, ruleId, auth);
    const reset = await request.put(`${API_URL}/api/automations/${ruleId}/project`, { headers: withIfMatch(auth, revision), data: INITIAL_PROJECT });
    expect(reset.ok(), `reset failed: ${reset.status()} ${await reset.text()}`).toBeTruthy();
  } else {
    const created = await request.post(`${API_URL}/api/automations`, {
      headers: auth,
      data: {
        name: RULE_NAME,
        ruleType: "script",
        triggerType: "mqtt",
        triggerTopic: "sensor/e2e/project",
        project: INITIAL_PROJECT,
      },
    });
    expect(created.ok(), `create failed: ${created.status()} ${await created.text()}`).toBeTruthy();
    ruleId = (await created.json()).id as string;
  }

  const now = new Date().toISOString();
  const currentLayoutRevision = await layoutRevision(request, auth);
  const layout = await request.put(`${API_URL}/api/layout`, {
    headers: withIfMatch(auth, currentLayoutRevision),
    data: {
      tabs: [{ id: TAB_ID, name: TAB_NAME, icon: "code", order: 0, pinned: false, createdAt: now }],
      panes: [{
        id: `${TAB_ID}-pane-0`, tabId: TAB_ID, x: 0, y: 0, w: 12, h: 24, createdAt: now,
        paneType: "automation", config: { ruleId, ruleName: RULE_NAME },
      }],
    },
  });
  expect(layout.ok(), `layout failed: ${layout.status()}`).toBeTruthy();
  return { ruleId, auth };
}

async function readProject(request: APIRequestContext, seeded: Seeded) {
  const res = await request.get(`${API_URL}/api/automations/${seeded.ruleId}/project`, { headers: seeded.auth });
  expect(res.ok()).toBeTruthy();
  return await res.json() as { files: Array<{ path: string; content: string }>; logicEntry: string; uiEntry: string | null };
}

/** Open the tab and enter the project editor. */
async function openProjectEditor(page: Page): Promise<void> {
  await page.goto(`/tab/${TAB_SLUG}`);
  await expect(page.getByText(RULE_NAME).first()).toBeVisible({ timeout: 20_000 });
  // This fresh document shows only a status pane. Importing monaco-setup in
  // the dashboard entry used to initialise the entire editor here.
  expect(await page.evaluate(() => "MonacoEnvironment" in window)).toBe(false);
  await page.getByRole("button", { name: "Edit", exact: true }).click();
  await expect(page.getByRole("button", { name: "Logic", exact: true })).toBeVisible({ timeout: 20_000 });
  await expect(page.getByRole("button", { name: "UI", exact: true })).toBeVisible();
  // Monaco is lazy-loaded behind Suspense.
  await expect(page.locator(".monaco-editor").first()).toBeVisible({ timeout: 30_000 });
  expect(await page.evaluate(() => "MonacoEnvironment" in window)).toBe(true);
  // Multi-file structure is progressive disclosure rather than the default surface.
  // The toggle is labelled "Files"; "Project files" is the heading inside the panel
  // it opens (3ca7ad8 reworked this toolbar), so matching the old name silently
  // matched nothing and left the tree closed for every assertion below.
  const projectFiles = page.getByRole("button", { name: "Files", exact: true });
  if (await projectFiles.isVisible()) await projectFiles.click();
  await expect(page.getByText("Project files", { exact: true })).toBeVisible();
}

const tree = (page: Page) => page.getByRole("complementary", { name: "Project files" });

/** Select a file in the project tree. */
async function selectFile(page: Page, filePath: string): Promise<void> {
  await tree(page).getByTitle(filePath, { exact: true }).click();
  await expect(page.locator(".monaco-editor").first()).toBeVisible();
}

/** Replace the active file's contents. insertText avoids Monaco auto-closing. */
async function replaceActiveContent(page: Page, content: string): Promise<void> {
  await page.locator(".monaco-editor").first().click();
  await page.keyboard.press("Control+A");
  await page.keyboard.press("Delete");
  await page.keyboard.insertText(content);
}

/**
 * The primary save action. `exact` matters: the editor toolbar also carries an
 * icon button titled "Save project", which a case-insensitive name match would
 * pick up as well.
 */
const saveButton = (page: Page) => page.getByRole("button", { name: "Save Automation", exact: true });

async function saveProject(page: Page): Promise<void> {
  await saveButton(page).click();
}

test.describe("Automation Project editor", () => {
  test("authors a multi-file project through the browser and persists it", async ({ page, request }) => {
    test.slow(); // Monaco plus several round trips.

    const seeded = await seedBaseline(request);

    // ── Open, and confirm the whole authored tree is browsable ──
    await openProjectEditor(page);
    for (const path of ["logic/index.ts", "logic/constants.ts", "ui/index.tsx"]) {
      await expect(tree(page).getByTitle(path, { exact: true })).toBeVisible();
    }
    const files = page.getByRole("button", { name: "Files", exact: true });
    const ui = page.getByRole("button", { name: "UI", exact: true });
    const logic = page.getByRole("button", { name: "Logic", exact: true });
    await expect(files).toHaveAttribute("aria-expanded", "true");
    await expect(tree(page).getByTitle("logic/index.ts")).toBeFocused();
    await page.keyboard.press("Escape");
    await expect(files).toBeFocused();
    await expect(logic).toHaveAttribute("aria-pressed", "true");
    await ui.press("Enter");
    await expect(ui).toHaveAttribute("aria-pressed", "true");
    await expect(logic).toHaveAttribute("aria-pressed", "false");
    await files.press("Space");
    await expect(tree(page).getByTitle("ui/index.tsx")).toBeFocused();
    await expect(tree(page).getByTitle("ui/index.tsx")).toHaveAttribute("aria-current", "true");

    // ── Navigate between files ──
    await selectFile(page, "logic/constants.ts");
    await expect(page.locator(".monaco-editor").first()).toContainText("initial-label");
    await selectFile(page, "ui/index.tsx");
    await expect(page.locator(".monaco-editor").first()).toContainText("project ui");

    // ── Edit an existing module ──
    await selectFile(page, "logic/constants.ts");
    await replaceActiveContent(page, `export const LABEL = "edited-label";`);
    await expect(page.locator(".monaco-editor").first()).toContainText("edited-label");

    // Format a literal data file with the self-hosted JSON worker. The generic
    // editor worker can display the file but cannot format its contents.
    const jsonPath = "shared/config.json";
    page.once("dialog", dialog => dialog.accept(jsonPath));
    await page.getByTitle("Add project file").click();
    await expect(tree(page).getByTitle(jsonPath)).toHaveAttribute("aria-current", "true");
    await replaceActiveContent(page, '{"sensor":{"enabled":true,"limit":23}}');
    const editor = page.locator(".monaco-editor").first();
    await expect(editor).toContainText("sensor");
    await page.getByTitle("Format current file").click();
    await expect(editor.locator(".view-line").nth(1)).toBeVisible();
    await expect(page.getByText("Could not format this file.")).toHaveCount(0);

    // ── Create a new module, then import it from the logic entry ──
    page.once("dialog", (dialog) => dialog.accept("logic/extra.ts"));
    await page.getByTitle("Add project file").click();
    await expect(tree(page).getByTitle("logic/extra.ts", { exact: true })).toBeVisible();
    await replaceActiveContent(page, `export const EXTRA = "extra-value";`);

    await selectFile(page, "logic/index.ts");
    await replaceActiveContent(page, [
      `import { LABEL } from "./constants";`,
      `import { EXTRA } from "./extra";`,
      `export default async function run(context: EventContext) {`,
      `  state.set("label", LABEL + "/" + EXTRA);`,
      `}`,
    ].join("\n"));

    // ── Save: the bundle must build with the new cross-module import ──
    await saveProject(page);
    // Returning to status mode is the pane's success signal.
    await expect(page.getByRole("button", { name: "Edit", exact: true })).toBeVisible({ timeout: 20_000 });

    // ── Server-side truth: the authored tree moved ──
    const stored = await readProject(request, seeded);
    expect(stored.files.map((f) => f.path).sort()).toEqual([
      "logic/constants.ts", "logic/extra.ts", "logic/index.ts", jsonPath, "ui/index.tsx",
    ]);
    const formatted = stored.files.find(file => file.path === jsonPath)!.content;
    expect(formatted).toContain("\n");
    expect(JSON.parse(formatted)).toEqual({ sensor: { enabled: true, limit: 23 } });
    expect(stored.files.find((f) => f.path === "logic/extra.ts")!.content).toContain("extra-value");
    expect(stored.files.find((f) => f.path === "logic/constants.ts")!.content).toContain("edited-label");

    // ── Reload: the authored tree survives a fresh page load ──
    await openProjectEditor(page);
    await expect(tree(page).getByTitle("logic/extra.ts", { exact: true })).toBeVisible();
    await selectFile(page, "logic/extra.ts");
    await expect(page.locator(".monaco-editor").first()).toContainText("extra-value");
    await selectFile(page, "logic/constants.ts");
    await expect(page.locator(".monaco-editor").first()).toContainText("edited-label");
  });

  test("keeps similar and punctuated filenames distinct through editing, save and reload", async ({ page, request }) => {
    test.slow();
    const seeded = await seedBaseline(request);
    await openProjectEditor(page);

    // These are literal project paths. Monaco treats a model name as a URI.
    const samples = [
      ["logic/new file.ts", "spacedMarker"],
      ["logic/new%20file.ts", "escapedMarker"],
      ["logic/it's #1?.ts", "punctuationMarker"],
      ["logic/温度 °C.ts", "temperatureMarker"],
    ] as const;
    const source = (marker: string) => `export const ${marker} = 1;`;
    const editor = page.locator(".monaco-editor").first();
    for (const [path, marker] of samples) {
      page.once("dialog", dialog => dialog.accept(path));
      await page.getByTitle("Add project file").click();
      await expect(tree(page).getByTitle(path, { exact: true })).toHaveAttribute("aria-current", "true");
      await expect(editor).toBeVisible();
      await replaceActiveContent(page, source(marker));
      await expect(editor).toContainText(marker);
    }

    const verifyFiles = async () => {
      for (const [path, marker] of samples) {
        await selectFile(page, path);
        await expect(editor).toContainText(marker);
      }
    };
    await verifyFiles();
    await saveProject(page);
    await expect(page.getByRole("button", { name: "Edit", exact: true })).toBeVisible({ timeout: 20_000 });
    const stored = await readProject(request, seeded);
    for (const [path, marker] of samples) {
      expect(stored.files.find(file => file.path === path)?.content).toBe(source(marker));
    }

    await openProjectEditor(page);
    await verifyFiles();
  });

  test("shows and clears a TypeScript diagnostic before saving", async ({ page, request }) => {
    test.slow();
    await seedBaseline(request);
    await openProjectEditor(page);
    await selectFile(page, "logic/constants.ts");

    // A worker can start without serving diagnostics. This assignment parses
    // and bundles successfully, so only a semantic check can flag the mismatch.
    const editor = page.locator(".monaco-editor").first();
    const errors = editor.locator(".squiggly-error");
    await replaceActiveContent(page, 'export const LABEL: number = "tank";');
    await expect(errors.first()).toBeVisible({ timeout: 20_000 });
    await editor.getByText("LABEL", { exact: true }).first().hover();
    await expect(page.getByText(/Type 'string' is not assignable to type 'number'/).first()).toBeVisible();
    await page.keyboard.press("Escape");

    await replaceActiveContent(page, 'export const LABEL: string = "tank";');
    await expect(editor).toContainText("LABEL: string");
    await expect(errors).toHaveCount(0);
  });

  for (const blocked of [false, true]) {
    const title = blocked
      ? "warns when local TypeScript checks fail and still rejects and repairs a broken build"
      : "surfaces a compile failure, keeps the working project, and recovers";
    test(title, async ({ page, request }) => {
      test.slow();

      const seeded = await seedBaseline(request);
      const before = await readProject(request, seeded);
      if (blocked) await page.route(/\/assets\/project-ts\.worker-.*\.js/, route => route.abort("failed"));

      await openProjectEditor(page);
      const warning = page.getByRole("alert").filter({ hasText: "Local TypeScript checks are unavailable" });
      if (blocked) await expect(warning).toBeVisible({ timeout: 20_000 });

      await selectFile(page, "logic/index.ts");
      await replaceActiveContent(page, [
        `import { MISSING } from "./definitely-not-here";`,
        `export default async function run(context: EventContext) {`,
        `  state.set("label", MISSING);`,
        `}`,
      ].join("\n"));
      // Wait for the server rejection. The missing path is already visible in the source.
      const [rejected] = await Promise.all([
        page.waitForResponse(res => res.request().method() === "PUT" &&
          res.url() === `${API_URL}/api/automations/${seeded.ruleId}`),
        saveProject(page),
      ]);
      expect(rejected.status()).toBe(400);
      expect(await rejected.text()).toContain("definitely-not-here");
      await expect(page.getByText(/Project import not found: .*definitely-not-here/)).toBeVisible();
      await expect(saveButton(page)).toBeEnabled();
      await expect(warning).toHaveCount(blocked ? 1 : 0);

      const during = await readProject(request, seeded);
      expect(during.files).toEqual(before.files);
      expect(during.logicEntry).toBe(before.logicEntry);
      expect(during.uiEntry).toBe(before.uiEntry);

      await replaceActiveContent(page, [
        `import { LABEL } from "./constants";`,
        `export default async function run(context: EventContext) {`,
        `  state.set("label", LABEL + "|repaired");`,
        `}`,
      ].join("\n"));
      await saveProject(page);
      await expect(page.getByRole("button", { name: "Edit", exact: true })).toBeVisible({ timeout: 20_000 });

      const after = await readProject(request, seeded);
      expect(after.files.find((f) => f.path === "logic/index.ts")!.content).toContain(`LABEL + "|repaired"`);
    });
  }
});
