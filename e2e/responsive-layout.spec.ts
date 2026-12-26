// A responsive layout is a local projection of the shared twelve-column grid.
import { test, expect, type APIRequestContext, type Locator, type Page } from "@playwright/test";
import { API_URL } from "./constants";
import { adminAuth, layoutRevision, withIfMatch } from "./helpers";

const url = `${API_URL}/api/layout`;
type Geometry = { id: string; x: number; y: number; w: number; h: number };

async function openGrid(page: Page, request: APIRequestContext, panes: Geometry[]) {
  const auth = await adminAuth(request);
  const tabId = "tab-e2e-grid";
  const createdAt = Date.now();
  const seed = await request.put(url, {
    headers: withIfMatch(auth, await layoutRevision(request, auth)),
    data: {
      tabs: [{ id: tabId, name: "E2E Grid", icon: "code", order: 0, pinned: false, createdAt }],
      panes: panes.map(pane => ({ ...pane, tabId, paneType: "sensor-panel", config: { ruleName: pane.id }, createdAt })),
    },
  });
  expect(seed.ok()).toBeTruthy();
  const initial = await layoutRevision(request, auth);
  await page.clock.install();
  await page.setViewportSize({ width: 1280, height: 900 });
  await page.goto("/tab/e2e-grid");
  const grid = page.locator(".react-grid-layout");
  const read = async () => {
    const stored = await request.get(url, { headers: auth });
    expect(stored.ok()).toBeTruthy();
    return await stored.json() as { revision: number; panes: Geometry[] };
  };
  return { initial, grid, read };
}

async function drag(page: Page, handle: Locator, dx: number, dy: number) {
  await handle.hover();
  const box = (await handle.boundingBox())!;
  const committed = page.waitForResponse(res => res.url() === url && res.request().method() === "PUT");
  await page.mouse.down();
  await page.mouse.move(box.x + box.width / 2 + dx, box.y + box.height / 2 + dy, { steps: 8 });
  await page.mouse.up();
  await page.clock.fastForward(3_000);
  expect((await committed).ok()).toBeTruthy();
}

test("viewing a narrow dashboard keeps the shared layout until an explicit resize or drag", async ({ page, request }) => {
  const other = { id: "Other", x: 0, y: 0, w: 12, h: 3 };
  const { grid, initial, read } = await openGrid(page, request, [other, { id: "Wide", x: 0, y: 3, w: 12, h: 3 }]);
  const pane = grid.locator(".react-grid-item").filter({ hasText: "Wide" });
  await expect(pane).toBeVisible();

  // Cross the 12↔6-column breakpoint and run past the store's save debounce.
  for (const width of [1280, 1600, 1280]) {
    await page.setViewportSize({ width, height: 900 });
    await expect.poll(() => grid.evaluate(el => el.clientWidth)).toBeGreaterThan(768);
    await expect.poll(() => grid.evaluate(el => el.clientWidth > 996)).toBe(width === 1600);
    // ResizeObserver delivers the new width after the container itself changes.
    // Wait for the full-width pane to follow it before advancing the clock.
    await expect.poll(() => pane.evaluate(el => el.parentElement!.clientWidth - el.getBoundingClientRect().width)).toBe(20);
    await page.clock.fastForward(3_000);
    expect((await read()).revision).toBe(initial);
  }

  async function storedPane() {
    const { panes } = await read();
    expect(panes.find(p => p.id === other.id)).toMatchObject(other);
    return panes.find(p => p.id === "Wide");
  }

  // At six columns a height-only edit must preserve the original full width.
  const grip = pane.locator(".react-resizable-handle-se");
  await drag(page, grip, 0, 70);
  expect(await storedPane()).toMatchObject({ x: 0, w: 12, h: 4 });
  await drag(page, grip, -320, 0);
  expect(await storedPane()).toMatchObject({ x: 0, w: 4, h: 4 });
  await drag(page, pane.locator(".pane-drag-handle"), 160, 0);
  expect(await storedPane()).toMatchObject({ x: 1, w: 4, h: 4 });
});

test("keyboard resize saves once and keeps the desktop width after reload", async ({ page, request }) => {
  const pane = { id: "Wide", x: 0, y: 0, w: 12, h: 3 };
  const { grid, initial, read } = await openGrid(page, request, [pane]);
  const grip = grid.getByRole("slider", { name: "Resize southeast" });
  await expect(grip).toHaveAttribute("aria-valuetext", "6 by 3");
  await expect(grip).toHaveAttribute("tabindex", "0");

  let writes = 0;
  page.on("request", req => {
    if (req.url() === url && req.method() === "PUT") writes++;
  });
  const saved = page.waitForResponse(res => res.url() === url && res.request().method() === "PUT");
  await grip.press("ArrowDown");
  await expect(grip).toHaveAttribute("aria-valuetext", "6 by 4");
  await page.clock.fastForward(3_000);
  expect((await saved).ok()).toBeTruthy();

  // Cross back to twelve columns and allow any duplicate save to fire.
  await page.setViewportSize({ width: 1600, height: 900 });
  await expect(grip).toHaveAttribute("aria-valuetext", "12 by 4");
  await page.clock.fastForward(3_000);
  await page.reload();
  await expect(grip).toHaveAttribute("aria-valuetext", "12 by 4");
  await page.clock.fastForward(3_000);
  expect(await read()).toMatchObject({ revision: initial + 1, panes: [{ ...pane, h: 4 }] });
  expect(writes).toBe(1);
});

test("reordering stacked panes keeps the preview order after saving and reloading", async ({ page, request }) => {
  const panes = ["One", "Two", "Three"].map((id, i) => ({ id, x: i * 4, y: 0, w: 4, h: 3 }));
  const { grid, read } = await openGrid(page, request, panes);
  const handles = grid.locator(".pane-drag-handle");
  const order = () => handles.evaluateAll(els =>
    els.sort((a, b) => a.getBoundingClientRect().top - b.getBoundingClientRect().top).map(el => el.textContent),
  );
  // On a six-column grid the three panes form a stack, each three rows tall.
  await expect.poll(() => grid.evaluate(el => el.clientHeight)).toBe(640);
  await drag(page, handles.filter({ hasText: "Two" }), 0, -210);
  await expect.poll(order).toEqual(["Two", "One", "Three"]);
  const saved = await read();
  for (const [i, pane] of panes.entries()) {
    expect(saved.panes.find(p => p.id === pane.id)).toMatchObject({ ...pane, y: [3, 0, 6][i] });
  }
  await page.reload();
  await expect.poll(order).toEqual(["Two", "One", "Three"]);
});
