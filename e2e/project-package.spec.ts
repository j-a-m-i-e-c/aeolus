// e2e/project-package.spec.ts — Portable Automation Projects (F1) between the two
// disposable installations of the E2E stack: A is the `peer` service, B is the backend
// under test with its dashboard.
//
//  1. A authors a project that declares a pump role and a Project API, binds the role to
//     A's own pump, publishes the API, and exports the package.
//  2. B imports the file in its dashboard: inspect first, then add it to the Library.
//  3. B installs it with a reviewed trigger and the required role left unbound: the
//     automation is disabled and the server refuses to enable it.
//  4. The activation screen shows the server's trust notice, the readiness and the
//     wording rules; B binds its own pump there. The source changes behind the review,
//     so the enable is refused and the screen asks again; the second attempt enables it.
//  5. A second copy is installed with a different local pump and left disabled. It stays
//     disabled across a restart of B; enabling it from the list goes through the
//     activation screen. Each copy's Logic receives its own pump.
//  6. Neither copy has a Project API on B: no slug, record, snapshot or client.
//  7. B exports an installed copy from its dashboard: the file carries the edited source
//     and no binding.

import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";
import { test, expect, request as playwrightRequest, type APIRequestContext } from "@playwright/test";
import { ADMIN, API_URL, BACKEND_CONTAINER, PEER_CONTAINER, PEER_URL } from "./constants";
import { adminAuth, layoutRevision, withIfMatch } from "./helpers";

test.use({ actionTimeout: 20_000 });

const RUN = Date.now().toString(36);
const PACKAGE_ID = `e2e.water.r${RUN}`;
const SLUG = `water-a-${RUN}`;
const TAB_ID = `tab-packages-${RUN}`;
const TAB_NAME = `Packages ${RUN}`;
const TAB_SLUG = TAB_NAME.toLowerCase().replace(/\s+/g, "-");
const PUMP_A = `site-a-main-${RUN}`;
const NORTH = `site-b-north-${RUN}`;
const SOUTH = `site-b-south-${RUN}`;
const deviceId = (name: string) => `pump-${name}`;

const ROUTES = {
  version: 1,
  routes: [{
    id: "level", method: "GET", path: "/level", handler: "level",
    response: { type: "object", properties: { level: { type: "number" } }, required: ["level"], additionalProperties: false },
  }],
};
const LOGIC = [
  "export default async function run() {",
  "  // Each installation's binding decides which local pump this is.",
  "  const pump = roles.device(\"pump\");",
  "  state.set(\"boundPump\", pump ?? \"none\");",
  "}",
  "",
].join("\n");
const PROJECT = {
  logicEntry: "logic/index.ts",
  uiEntry: null,
  files: [
    { path: "logic/index.ts", content: LOGIC },
    { path: "api/routes.json", content: JSON.stringify(ROUTES, null, 2) },
    { path: "api/handlers.ts", content: "export function level() { return { level: 1 }; }\n" },
  ],
};
const METADATA = {
  package: { id: PACKAGE_ID, name: "Water management", version: "1.0.0" },
  requirements: { roles: [{ name: "pump", description: "Fills the tank", deviceType: "pump", capabilities: ["on/off"] }], connectors: [] },
};

type Auth = { Authorization: string };
interface Listed { id: string; name: string; enabled: boolean; revision: number; package?: { installed: boolean } | null }

function docker(action: "restart", container: string): void {
  if (!container.startsWith("aeolus-e2e-")) throw new Error(`refusing to ${action} ${container}`);
  execFileSync("docker", [action, container], { stdio: "pipe", timeout: 90_000 });
}

function dockerAvailable(): boolean {
  try {
    execFileSync("docker", ["inspect", PEER_CONTAINER], { stdio: "pipe", timeout: 15_000 });
    return true;
  } catch {
    return false;
  }
}

async function waitHealthy(url: string, timeoutMs = 90_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      if ((await fetch(`${url}/api/health`)).ok) return;
    } catch { /* not up yet */ }
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`${url} did not become healthy`);
}

/** Installation A: its own request context, so its cookies never mix with B's. */
async function peer(): Promise<{ api: APIRequestContext; auth: Auth }> {
  const health = await (await fetch(`${PEER_URL}/api/health`)).json() as { e2e?: boolean };
  expect(health.e2e === true, "the peer must be a disposable E2E installation").toBe(true);
  const api = await playwrightRequest.newContext({ baseURL: PEER_URL });
  const status = await (await api.get("/api/auth/status")).json() as { needsSetup?: boolean };
  const response = status.needsSetup
    ? await api.post("/api/auth/setup", { data: { username: ADMIN.username, password: ADMIN.password } })
    : await api.post("/api/auth/login", { data: { username: ADMIN.username, password: ADMIN.password } });
  expect(response.ok(), `peer sign-in failed: ${response.status()}`).toBe(true);
  return { api, auth: { Authorization: `Bearer ${(await response.json()).accessToken as string}` } };
}

/** Publish a pump's state on an installation's own broker and wait for the device. */
async function pumpDevice(api: APIRequestContext, base: string, auth: Auth, name: string): Promise<string> {
  const topic = `pump/${name}`;
  const published = await api.post(`${base}/api/mqtt/publish`, { headers: auth, data: { topic, payload: { state: "off" } } });
  expect(published.ok(), `publish failed: ${published.status()}`).toBe(true);
  await expect.poll(async () => {
    const devices = await (await api.get(`${base}/api/devices`, { headers: auth })).json() as Array<{ id: string; type: string }>;
    return devices.find((device) => device.id === deviceId(name))?.type;
  }, { timeout: 30_000 }).toBe("pump");
  return deviceId(name);
}

const ok = async (response: Awaited<ReturnType<APIRequestContext["get"]>>, what: string) => {
  expect(response.ok(), `${what}: ${response.status()} ${await response.text()}`).toBe(true);
  return response;
};

let peerAutomation: string | undefined;

test.describe("Portable Automation Projects between two installations", () => {
  test.beforeAll(() => {
    if (!dockerAvailable()) {
      if (process.env.CI) throw new Error(`${PEER_CONTAINER} is not running; start the stack with make e2e-up`);
      test.skip(true, `${PEER_CONTAINER} is not running (make e2e-up starts it)`);
    }
  });

  test.afterEach(async ({ request }) => {
    // Pass or fail, remove what this run created on both installations.
    await waitHealthy(API_URL).catch(() => undefined);
    const b = await adminAuth(request);
    const rules = await (await request.get(`${API_URL}/api/automations`, { headers: b })).json().catch(() => []) as Listed[];
    for (const rule of rules.filter((candidate) => candidate.name.startsWith("Tank "))) {
      await request.delete(`${API_URL}/api/automations/${rule.id}`, { headers: withIfMatch(b, rule.revision) }).catch(() => undefined);
    }
    const entries = await (await request.get(`${API_URL}/api/project-packages/library`, { headers: b })).json().catch(() => []) as Array<{ id: string; packageId: string }>;
    for (const entry of entries.filter((candidate) => candidate.packageId === PACKAGE_ID)) {
      await request.delete(`${API_URL}/api/project-packages/library/${entry.id}`, { headers: b }).catch(() => undefined);
    }
    if (peerAutomation) {
      const a = await peer().catch(() => undefined);
      if (a) {
        const revision = (await (await a.api.get(`/api/automations/${peerAutomation}/project`, { headers: a.auth })).json() as { revision: number }).revision;
        await a.api.delete(`/api/automations/${peerAutomation}`, { headers: withIfMatch(a.auth, revision) }).catch(() => undefined);
      }
    }
  });

  test("export on A, import, install, bind and activate on B, across a restart", async ({ page, request }, testInfo) => {
    test.setTimeout(360_000);
    const a = await peer();
    const b = await adminAuth(request);

    // 1. A authors the project, binds its own pump, publishes the API and exports.
    const pumpOnA = await pumpDevice(a.api, PEER_URL, a.auth, PUMP_A);
    const created = await ok(await a.api.post("/api/automations", {
      headers: a.auth,
      data: { name: "Water management", ruleType: "script", triggerType: "mqtt", triggerTopic: "site-a/tank/tick", project: PROJECT },
    }), "creating the project on A");
    const authored = await created.json() as { id: string; revision: number };
    peerAutomation = authored.id;
    await ok(await a.api.put(`/api/automations/${authored.id}/package-metadata`, { headers: withIfMatch(a.auth, authored.revision), data: METADATA }), "metadata on A");
    await ok(await a.api.put(`/api/automations/${authored.id}/role-bindings`, { headers: withIfMatch(a.auth, authored.revision + 1), data: { bindings: { pump: pumpOnA } } }), "binding on A");
    await ok(await a.api.put(`/api/project-apis/${authored.id}/slug`, { headers: a.auth, data: { slug: SLUG } }), "slug on A");
    const declared = await (await a.api.get(`/api/project-apis/${authored.id}`, { headers: a.auth })).json() as { declared: { contentHash: string } };
    await ok(await a.api.post(`/api/project-apis/${authored.id}/publish`, { headers: a.auth, data: { contentHash: declared.declared.contentHash } }), "publishing on A");
    expect((await (await a.api.get(`/api/project-apis/${authored.id}`, { headers: a.auth })).json() as { status: string }).status).toBe("serving");
    const exported = await ok(await a.api.get(`/api/automations/${authored.id}/package`, { headers: withIfMatch(a.auth, authored.revision + 2) }), "export on A");
    const packageText = await exported.text();
    // The package carries source and declarations, not A's binding, slug or publication.
    expect(packageText).toContain(PACKAGE_ID);
    expect(packageText).not.toContain(pumpOnA);
    expect(packageText).not.toContain(SLUG);
    const originalDigest = (JSON.parse(packageText) as { integrity: { document: string } }).integrity.document;
    const file = testInfo.outputPath("water.aeolus-project.json");
    writeFileSync(file, packageText);

    // B's own pumps, which A has never seen.
    const north = await pumpDevice(request, API_URL, b, NORTH);
    const south = await pumpDevice(request, API_URL, b, SOUTH);
    const clientsBefore = ((await (await request.get(`${API_URL}/api/project-apis/clients`, { headers: b })).json()) as { clients: unknown[] }).clients.length;

    // 2. B inspects the file, then adds it to the Library.
    await page.goto("/library");
    await expect(page.getByRole("heading", { name: "Library", exact: true })).toBeVisible({ timeout: 20_000 });
    await page.getByLabel("Package file").setInputFiles(file);
    await expect(page.getByText(/verified and compiled\. It has not been stored/)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/It stays unpublished here\./).first()).toBeVisible();
    expect((await (await request.get(`${API_URL}/api/project-packages/library`, { headers: b })).json() as Array<{ packageId: string }>).some((entry) => entry.packageId === PACKAGE_ID)).toBe(false);
    await page.getByRole("button", { name: "Add to Library" }).click();
    await expect(page.getByText(/was added to the Library\. Nothing has been installed/)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText("logic/index.ts").first()).toBeVisible();

    // 3. Install with B's trigger and the required role unbound.
    await expect(page.getByText(/Required role left unbound: pump/)).toBeVisible();
    await page.getByLabel("Name", { exact: true }).fill("Tank north");
    await expect(page.getByLabel("Trigger Topic")).toHaveValue("site-a/tank/tick");
    await page.getByLabel("Trigger Topic").fill("site-b/tank/tick");
    await page.getByRole("button", { name: "Install as disabled automation" }).click();
    await expect(page.getByText(/Installed “Tank north” as a disabled automation/)).toBeVisible({ timeout: 30_000 });
    await expect(page.getByText(/Not ready to enable yet: pump/)).toBeVisible();

    const listed = async () => (await (await request.get(`${API_URL}/api/automations`, { headers: b })).json()) as Array<Listed & { topic: string }>;
    const first = (await listed()).find((rule) => rule.name === "Tank north")!;
    expect(first).toMatchObject({ enabled: false, topic: "site-b/tank/tick", package: { installed: true } });
    // The server refuses to enable it: without the reviewed revision, and while unbound.
    expect((await request.patch(`${API_URL}/api/automations/${first.id}/toggle`, { headers: b, data: { enabled: true } })).status()).toBe(428);
    const unbound = await request.patch(`${API_URL}/api/automations/${first.id}/toggle`, { headers: withIfMatch(b, first.revision), data: { enabled: true } });
    expect(unbound.status()).toBe(409);
    expect((await unbound.json()).details.reason).toBe("bindings-incomplete");
    expect((await request.post(`${API_URL}/api/automations/${first.id}/fire`, { headers: b, data: {} })).status()).toBe(404);

    // 4. The activation screen.
    await page.getByRole("button", { name: "Review and enable…" }).click();
    const dialog = page.getByRole("dialog", { name: "Activate imported project" });
    await expect(dialog).toBeVisible();
    const review = await (await request.get(`${API_URL}/api/automations/${first.id}/activation`, { headers: b })).json() as { trustNotice: string; installedFrom: { digest: string } };
    expect(review.trustNotice).toMatch(/^Imported projects contain executable automation code\./);
    await expect(dialog.locator("[data-trust-notice]")).toHaveText(review.trustNotice);
    expect(review.installedFrom.digest).toBe(originalDigest);
    await expect(dialog.getByText(/does not show that the source is unchanged/)).toBeVisible();
    await expect(dialog.getByText(/It does not limit what the project can do/)).toBeVisible();
    await expect(dialog.getByText(/Not ready: the server will refuse/)).toBeVisible();
    const enable = dialog.getByRole("button", { name: "Enable project" });
    await expect(enable).toBeDisabled();

    await dialog.getByLabel("pump", { exact: true }).selectOption(north);
    await dialog.getByRole("button", { name: "Save bindings" }).click();
    await expect(dialog.getByText("Bindings saved. The project is now revision 2.")).toBeVisible();
    await expect(dialog.getByText(/Every required role is bound/)).toBeVisible();
    await expect(enable).toBeDisabled();
    const confirmation = dialog.getByRole("checkbox", { name: /I have reviewed this project and trust it/ });
    await confirmation.check();
    await expect(enable).toBeEnabled();

    // The source changes after this review: the enable is refused, nothing runs, and the
    // screen asks for the review again.
    const project = await (await request.get(`${API_URL}/api/automations/${first.id}/project`, { headers: b })).json() as typeof PROJECT & { revision: number };
    const edited = project.files.map((f) => (f.path === "logic/index.ts" ? { ...f, content: `${f.content}// edited on B after review\n` } : f));
    await ok(await request.put(`${API_URL}/api/automations/${first.id}/project`, { headers: withIfMatch(b, project.revision), data: { files: edited, logicEntry: project.logicEntry, uiEntry: project.uiEntry } }), "editing on B");
    await enable.click();
    await expect(dialog.getByText(/changed after you reviewed it \(it is now revision 3\), so it was not enabled/)).toBeVisible();
    await expect(confirmation).not.toBeChecked();
    await expect(enable).toBeDisabled();
    expect((await listed()).find((rule) => rule.id === first.id)!.enabled).toBe(false);

    await confirmation.check();
    await enable.click();
    await expect(dialog).toBeHidden();
    await expect(page.getByText("The installed project is enabled and running.")).toBeVisible();
    expect((await listed()).find((rule) => rule.id === first.id)!.enabled).toBe(true);
    await ok(await request.post(`${API_URL}/api/automations/${first.id}/fire`, { headers: b, data: {} }), "firing the first copy");
    const stateOf = async (id: string) => (await (await request.get(`${API_URL}/api/automations/${id}/state`, { headers: b })).json() as { boundPump?: string }).boundPump;
    await expect.poll(() => stateOf(first.id), { timeout: 20_000 }).toBe(north);

    // 5. A second copy, bound to the other pump, left disabled; then B restarts.
    const libraryId = (await (await request.get(`${API_URL}/api/project-packages/library`, { headers: b })).json() as Array<{ id: string; packageId: string }>).find((entry) => entry.packageId === PACKAGE_ID)!.id;
    const second = await (await ok(await request.post(`${API_URL}/api/project-packages/library/${libraryId}/install`, {
      headers: b, data: { name: "Tank south", trigger: { type: "mqtt", topic: "site-b/tank/south" }, bindings: { pump: south } },
    }), "installing the second copy")).json() as { automationId: string; enabled: boolean; activation: { ready: boolean } };
    expect(second).toMatchObject({ enabled: false, activation: { ready: true } });

    docker("restart", BACKEND_CONTAINER);
    await waitHealthy(API_URL);
    const afterRestart = await listed();
    expect(afterRestart.find((rule) => rule.id === first.id)!.enabled).toBe(true);
    expect(afterRestart.find((rule) => rule.id === second.automationId)!.enabled).toBe(false);
    expect((await request.post(`${API_URL}/api/automations/${second.automationId}/fire`, { headers: b, data: {} })).status()).toBe(404);
    const secondBindings = await (await request.get(`${API_URL}/api/automations/${second.automationId}/role-bindings`, { headers: b })).json() as { bindings: Array<{ role: string; deviceId: string }> };
    expect(secondBindings.bindings).toEqual([expect.objectContaining({ role: "pump", deviceId: south, status: "bound" })]);

    // Enabling it from the automation list goes through the activation screen.
    const now = new Date().toISOString();
    await ok(await request.put(`${API_URL}/api/layout`, {
      headers: withIfMatch(b, await layoutRevision(request, b)),
      data: {
        tabs: [{ id: TAB_ID, name: TAB_NAME, icon: "package", order: 0, pinned: false, createdAt: now }],
        panes: [{ id: `${TAB_ID}-pane-0`, tabId: TAB_ID, x: 0, y: 0, w: 12, h: 24, createdAt: now, paneType: "automation-rules", config: {} }],
      },
    }), "layout");
    await page.goto(`/tab/${TAB_SLUG}`);
    const southRow = page.locator("div.rounded-xl").filter({ hasText: "Tank south" }).last();
    await expect(southRow).toBeVisible({ timeout: 20_000 });
    await expect(southRow.getByText("imported")).toBeVisible();
    await southRow.getByTitle("Review and enable").click();
    const listDialog = page.getByRole("dialog", { name: "Activate imported project" });
    await expect(listDialog.getByText(/Every required role is bound/)).toBeVisible();
    await expect(listDialog.getByLabel("pump", { exact: true })).toHaveValue(south);
    await listDialog.getByRole("checkbox", { name: /I have reviewed this project and trust it/ }).check();
    await listDialog.getByRole("button", { name: "Enable project" }).click();
    await expect(listDialog).toBeHidden();
    await expect.poll(async () => (await listed()).find((rule) => rule.id === second.automationId)!.enabled).toBe(true);
    await ok(await request.post(`${API_URL}/api/automations/${second.automationId}/fire`, { headers: b, data: {} }), "firing the second copy");
    await expect.poll(() => stateOf(second.automationId), { timeout: 20_000 }).toBe(south);
    await ok(await request.post(`${API_URL}/api/automations/${first.id}/fire`, { headers: b, data: {} }), "firing the first copy again");
    expect(await stateOf(first.id)).toBe(north);

    // 6. Neither copy has a Project API on B, although A serves its own.
    for (const id of [first.id, second.automationId]) {
      const endpoint = await (await request.get(`${API_URL}/api/project-apis/${id}`, { headers: b })).json() as { status: string; api: unknown; published: unknown; declared: unknown };
      expect(endpoint).toMatchObject({ status: "no-api", api: null, published: null });
      expect(endpoint.declared).not.toBeNull();
      expect((await (await request.get(`${API_URL}/api/project-apis/${id}/grants`, { headers: b })).json()).grants).toEqual([]);
    }
    expect(((await (await request.get(`${API_URL}/api/project-apis/clients`, { headers: b })).json()) as { clients: unknown[] }).clients.length).toBe(clientsBefore);
    // A's slug means nothing on B.
    expect([401, 404]).toContain((await request.get(`${API_URL}/api/exposed/v1/${SLUG}/level`)).status());

    // 7. B exports the first copy from its dashboard: the edited source, no binding.
    const northRow = page.locator("div.rounded-xl").filter({ hasText: "Tank north" }).last();
    await northRow.getByRole("button", { name: "Export Tank north as a package" }).click();
    const exportDialog = page.getByRole("dialog", { name: "Export package" });
    await expect(exportDialog.getByText(PACKAGE_ID)).toBeVisible();
    const [download] = await Promise.all([page.waitForEvent("download"), exportDialog.getByRole("button", { name: "Download package" }).click()]);
    expect(download.suggestedFilename()).toBe(`${PACKAGE_ID}-1.0.0.aeolus-project.json`);
    const fromB = readFileSync(await download.path(), "utf8");
    expect(fromB).toContain("edited on B after review");
    expect(fromB).not.toContain(north);
    expect((JSON.parse(fromB) as { integrity: { document: string } }).integrity.document).not.toBe(originalDigest);
    await expect(exportDialog.getByText(/Exported .* from revision 3\./)).toBeVisible();
    await exportDialog.getByRole("button", { name: "Close" }).last().click();
  });
});
