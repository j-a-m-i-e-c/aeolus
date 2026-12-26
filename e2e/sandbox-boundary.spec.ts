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

test("nginx serves separate dashboard and sandbox policies and permits the frame module", async ({ request }) => {
  // Request the deployed responses, including an SPA fallback path, without following redirects.
  for (const path of ["/dashboard", "/sandbox.html"]) {
    const response = await request.get(path, { maxRedirects: 0 });
    expect(response.status()).toBe(200);
    const headers = response.headers();
    expect(headers["content-type"]).toContain("text/html");
    expect(headers["cache-control"]).toContain("no-store");
    expect(headers["x-content-type-options"]).toBe("nosniff");
    expect(headers["x-frame-options"]).toBe("SAMEORIGIN");
    const policy = headers["content-security-policy"].split(";").map(rule => rule.trim());
    if (path === "/dashboard") {
      expect(policy).toContain("script-src 'self'");
      expect(policy).toContain("frame-src 'self'");
      continue;
    }
    expect(policy).toContain("default-src 'none'");
    expect(policy).toContain("connect-src 'none'");
    expect(policy).toContain("script-src 'self' blob:");

    const script = (await response.text()).match(/<script\b[^>]*\bsrc="(\/assets\/[\w.-]+\.js)"/);
    expect(script).not.toBeNull();
    const asset = await request.get(script![1], { headers: { Origin: "null" }, maxRedirects: 0 });
    expect(asset.status()).toBe(200);
    expect(asset.headers()["content-type"]).toContain("javascript");
    expect(asset.headers()["access-control-allow-origin"]).toBe("*");
    expect(asset.headers()["cache-control"]).toContain("immutable");
  }
});
