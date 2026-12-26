import { randomUUID } from "node:crypto";
import { test, expect, type Page } from "@playwright/test";
import { API_URL } from "./constants";
import { adminAuth, withIfMatch } from "./helpers";

async function verifyRenderedPane(page: Page, tab: string) {
  await page.goto(`/tab/${tab}`);
  const iframe = page.getByTitle("Custom UI sandbox", { exact: true });
  await expect(iframe).toHaveAttribute("sandbox", "allow-scripts");
  await expect(iframe).toHaveAttribute("src", "/sandbox.html");

  // Waiting for authored content exercises the real host, handshake and module load.
  // Evaluate inside that same document, never a test-created iframe or about:blank.
  const view = iframe.contentFrame().getByText(tab, { exact: true });
  await expect(view).toBeVisible({ timeout: 20_000 });
  expect(await view.evaluate(() => window.origin)).toBe("null");
  expect(await view.evaluate(() => {
    try { localStorage.setItem("escape", "1"); return "allowed"; }
    catch (error) { return error instanceof DOMException ? error.name : "blocked"; }
  })).toBe("SecurityError");

  // CORS alone could hide a successful request from the opaque origin. A no-cors
  // fetch would still resolve in that case. Also check that no request got out.
  const requests: string[] = [];
  await page.route("**/api/health?sandbox-probe", (route) => {
    requests.push(route.request().url());
    return route.fulfill({ status: 200, body: "ok" });
  });
  expect(await view.evaluate(async () => {
    try { await fetch("/api/health?sandbox-probe", { mode: "no-cors" }); return "allowed"; }
    catch { return "blocked"; }
  })).toBe("blocked");
  expect(requests).toEqual([]);
}

test("custom UI sandbox has an opaque origin and no direct network/storage escape", async ({ page, request }) => {
  const auth = await adminAuth(request);
  const layoutUrl = `${API_URL}/api/layout`;
  const original = await request.get(layoutUrl, { headers: auth });
  await expect(original).toBeOK();
  const { tabs, panes, revision } = await original.json() as { tabs: unknown[]; panes: unknown[]; revision: number };
  expect(Number.isInteger(revision)).toBe(true);

  const tab = `sandbox-${randomUUID()}`;
  const created = await request.post(`${API_URL}/api/automations`, {
    headers: auth,
    data: {
      name: tab, ruleType: "script", triggerType: "none", enabled: true,
      project: {
        logicEntry: "logic/index.ts", uiEntry: "ui/index.tsx",
        files: [
          { path: "logic/index.ts", content: 'export default async function run() { state.delete("reading"); }' },
          { path: "ui/index.tsx", content: `
            export default function View(aeolus: CustomComponentProps) {
              const reading = aeolus.read("reading");
              return <div>
                <span>${tab}</span>
                <span>Reading {reading === undefined ? "pending" : String(reading)}</span>
                <input aria-label="Local note" />
              </div>;
            }
          ` },
        ],
      },
    },
  });
  await expect(created).toBeOK();
  const rule = await created.json() as { id: string; revision: number };
  let seededRevision: number | undefined;
  try {
    const createdAt = Date.now();
    const layout = await request.put(layoutUrl, {
      headers: withIfMatch(auth, revision),
      data: {
        tabs: [...tabs, { id: tab, name: tab, icon: "code", order: tabs.length, pinned: false, createdAt }],
        panes: [...panes, {
          id: `${tab}-pane`, tabId: tab, x: 0, y: 0, w: 12, h: 24, createdAt,
          paneType: "automation", config: { ruleId: rule.id, ruleName: tab },
        }],
      },
    });
    await expect(layout).toBeOK();
    seededRevision = (await layout.json() as { revision: number }).revision;
    // The iframe and the dashboard socket become ready independently.
    let connected = false;
    page.on("websocket", socket => {
      if (new URL(socket.url()).pathname !== "/ws") return;
      socket.on("framereceived", ({ payload }) => {
        if (typeof payload === "string" && JSON.parse(payload).type === "snapshot") connected = true;
      });
    });
    await verifyRenderedPane(page, tab);
    await expect.poll(() => connected).toBe(true);

    // Exercise the full state update path through WebSocket and MessagePort.
    // An uncontrolled input loses its local value if the frame is rebuilt.
    const sandbox = page.getByTitle("Custom UI sandbox", { exact: true }).contentFrame();
    const note = sandbox.getByRole("textbox", { name: "Local note" });
    await note.fill("Keep this draft");
    const ruleUrl = `${API_URL}/api/automations/${rule.id}`;
    const putReading = async (value: number | null) => {
      const update = await request.put(`${ruleUrl}/state`, {
        headers: auth, data: { key: "reading", value },
      });
      await expect(update).toBeOK();
      await expect(sandbox.getByText(`Reading ${value}`, { exact: true })).toBeVisible();
      await expect(note).toHaveValue("Keep this draft");
    };
    for (const value of [20, 0, null]) await putReading(value);
    const missing = sandbox.getByText("Reading pending", { exact: true });
    await expect(await request.delete(`${ruleUrl}/state/reading`, { headers: auth })).toBeOK();
    await expect(missing).toBeVisible();
    await expect(note).toHaveValue("Keep this draft");

    await putReading(42);
    await expect(await request.post(`${ruleUrl}/fire`, { headers: auth, data: {} })).toBeOK();
    await expect(missing).toBeVisible();
    await expect(note).toHaveValue("Keep this draft");
  } finally {
    // Use the revisions we wrote. A competing edit must never be overwritten.
    try {
      if (seededRevision !== undefined) {
        await expect.soft(await request.put(layoutUrl, {
          headers: withIfMatch(auth, seededRevision), data: { tabs, panes },
        })).toBeOK();
      }
    } finally {
      await expect(await request.delete(`${API_URL}/api/automations/${rule.id}`, {
        headers: withIfMatch(auth, rule.revision),
      })).toBeOK();
    }
  }
});
