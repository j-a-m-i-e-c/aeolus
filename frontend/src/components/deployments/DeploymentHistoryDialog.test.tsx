// frontend/src/components/deployments/DeploymentHistoryDialog.test.tsx — the Deployment
// History screen (F2-D3) against a mocked server: the version list, the preview and its
// warnings, the source diff, restoring with the previewed revision, and every refusal
// reported in plain words with what runs afterwards.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, within } from "@testing-library/react";
import { DeploymentHistoryDialog, RESTORE_KEEPS } from "./DeploymentHistoryDialog";

const { mockAuthFetch } = vi.hoisted(() => ({ mockAuthFetch: vi.fn() }));
vi.mock("../../lib/auth-fetch", () => ({ authFetch: mockAuthFetch }));
vi.mock("../../lib/env", () => ({ API_URL: "http://test.local", PUBLIC_DEMO: false }));

const json = (body: unknown, status = 200) => ({ ok: status < 400, status, json: async () => body }) as Response;
const deployment = (generation: number, extra: Record<string, unknown> = {}) => ({
  id: `d${generation}`, generation, origin: generation === 1 ? "created" : "source", authoringRevision: generation, fingerprint: "f", bytes: 10,
  pinned: false, current: false, restoredFromGeneration: null, note: null, provenanceDigest: null, createdBy: "u-admin", createdAt: 1_700_000_000_000, ...extra,
});
const HISTORY = {
  supported: true, revision: 4, activeGeneration: 2,
  runtime: { state: "running", generation: 2, since: 1 },
  deployments: [deployment(3, { origin: "restored", restoredFromGeneration: 1, note: "rolled back", pinned: true }), deployment(2, { current: true }), deployment(1)],
  usage: { count: 3, bytes: 30, pinnedCount: 1, limits: { perAutomationCount: 25, perAutomationBytes: 1 } },
};
const pair = (topic: string) => ({ trigger: { type: "mqtt", topic, cronExpression: null }, condition: null });
const PREVIEW = {
  basedOnRevision: 4, enabled: true, running: 1, restoring: false, runtime: HISTORY.runtime,
  fromGeneration: 1, currentGeneration: 2, candidateFingerprint: "c", identicalToCurrent: false,
  compile: { ok: true },
  files: [{ path: "logic/index.ts", change: "changed", currentBytes: 10, restoredBytes: 10 }, { path: "lib/same.ts", change: "unchanged", currentBytes: 1, restoredBytes: 1 }],
  trigger: { selected: "current", current: pair("sensor/now"), historical: pair("sensor/then"), differs: true },
  declarations: { current: null, restored: null, rolesAdded: [], rolesRemoved: [] },
  bindings: [], activation: { ready: true, problems: [] },
  api: { declares: true, published: true, matchesPublished: false, republishRequired: true, routes: ["level"] },
};

/** Route the mocked server by URL; `overrides` replace single responses. */
function serve(overrides: { preview?: () => Response; restore?: () => Response; pin?: () => Response } = {}) {
  mockAuthFetch.mockImplementation(async (url: string, init?: RequestInit) => {
    if (url.endsWith("/deployments?limit=100")) return json(HISTORY);
    if (url.endsWith("/deployments/preview")) return overrides.preview?.() ?? json({ ...PREVIEW, trigger: { ...PREVIEW.trigger, selected: JSON.parse(String(init?.body)).trigger } });
    if (url.endsWith("/deployments/1/restore")) return overrides.restore?.() ?? json({ revision: 5, deployment: deployment(4, { origin: "restored", current: true }), runtime: { state: "running", generation: 4, since: 2 } });
    if (url.endsWith("/pin")) return overrides.pin?.() ?? json({ deployment: deployment(1, { pinned: true }) });
    if (url.endsWith("/deployments/1")) return json({ ...deployment(1), content: { project: { files: [{ path: "logic/index.ts", content: "const a = 1;\nexport default a;\n" }] } } });
    if (url.endsWith("/project")) return json({ files: [{ path: "logic/index.ts", content: "const a = 2;\nexport default a;\n" }] });
    return json({}, 404);
  });
}
const calls = (suffix: string) => mockAuthFetch.mock.calls.filter(([url]) => String(url).endsWith(suffix));

function open() {
  const onRestored = vi.fn();
  const onClose = vi.fn();
  render(<DeploymentHistoryDialog automationId="a1" automationName="Water" onClose={onClose} onRestored={onRestored} />);
  return { onRestored, onClose };
}
async function review(generation: number) {
  fireEvent.click(await screen.findByRole("button", { name: `Review version ${generation}` }));
  return screen.findByRole("region", { name: `Restore version ${generation}` });
}

describe("DeploymentHistoryDialog", () => {
  beforeEach(() => { mockAuthFetch.mockReset(); });

  it("lists every version with what runs now, lineage, notes and pins", async () => {
    serve();
    open();
    const list = await screen.findByRole("list", { name: "Versions" });
    const items = within(list).getAllByRole("listitem");
    expect(items.map((item) => item.getAttribute("data-generation"))).toEqual(["3", "2", "1"]);
    expect(within(items[0]!).getByText("Restored from version 1")).toBeInTheDocument();
    expect(within(items[0]!).getByText("“rolled back”")).toBeInTheDocument();
    expect(within(items[0]!).getByText("Pinned")).toBeInTheDocument();
    expect(within(items[1]!).getByText("Active")).toBeInTheDocument();
    // The active version cannot be reviewed for restore; the others can.
    expect(screen.queryByRole("button", { name: "Review version 2" })).toBeNull();
    expect(screen.getByText("Running version 2")).toBeInTheDocument();
    expect(screen.getByText(/3 of 25 versions, 1 pinned/)).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Pin version 1" }));
    await waitFor(() => expect(calls("/deployments/1/pin")).toHaveLength(1));
    expect(JSON.parse(String(calls("/deployments/1/pin")[0]![1].body))).toEqual({ pinned: true });
  });

  it("previews a restore with its warnings and the source diff, and restores with the previewed revision", async () => {
    serve();
    const { onRestored } = open();
    const section = await review(1);
    expect(await within(section).findByText(RESTORE_KEEPS)).toBeInTheDocument();
    // Bindings: kept for still-declared roles, removed for dropped ones, never reassigned.
    expect(RESTORE_KEEPS).toContain("Device bindings are kept for every role this version still declares");
    expect(RESTORE_KEEPS).toContain("bindings for roles it no longer declares are removed");
    expect(RESTORE_KEEPS).toContain("no device is assigned automatically");
    expect(RESTORE_KEEPS).not.toMatch(/device bindings, and the published API and its access stay exactly as they are/);
    expect(within(section).getByText(/1 execution is running/)).toBeInTheDocument();
    expect(within(section).getByText(/Callers keep getting the published API snapshot/)).toBeInTheDocument();
    expect(within(section).getByText("Keep the current trigger: MQTT sensor/now")).toBeInTheDocument();
    // Only changed files are listed; opening one shows the line diff.
    expect(within(section).queryByText("lib/same.ts")).toBeNull();
    fireEvent.click(within(section).getByRole("button", { name: /logic\/index\.ts/ }));
    const diff = await within(section).findByLabelText("Changes to logic/index.ts");
    await waitFor(() => expect(diff.querySelector('[data-diff="removed"]')?.textContent).toContain("const a = 2;"));
    expect(diff.querySelector('[data-diff="added"]')?.textContent).toContain("const a = 1;");

    // Taking the historical trigger previews again with it.
    fireEvent.click(within(section).getByLabelText(/Use this version's trigger: MQTT sensor\/then/));
    await waitFor(() => expect(calls("/deployments/preview").length).toBe(2));
    expect(JSON.parse(String(calls("/deployments/preview")[1]![1].body))).toEqual({ fromGeneration: 1, trigger: "historical" });

    fireEvent.change(within(await screen.findByRole("region", { name: "Restore version 1" })).getByPlaceholderText(/Why this version/), { target: { value: "  v2 overfills  " } });
    fireEvent.click(screen.getByRole("button", { name: "Restore version 1" }));
    await waitFor(() => expect(onRestored).toHaveBeenCalledOnce());
    const [, init] = calls("/deployments/1/restore")[0]!;
    expect((init.headers as Record<string, string>)["If-Match"]).toBe('"4"');
    expect(JSON.parse(String(init.body))).toEqual({ trigger: "historical", note: "v2 overfills" });
    expect(await screen.findByText("Version 1 was restored as version 4. Running version 4.")).toBeInTheDocument();
  });

  it("reports a drain timeout and a stale preview in plain words, with what runs afterwards", async () => {
    let refusal = { reason: "drain-timeout", running: 1, timeoutMs: 40000, runtime: { state: "running", generation: 2, since: 3 } } as Record<string, unknown>;
    serve({ restore: () => json({ error: "x", details: refusal }, 409) });
    const { onRestored } = open();
    await review(1);
    fireEvent.click(await screen.findByRole("button", { name: "Restore version 1" }));
    expect(await screen.findByText(/Executions were still running when the wait ran out/)).toBeInTheDocument();
    expect(screen.getByText("Now: Running version 2.")).toBeInTheDocument();
    expect(onRestored).not.toHaveBeenCalled();

    refusal = { reason: "revision-changed", revision: 6, runtime: { state: "running", generation: 2, since: 3 } };
    const previews = calls("/deployments/preview").length;
    fireEvent.click(await screen.findByRole("button", { name: "Restore version 1" }));
    expect(await screen.findByText(/changed after the preview, so nothing was restored/)).toBeInTheDocument();
    // The preview is loaded again rather than retried.
    await waitFor(() => expect(calls("/deployments/preview").length).toBe(previews + 1));
    expect(calls("/deployments/1/restore")).toHaveLength(2);
  });

  it("asks to restore disabled when current bindings cannot fill a required role, and blocks what cannot be restored", async () => {
    let preview: Record<string, unknown> = { ...PREVIEW, activation: { ready: false, problems: [{ role: "pump", message: "The bound device no longer exists" }] } };
    serve({ preview: () => json(preview) });
    open();
    let section = await review(1);
    const button = await within(section).findByRole("button", { name: "Restore version 1" });
    expect(within(section).getByText(/pump/)).toBeInTheDocument();
    expect(button).toBeDisabled();
    fireEvent.click(within(section).getByLabelText(/Restore it disabled/));
    expect(button).toBeEnabled();
    fireEvent.click(button);
    await waitFor(() => expect(calls("/deployments/1/restore")).toHaveLength(1));
    expect(JSON.parse(String(calls("/deployments/1/restore")[0]![1].body))).toEqual({ trigger: "current", disable: true });

    preview = { ...PREVIEW, compile: { ok: false, problems: [{ path: "logic/index.ts", line: 1, column: 1, message: "Unexpected token" }] } };
    section = await review(3);
    expect(await within(section).findByText(/does not compile with today's compiler/)).toBeInTheDocument();
    expect(within(section).getByRole("button", { name: "Restore version 3" })).toBeDisabled();
  });

  it("shows role changes, an API that matches its snapshot, an identical version, and a restore already in progress", async () => {
    let preview: Record<string, unknown> = {
      ...PREVIEW, running: 0, trigger: { ...PREVIEW.trigger, differs: false },
      declarations: { current: null, restored: null, rolesAdded: ["valve"], rolesRemoved: ["heater"] },
      api: { ...PREVIEW.api, matchesPublished: true, republishRequired: false },
    };
    serve({ preview: () => json(preview) });
    open();
    let section = await review(1);
    expect(await within(section).findByText(/declares roles the current one does not: valve/)).toBeInTheDocument();
    expect(within(section).getByText(/no longer declares heater/)).toBeInTheDocument();
    expect(within(section).getByText(/which matches this version's endpoints/)).toBeInTheDocument();
    expect(within(section).queryByText(/Use this version's trigger/)).toBeNull();
    expect(within(section).queryByText(/running\. The restore waits/)).toBeNull();

    preview = { ...PREVIEW, identicalToCurrent: true, restoring: true, files: [] };
    section = await review(3);
    expect(await within(section).findByText("The automation already runs exactly this version.")).toBeInTheDocument();
    expect(within(section).getByText("Another restore of this automation is in progress.")).toBeInTheDocument();
    expect(within(section).getByText("No file changes.")).toBeInTheDocument();
    expect(within(section).getByRole("button", { name: "Restore version 3" })).toBeDisabled();
  });

  it("reports a failed pin and an unexpected restore failure", async () => {
    serve({
      pin: () => json({ error: "At most 24 versions can be pinned" }, 409),
      restore: () => { throw new TypeError("network down"); },
    });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Pin version 1" }));
    expect(await screen.findByText("At most 24 versions can be pinned")).toBeInTheDocument();
    await review(1);
    fireEvent.click(await screen.findByRole("button", { name: "Restore version 1" }));
    expect(await screen.findByText("network down")).toBeInTheDocument();
  });

  it("says when the history cannot be loaded, or the automation keeps none", async () => {
    mockAuthFetch.mockResolvedValueOnce(json({ error: "Automation not found" }, 404));
    const first = render(<DeploymentHistoryDialog automationId="gone" automationName="Gone" onClose={vi.fn()} onRestored={vi.fn()} />);
    expect(await screen.findByText("Automation not found")).toBeInTheDocument();
    first.unmount();
    mockAuthFetch.mockResolvedValueOnce(json({ ...HISTORY, supported: false, deployments: [] }));
    render(<DeploymentHistoryDialog automationId="form" automationName="Lamp" onClose={vi.fn()} onRestored={vi.fn()} />);
    expect(await screen.findByText("Only Automation Projects keep a deployment history.")).toBeInTheDocument();
  });

  it("explains a preview refused for lack of permission", async () => {
    serve({ preview: () => json({ error: "Forbidden" }, 403) });
    open();
    fireEvent.click(await screen.findByRole("button", { name: "Review version 1" }));
    expect(await screen.findByText(/restoring needs write permission/)).toBeInTheDocument();
  });
});
