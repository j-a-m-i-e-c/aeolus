// frontend/src/components/AutomationsPage.test.tsx — Automation authoring and rule list
//
// Authoring is code-only, so these cover the single authoring panel (create + edit)
// and the list actions (toggle/delete/edit). Legacy form rules still appear in the
// list and are asserted as read-only there. Use the real motion lifecycle. The project editor is
// stubbed so the tests can invoke its save shortcut without Monaco.

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render as mount, screen, fireEvent, waitFor, waitForElementToBeRemoved, act } from "@testing-library/react";
import { LazyMotion, domAnimation } from "framer-motion";
import { IDBFactory } from "fake-indexeddb";

const { mockAuthFetch } = vi.hoisted(() => ({ mockAuthFetch: vi.fn() }));
vi.mock("../lib/auth-fetch", () => ({ authFetch: mockAuthFetch }));
const env = vi.hoisted(() => ({ API_URL: "http://test.local:3001", PUBLIC_DEMO: false }));
vi.mock("../lib/env", () => env);

// New and existing script automations author through the multi-file Project editor.
// Stub it so this test focuses on page behaviour rather than Monaco.
vi.mock("./AutomationProjectEditor", () => ({
  AutomationProjectEditor: ({ bindings, onSave }: { bindings?: { automationId: string }; onSave: () => void }) => (
    <div data-testid="project-editor" data-bindings={bindings?.automationId}>
      <button onClick={() => onSave()}>project-editor-save</button>
    </div>
  ),
}));

// The package dialogs have their own tests; here only that the list opens them.
vi.mock("./packages/ActivationDialog", () => ({
  ActivationDialog: ({ automationId, onClose, onEnabled }: { automationId: string; onClose: () => void; onEnabled: () => void }) => (
    <div role="dialog" aria-label="activation">activation {automationId}<button onClick={onEnabled}>stub-enabled</button><button onClick={onClose}>stub-close</button></div>
  ),
}));
vi.mock("./packages/ExportPackageDialog", () => ({
  ExportPackageDialog: ({ automationId, revision, onClose }: { automationId: string; revision: number; onClose: () => void }) => (
    <div role="dialog" aria-label="export">export {automationId} at {revision}<button onClick={onClose}>stub-close-export</button></div>
  ),
}));

import * as draftStorage from "../lib/automation-drafts";
import { AutomationsPage } from "./AutomationsPage";
import { AutomationRulesPane } from "./panes/AutomationRulesPane";
import { TabViewContext } from "./tabs/tab-view";
import { useAuthStore } from "../store/auth-store";
import { usePermissionsStore } from "../store/permissions-store";
import { useDashboardStore } from "../store/dashboard-store";
import { useConfigurationInvalidationStore } from "../store/configuration-invalidation-store";

// Match the production provider so the panel animates from its initial opacity.
function render(page: React.ReactElement) {
  return mount(<LazyMotion features={domAnimation} strict>{page}</LazyMotion>);
}

// Framer Motion measures layout with scrollTo, which jsdom does not implement.
beforeEach(() => { vi.stubGlobal("scrollTo", vi.fn()); });
afterEach(() => { vi.unstubAllGlobals(); });

const RULES = [
  // Legacy form rule with a non-device action: no acknowledgement level applies.
  { id: "r1", revision: 1, name: "Form Rule", topic: "a/b", hasCondition: false, authoredUnrestricted: false, source: "ui", ruleType: "form", enabled: true, actionType: "log" },
  { id: "r2", revision: 1, name: "Script Rule", topic: "c/d", hasCondition: true, authoredUnrestricted: false, source: "ui", ruleType: "script", enabled: false },
  // Legacy device-directed form rule: runtime-only, no authoring surface any more.
  { id: "r3", revision: 1, name: "Toggle Rule", topic: "e/f", hasCondition: false, authoredUnrestricted: false, source: "ui", ruleType: "form", enabled: false, actionType: "toggle", actionTarget: "light/x" },
];

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}

/** Most recent authFetch call issued with the given HTTP method. */
function lastCallWithMethod(method: string) {
  return [...mockAuthFetch.mock.calls].reverse().find(([, init]) => (init?.method ?? "GET") === method);
}

/** Open the authoring panel. Waits on the heading by role — the submit button
 *  legitimately carries the same words, so a text-only query is ambiguous. */
async function openPanel() {
  fireEvent.click(screen.getByRole("button", { name: "New Automation" }));
  await screen.findByRole("heading", { name: "Create Automation" });
}

function rulesPane(projectIds?: string[]) {
  const resources = projectIds && { projectIds, deviceIds: [], homeProjectIds: [], warnings: [], collections: [] };
  return (
    <TabViewContext.Provider value={{ tabId: "water", name: "Water", resources }}>
      <AutomationRulesPane config={{}} />
    </TabViewContext.Provider>
  );
}

describe("AutomationsPage", () => {
  beforeEach(() => {
    mockAuthFetch.mockReset();
    mockAuthFetch.mockImplementation((url: string) => {
      if (url.endsWith("/api/automations/r2/project")) {
        return Promise.resolve(jsonResponse({
          automationId: "r2",
          revision: 1,
          files: [{ path: "logic/index.ts", content: "when(x)" }],
          logicEntry: "logic/index.ts",
          uiEntry: null,
          legacyProjection: true,
        }));
      }
      return Promise.resolve(jsonResponse(RULES));
    });
    // Author as an admin by default so authoring controls are available (admins
    // create unrestricted automations and need no owning-tab selection). Scoped
    // non-admin authoring is covered by its own test below.
    useAuthStore.setState({
      isAuthenticated: true, session: Symbol(),
      user: { id: "admin", username: "admin", role: "admin", groupId: null },
    });
    usePermissionsStore.setState({ accessibleTabs: [], loaded: true });
    useDashboardStore.setState({ tabs: [] });
    useConfigurationInvalidationStore.setState({
      automationById: {}, automationSequence: 0, reconcileSequence: 0,
    });
  });

  it("labels an unconfigured pane and follows explicit selections, including no projects", async () => {
    const page = render(rulesPane());
    expect(await screen.findByText("Form Rule")).toBeInTheDocument();
    expect(screen.getByText("All projects you can access")).toBeInTheDocument();
    page.rerender(<LazyMotion features={domAnimation} strict>{rulesPane(["r2"])}</LazyMotion>);
    expect(screen.getByText("Script Rule")).toBeInTheDocument();
    expect(screen.queryByText("Form Rule")).toBeNull();
    expect(screen.queryByText("All projects you can access")).toBeNull();
    page.rerender(<LazyMotion features={domAnimation} strict>{rulesPane([])}</LazyMotion>);
    expect(screen.queryByText("Script Rule")).toBeNull();
    expect(screen.getByText("No projects to show in this tab")).toBeInTheDocument();
  });

  it.each(["admin", "user"] as const)("keeps a new %s project manageable until linked, without making a second write", async role => {
    useAuthStore.setState({ user: { id: "author", username: "alice", role, groupId: "g1" } });
    usePermissionsStore.setState({ accessibleTabs: [{ tabId: "other", permission: "write" }, { tabId: "water", permission: "write" }] });
    useDashboardStore.setState({ tabs: ["other", "water"].map((id, order) => ({ id, name: id, order, pinned: false, createdAt: 1, icon: "layout" })) });
    const created = { ...RULES[1], id: "new-project", name: "Low water", enabled: true };
    let saved = false;
    mockAuthFetch.mockImplementation(async (_url: string, init?: RequestInit) => {
      if (init?.method === "POST") {
        saved = true;
        return jsonResponse({ success: true, id: created.id, revision: 1 });
      }
      return jsonResponse(saved ? [...RULES, created] : RULES);
    });
    const page = render(rulesPane([]));
    await screen.findByText("No projects to show in this tab");
    await openPanel();
    expect(screen.queryByLabelText("Owning tab")).toBeNull();
    expect(screen.getByText(role === "admin" ? /across the site/ : /exposed by Water/)).toHaveTextContent("enabled immediately");
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: created.name } });
    fireEvent.change(screen.getByLabelText("Trigger Topic"), { target: { value: "sensor/level" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Automation" }));
    expect(await screen.findByText("Just created")).toBeInTheDocument();
    const body = JSON.parse(lastCallWithMethod("POST")![1].body);
    if (role === "admin") expect(body).not.toHaveProperty("tabId");
    else expect(body.tabId).toBe("water");
    expect(screen.getByText(/Tab resources/)).toBeInTheDocument();
    expect(screen.getByTitle("Disable")).toBeEnabled();
    expect(screen.getByTitle("Edit automation")).toBeEnabled();
    expect(screen.queryByText("Script Rule")).toBeNull();
    page.rerender(<LazyMotion features={domAnimation} strict>{rulesPane([created.id])}</LazyMotion>);
    expect(screen.queryByText("Just created")).toBeNull();
    expect(screen.getAllByText(created.name)).toHaveLength(1);
    page.rerender(<LazyMotion features={domAnimation} strict>{rulesPane([])}</LazyMotion>);
    expect(screen.queryByText(created.name)).toBeNull();
    expect(mockAuthFetch.mock.calls.filter(([, init]) => init?.method && init.method !== "GET")).toHaveLength(1);
  });

  it.each([
    ["read", false, false], ["write", true, false], ["write", false, true],
  ] as const)("keeps project controls passive for %s, demo %s, unrestricted %s", async (permission, demo, unrestricted) => {
    env.PUBLIC_DEMO = demo;
    try {
      useAuthStore.setState({ user: { id: "member", username: "alice", role: "user", groupId: "g1" } });
      usePermissionsStore.setState({ accessibleTabs: [{ tabId: "water", permission }] });
      mockAuthFetch.mockResolvedValueOnce(jsonResponse([{ ...RULES[1], authoredUnrestricted: unrestricted }]));
      render(rulesPane(["r2"]));
      fireEvent.click(await screen.findByText("Script Rule"));
      expect(screen.queryByTitle("Edit automation")).toBeNull();
      expect(screen.queryByTitle("Enable")).toBeNull();
      expect(screen.queryByTitle("Delete")).toBeNull();
      if (!unrestricted) expect(screen.queryByText("New Automation")).toBeNull();
      expect(mockAuthFetch).toHaveBeenCalledTimes(1);
    } finally {
      env.PUBLIC_DEMO = false;
    }
  });

  it("retires an unfinished open immediately when its project leaves the selection", async () => {
    const page = render(rulesPane(["r2"]));
    await screen.findByText("Script Rule");
    let finish!: (reply: Response) => void;
    mockAuthFetch.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    fireEvent.click(screen.getByText("Script Rule"));
    page.rerender(<LazyMotion features={domAnimation} strict>{rulesPane([])}</LazyMotion>);
    expect(screen.queryByText("Loading automation…")).toBeNull();
    page.rerender(<LazyMotion features={domAnimation} strict>{rulesPane(["r2"])}</LazyMotion>);
    await act(async () => finish(jsonResponse({
      automationId: "r2", revision: 1, logicEntry: "logic/index.ts", uiEntry: null,
      files: [{ path: "logic/index.ts", content: "// old" }],
    })));
    expect(screen.queryByLabelText("Name")).toBeNull();
    expect(screen.getByText(/no longer available/)).toBeInTheDocument();
  });

  it("pauses an unlinked editor without losing a pending local draft or writing to the server", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    const page = render(rulesPane(["r2"]));
    fireEvent.click(await screen.findByText("Script Rule"));
    const shortcut = await screen.findByText("project-editor-save");
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Local changes" } });
    page.rerender(<LazyMotion features={domAnimation} strict>{rulesPane([])}</LazyMotion>);
    expect(screen.getByText(/Editing is paused/)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Update Automation" })).toBeNull();
    expect(screen.queryByTestId("project-editor")).toBeNull();
    fireEvent.click(shortcut);
    await waitFor(async () => {
      const stored = await draftStorage.readAutomationDraft<{ name: string }>("admin:page:r2");
      expect(stored?.payload.name).toBe("Local changes");
    });
    page.rerender(<LazyMotion features={domAnimation} strict>{rulesPane(["r2"])}</LazyMotion>);
    expect(await screen.findByLabelText("Name")).toHaveValue("Local changes");
    expect(lastCallWithMethod("PUT")).toBeUndefined();
  });

  it("keeps the create receipt visible when refreshing the scoped list fails", async () => {
    render(rulesPane([]));
    await screen.findByText("No projects to show in this tab");
    await openPanel();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Low water" } });
    fireEvent.change(screen.getByLabelText("Trigger Topic"), { target: { value: "sensor/level" } });
    mockAuthFetch.mockResolvedValueOnce(jsonResponse({ success: true, id: "new-project", revision: 1 }))
      .mockResolvedValueOnce(jsonResponse({}, 503));
    fireEvent.click(screen.getByRole("button", { name: "Create Automation" }));
    await screen.findByText(/Could not refresh/);
    expect(screen.getByText(/Saved Low water/)).toHaveTextContent("Tab resources");
    mockAuthFetch.mockResolvedValueOnce(jsonResponse([{ ...RULES[1], name: "Low water", id: "new-project" }]));
    fireEvent.click(screen.getByRole("button", { name: "Refresh list" }));
    expect(await screen.findByText("Low water")).toBeInTheDocument();
    expect(screen.queryByText(/Saved Low water/)).toBeNull();
    expect(mockAuthFetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  });

  it("never falls back to another writable tab, while keeping shared project edits on the existing project", async () => {
    useAuthStore.setState({ user: { id: "u1", username: "alice", role: "user", groupId: "g1" } });
    usePermissionsStore.setState({ accessibleTabs: [{ tabId: "other", permission: "write" }, { tabId: "water", permission: "interact" }] });
    useDashboardStore.setState({ tabs: [{ id: "other", name: "Other", order: 0, pinned: false, createdAt: 1, icon: "layout" }] });
    mockAuthFetch.mockResolvedValueOnce(jsonResponse([{ ...RULES[1], ownerTabId: "other" }]));
    render(rulesPane(["r2"]));
    fireEvent.click(await screen.findByText("Script Rule"));
    expect(screen.queryByRole("button", { name: "New Automation" })).toBeNull();
    expect(screen.getByText(/requires write access to Water/)).toBeInTheDocument();
    fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "Updated" } });
    mockAuthFetch.mockResolvedValueOnce(jsonResponse({ success: true, id: "r2", revision: 2 }));
    fireEvent.click(screen.getByRole("button", { name: "Update Automation" }));
    await waitFor(() => expect(screen.queryByLabelText("Name")).toBeNull());
    const [url, init] = lastCallWithMethod("PUT")!;
    expect(url).toMatch(/automations\/r2$/);
    expect(JSON.parse(init.body)).not.toHaveProperty("tabId");
    expect(lastCallWithMethod("POST")).toBeUndefined();
  });

  it.each([
    ["admin", false, true],
    ["user", false, false],
    ["admin", true, false],
  ] as const)("gates saved bindings for %s with public demo %s", async (role, demo, allowed) => {
    const previous = useAuthStore.getState().user;
    env.PUBLIC_DEMO = demo;
    useAuthStore.setState({ user: { id: "u1", username: "alice", role, groupId: null } });
    usePermissionsStore.setState({ accessibleTabs: [{ tabId: "tab-x", permission: "write" }] });
    const page = render(<AutomationsPage />);
    try {
      fireEvent.click(await screen.findByText("Script Rule"));
      const editor = await screen.findByTestId("project-editor");
      if (allowed) expect(editor).toHaveAttribute("data-bindings", "r2");
      else expect(editor).not.toHaveAttribute("data-bindings");
    } finally {
      // Restoring another user with the editor open starts a new draft read.
      page.unmount();
      env.PUBLIC_DEMO = false;
      useAuthStore.setState({ user: previous });
    }
  });

  it("fetches and renders existing rules on mount", async () => {
    render(<AutomationsPage />);
    expect(await screen.findByText("Form Rule")).toBeInTheDocument();
    expect(screen.getByText("Script Rule")).toBeInTheDocument();
    expect(mockAuthFetch).toHaveBeenCalledWith("http://test.local:3001/api/automations");
  });

  it.each([RULES[0], RULES[1]])("shows the runtime warning for an enabled $ruleType rule until a healthy refresh", async rule => {
    const generation = rule.ruleType === "script" ? 1 : null;
    const enabled = { ...rule, enabled: true, hasCondition: true };
    const message = "Active source not running: it could not be registered. The saved condition is unavailable.";
    mockAuthFetch.mockResolvedValueOnce(jsonResponse([{
      ...enabled, runtime: { state: "not-running", generation, reason: "registration-failed", since: 1, message },
    }])).mockResolvedValueOnce(jsonResponse([{
      ...enabled, runtime: { state: "running", generation, since: 2 },
    }]));
    render(<AutomationsPage />);
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(screen.getByTitle("Disable")).toBeEnabled();
    act(() => useConfigurationInvalidationStore.getState().noteReconcile());
    await waitFor(() => expect(screen.queryByRole("alert")).not.toBeInTheDocument());
    expect(screen.getByTitle("Disable")).toBeEnabled();
  });

  it("refetches the passive automation list at a reconnect reconciliation boundary", async () => {
    let currentRules = RULES;
    mockAuthFetch.mockImplementation((url: string) => {
      if (url.endsWith("/api/automations/r2/project")) {
        return Promise.resolve(jsonResponse({ automationId: "r2", revision: 1, files: [], logicEntry: "logic/index.ts", uiEntry: null }));
      }
      return Promise.resolve(jsonResponse(currentRules));
    });

    render(<AutomationsPage />);
    await screen.findByText("Script Rule");
    currentRules = RULES.map((rule) => rule.id === "r2" ? { ...rule, name: "Script Rule Renamed" } : rule);

    act(() => useConfigurationInvalidationStore.getState().noteReconcile());
    expect(await screen.findByText("Script Rule Renamed")).toBeInTheDocument();
  });

  it("surfaces an automation that disappeared while an editor was disconnected", async () => {
    render(<AutomationsPage />);
    await screen.findByText("Script Rule");
    fireEvent.click(screen.getByText("Script Rule"));
    await screen.findByRole("heading", { name: "Edit Automation" });

    const normalReads = mockAuthFetch.getMockImplementation()!;
    mockAuthFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (!init?.method && url.endsWith("/api/automations/r2/project")) {
        return Promise.resolve(jsonResponse({ error: "not found" }, 404));
      }
      return normalReads(url, init);
    });

    act(() => useConfigurationInvalidationStore.getState().noteReconcile());
    expect(await screen.findByText(/deleted or is no longer available/i)).toBeInTheDocument();
  });


  it.each([
    [200, 1, false],
    [200, 2, true],
    [200, "2", false],
    [200, 2.5, false],
    [200, null, false],
    [503, 2, false],
  ] as const)("reconciles an open draft on reconnect (HTTP %i, revision %j)", async (status, revision, changed) => {
    render(<AutomationsPage />);
    fireEvent.click(await screen.findByTitle("Edit automation"));
    const name = await screen.findByLabelText("Name");
    fireEvent.change(name, { target: { value: "Local changes" } });

    const reads = mockAuthFetch.getMockImplementation()!;
    mockAuthFetch.mockImplementation((url: string, init?: RequestInit) =>
      url.endsWith("/r2/project") ? Promise.resolve(jsonResponse({ revision }, status)) : reads(url, init),
    );
    await act(async () => useConfigurationInvalidationStore.getState().noteReconcile());

    expect(mockAuthFetch.mock.calls.filter(([url]) => url.endsWith("/r2/project"))).toHaveLength(2);
    expect(Boolean(screen.queryByText(/changed while this browser was disconnected/i))).toBe(changed);
    expect(name).toHaveValue("Local changes");
    expect(lastCallWithMethod("PUT")).toBeUndefined();
  });

  it("compares a delayed reconnect body against the revision acknowledged during the read", async () => {
    render(<AutomationsPage />);
    fireEvent.click(await screen.findByText("Script Rule"));
    const name = await screen.findByLabelText("Name");
    fireEvent.change(name, { target: { value: "Submitted" } });

    let finishRead!: (body: { revision: number }) => void;
    const delayed = jsonResponse({});
    const readBody = vi.spyOn(delayed, "json").mockReturnValue(new Promise(resolve => { finishRead = resolve; }));
    mockAuthFetch.mockResolvedValueOnce(jsonResponse(RULES)).mockResolvedValueOnce(delayed);
    await act(async () => useConfigurationInvalidationStore.getState().noteReconcile());
    expect(readBody).toHaveBeenCalledOnce();

    let finishSave!: (response: Response) => void;
    mockAuthFetch.mockReturnValueOnce(new Promise<Response>(resolve => { finishSave = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "Update Automation" }));
    fireEvent.change(name, { target: { value: "Still editing" } });
    await act(async () => finishSave(jsonResponse({ success: true, id: "r2", revision: 2 })));
    await act(async () => finishRead({ revision: 2 }));

    expect(screen.queryByText(/changed while this browser was disconnected/i)).not.toBeInTheDocument();
    expect(screen.getByText(/newer edits are still open/i)).toBeInTheDocument();
    expect(name).toHaveValue("Still editing");
    expect(mockAuthFetch.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
  });

  it("preserves unsaved work through a same-revision refresh and a remote deletion", async () => {
    render(<AutomationsPage />);
    fireEvent.click(await screen.findByText("Script Rule"));
    const name = await screen.findByLabelText("Name");
    fireEvent.change(name, { target: { value: "Local changes" } });
    const store = useConfigurationInvalidationStore.getState();
    mockAuthFetch.mockResolvedValueOnce(jsonResponse([{ ...RULES[1], name: "Refreshed" }]));
    act(() => store.noteAutomation({ id: "r2", deleted: false, revision: 1 }));
    await screen.findByText("Refreshed");
    expect(screen.queryByText(/changed in another browser/i)).not.toBeInTheDocument();

    act(() => store.noteAutomation({ id: "r2", deleted: true, revision: null }));
    expect(screen.getByText(/deleted in another browser/i)).toBeInTheDocument();
    expect(name).toHaveValue("Local changes");
    expect(lastCallWithMethod("PUT")).toBeUndefined();
  });

  it("does not replay an older invalidation for the open editor when another automation changes", async () => {
    render(<AutomationsPage />);
    await screen.findByText("Script Rule");

    act(() => useConfigurationInvalidationStore.getState().noteAutomation({
      id: "r2", revision: 9, deleted: false, mutationId: "older-r2",
    }));

    fireEvent.click(screen.getByText("Script Rule"));
    await screen.findByRole("heading", { name: "Edit Automation" });

    act(() => useConfigurationInvalidationStore.getState().noteAutomation({
      id: "r1", revision: 2, deleted: false, mutationId: "newer-r1",
    }));

    await waitFor(() => {
      expect(screen.queryByText(/changed in another browser/i)).not.toBeInTheDocument();
    });
  });

  it("notices a change to the open editor even when a later invalidation batches with it", async () => {
    // Two invalidations can land in one React batch: the edited automation at
    // sequence N and an unrelated one at N+1. Reading only the latest sequence
    // would leave the editor unaware until its save was refused.
    mockAuthFetch.mockImplementation((url: string) => {
      if (url.endsWith("/api/automations/r2/project")) {
        return Promise.resolve(jsonResponse({
          automationId: "r2", revision: 1, files: [], logicEntry: "logic/index.ts", uiEntry: null,
        }));
      }
      return Promise.resolve(jsonResponse(RULES));
    });

    render(<AutomationsPage />);
    await screen.findByText("Script Rule");
    fireEvent.click(screen.getByText("Script Rule"));
    await screen.findByRole("heading", { name: "Edit Automation" });

    act(() => {
      const store = useConfigurationInvalidationStore.getState();
      store.noteAutomation({ id: "r2", revision: 5, deleted: false, mutationId: "bob-edits-r2" });
      store.noteAutomation({ id: "r1", revision: 2, deleted: false, mutationId: "bob-edits-r1" });
    });

    expect(await screen.findByText(/changed in another browser/i)).toBeInTheDocument();
  });

  it("shows the empty state when there are no rules", async () => {
    mockAuthFetch.mockResolvedValue(jsonResponse([]));
    render(<AutomationsPage />);
    expect(await screen.findByText("No automation rules")).toBeInTheDocument();
  });

  it("opens a single code-only authoring panel with no mode toggle", async () => {
    mockAuthFetch.mockResolvedValue(jsonResponse([]));
    render(<AutomationsPage />);
    await screen.findByText("No automation rules");
    await openPanel();

    // Lazy-loaded behind Suspense, so this resolves rather than being immediate.
    // All script automations use the Automation Project editor. Existing
    // single-file rows are transparently projected into this same surface.
    expect(await screen.findByTestId("project-editor")).toBeInTheDocument();
    // The retired form-based "Quick Rule" mode must not come back.
    expect(screen.queryByRole("button", { name: /Quick Rule/ })).not.toBeInTheDocument();
    expect(screen.queryByPlaceholderText("e.g. Night motion alert")).not.toBeInTheDocument();
  });

  it("keeps save disabled until name and trigger are set, then POSTs", async () => {
    mockAuthFetch.mockResolvedValue(jsonResponse([]));
    render(<AutomationsPage />);
    await screen.findByText("No automation rules");
    await openPanel();

    const create = screen.getByRole("button", { name: "Create Automation" });
    expect(create).toBeDisabled();

    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "My Automation" } });
    fireEvent.change(screen.getByLabelText("Trigger Topic"), { target: { value: "sensor/temp" } });
    expect(create).toBeEnabled();

    fireEvent.click(create);
    await waitFor(() => expect(lastCallWithMethod("POST")).toBeTruthy());
    const [url, init] = lastCallWithMethod("POST")!;
    expect(url).toBe("http://test.local:3001/api/automations");
    expect(JSON.parse(init!.body as string)).toMatchObject({
      name: "My Automation",
      triggerTopic: "sensor/temp",
      ruleType: "script",
      project: {
        logicEntry: "logic/index.ts",
        uiEntry: null,
      },
    });
  });

  it.each([
    ["Disable", "PATCH", /could not confirm.*disabl/i],
    ["Delete", "DELETE", /could not confirm.*delet/i],
  ] as const)("recovers an uncertain %s with reads only, preserving the editor", async (label, method, feedback) => {
    const rule = { ...RULES[1], enabled: true };
    vi.stubGlobal("confirm", vi.fn(() => true));
    mockAuthFetch.mockResolvedValueOnce(jsonResponse([rule]));
    render(<AutomationsPage />);
    fireEvent.click(await screen.findByTitle("Edit automation"));
    const name = await screen.findByLabelText("Name");
    fireEvent.change(name, { target: { value: "Unsaved local work" } });

    mockAuthFetch.mockRejectedValueOnce(new Error("raw transport detail"))
      .mockResolvedValueOnce(jsonResponse({}, 503))
      .mockResolvedValueOnce(jsonResponse(method === "DELETE" ? [] : [{ ...rule, enabled: false }]));
    fireEvent.click(screen.getByTitle(label));
    expect(await screen.findByText(feedback)).toBeInTheDocument();
    await screen.findByText(/could not refresh the automation list/i);
    expect(screen.queryByText(/raw transport detail/)).not.toBeInTheDocument();
    expect(screen.getByTitle("Disable")).toBeDisabled();
    expect(screen.getByTitle("Delete")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Refresh list" }));

    if (method === "DELETE") {
      await screen.findByText("No automation rules");
      expect(lastCallWithMethod("DELETE")![1].headers["If-Match"]).toBe('"1"');
    } else {
      expect(await screen.findByTitle("Enable")).toBeEnabled();
    }
    expect(screen.queryByText(feedback)).not.toBeInTheDocument();
    expect(name).toHaveValue("Unsaved local work");
    expect(mockAuthFetch.mock.calls.map(([, init]) => init?.method ?? "GET"))
      .toEqual(["GET", "GET", method, "GET", "GET"]);
  });

  it("keeps a lost toggle acknowledgement visible when the automatic read shows the original state", async () => {
    const row = { ...RULES[1], enabled: true };
    mockAuthFetch.mockResolvedValueOnce(jsonResponse([row]))
      .mockRejectedValueOnce(new Error("connection lost"))
      .mockResolvedValueOnce(jsonResponse([row]));
    render(<AutomationsPage />);
    const disable = await screen.findByTitle("Disable");
    await act(async () => { fireEvent.click(disable); });
    expect(screen.getByRole("alert")).toHaveTextContent(/Script Rule.*could not confirm disabling/i);
    expect(disable).toBeEnabled();
    expect(mockAuthFetch.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["GET", "PATCH", "GET"]);
  });

  it.each([{ success: true }, { success: true, enabled: false }, { success: false, enabled: true }])(
    "does not confirm an unusable 200 response or retry the toggle (%#)", async receipt => {
      const rule = RULES[1];
      mockAuthFetch.mockResolvedValueOnce(jsonResponse([rule]))
        .mockResolvedValueOnce(jsonResponse(receipt))
        .mockResolvedValueOnce(jsonResponse([{ ...rule, enabled: true }]));
      render(<AutomationsPage />);
      fireEvent.click(await screen.findByTitle("Enable"));
      expect(await screen.findByTitle("Disable")).toBeEnabled();
      expect(screen.getByRole("alert")).toHaveTextContent(/Script Rule.*could not confirm enabling/i);
      expect(mockAuthFetch.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["GET", "PATCH", "GET"]);
    },
  );

  it.each([200, 503])("discards an older list response (%i) after a newer toggle refresh", async status => {
    const rule = RULES[1];
    let finish!: (response: Response) => void;
    const old = new Promise<Response>(resolve => { finish = resolve; });
    mockAuthFetch.mockResolvedValueOnce(jsonResponse([rule])).mockReturnValueOnce(old)
      .mockResolvedValueOnce(jsonResponse({ success: true, enabled: true }))
      .mockResolvedValueOnce(jsonResponse([{ ...rule, name: "Current", enabled: true }]));
    render(<AutomationsPage />);
    const enable = await screen.findByTitle("Enable");
    act(() => useConfigurationInvalidationStore.getState().noteReconcile());
    fireEvent.click(enable);
    await screen.findByText("Current");
    await act(async () => finish(jsonResponse([rule], status)));
    expect(screen.getByText("Current")).toBeInTheDocument();
    expect(screen.getByTitle("Disable")).toBeEnabled();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("locks both actions on the affected rule through a stalled refresh and ignores its late failure", async () => {
    const rule = RULES[1];
    let reject!: (error: Error) => void;
    const stalled = new Promise<Response>((_, fail) => { reject = fail; });
    mockAuthFetch.mockResolvedValueOnce(jsonResponse([rule]));
    render(<AutomationsPage />);
    const enable = await screen.findByTitle("Enable");
    mockAuthFetch.mockImplementationOnce(async () => {
      fireEvent.click(enable);
      return jsonResponse({ success: true, enabled: true });
    }).mockReturnValueOnce(stalled).mockResolvedValueOnce(jsonResponse([{ ...rule, enabled: true }]));
    await act(async () => { fireEvent.click(enable); });
    expect(enable).toBeDisabled();
    expect(screen.getByTitle("Delete")).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Refresh list" }));
    expect(await screen.findByTitle("Disable")).toBeEnabled();
    await act(async () => reject(new Error("stale")));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(mockAuthFetch.mock.calls.map(([, init]) => init?.method ?? "GET"))
      .toEqual(["GET", "PATCH", "GET", "GET"]);
  });

  it.each([
    null, {}, { ...RULES[1], revision: null }, { ...RULES[1], topic: {} },
    { ...RULES[1], runtime: { state: "not-running", message: {} } },
  ])(
    "keeps the previous row locked after an unusable recovery list (%#)", async invalid => {
      mockAuthFetch.mockResolvedValueOnce(jsonResponse([RULES[1]]))
        .mockResolvedValueOnce(jsonResponse({ success: true, enabled: true }))
        .mockResolvedValueOnce(jsonResponse([invalid]))
        .mockResolvedValueOnce(jsonResponse([{ ...RULES[1], enabled: true }]));
      render(<AutomationsPage />);
      fireEvent.click(await screen.findByTitle("Enable"));
      await screen.findByText(/could not refresh the automation list/i);
      expect(screen.getByTitle("Enable")).toBeDisabled();
      expect(screen.getByTitle("Delete")).toBeDisabled();
      fireEvent.click(screen.getByRole("button", { name: "Refresh list" }));
      expect(await screen.findByTitle("Disable")).toBeEnabled();
      expect(mockAuthFetch.mock.calls.filter(([, init]) => init?.method === "PATCH")).toHaveLength(1);
    },
  );

  it("reports a refused delete and never treats a failed list read as empty", async () => {
    vi.stubGlobal("confirm", vi.fn(() => true));
    mockAuthFetch.mockResolvedValueOnce(jsonResponse({ error: "not a list" }))
      .mockResolvedValueOnce(jsonResponse([RULES[1]]))
      .mockResolvedValueOnce(jsonResponse({}, 403))
      .mockResolvedValueOnce(jsonResponse([RULES[1]]));
    render(<AutomationsPage />);
    await screen.findByText(/could not refresh the automation list/i);
    expect(screen.queryByText("No automation rules")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Refresh list" }));
    fireEvent.click(await screen.findByTitle("Delete"));
    expect(await screen.findByText(/could not be deleted/i)).toBeInTheDocument();
    expect(screen.getByTitle("Delete")).toBeEnabled();
    expect(mockAuthFetch.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(1);
  });

  it("discards a late reconnect warning after the editor closes", async () => {
    render(<AutomationsPage />);
    fireEvent.click(await screen.findByTitle("Edit automation"));
    await screen.findByLabelText("Name");
    let finish!: (response: Response) => void;
    const old = new Promise<Response>(resolve => { finish = resolve; });
    mockAuthFetch.mockResolvedValueOnce(jsonResponse(RULES)).mockReturnValueOnce(old);
    act(() => useConfigurationInvalidationStore.getState().noteReconcile());
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await act(async () => finish(jsonResponse({}, 404)));
    expect(screen.queryByText(/deleted or is no longer available/i)).not.toBeInTheDocument();
  });

  it("toggles a rule via PATCH", async () => {
    render(<AutomationsPage />);
    await screen.findByText("Form Rule");
    // Form Rule is enabled → its toggle button is titled "Disable".
    fireEvent.click(screen.getByTitle("Disable"));
    await waitFor(() => expect(lastCallWithMethod("PATCH")).toBeTruthy());
    expect(lastCallWithMethod("PATCH")![0]).toBe("http://test.local:3001/api/automations/r1/toggle");
  });

  it("deletes a rule via DELETE after confirmation", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    render(<AutomationsPage />);
    await screen.findByText("Form Rule");
    fireEvent.click(screen.getAllByTitle("Delete")[0]);
    await waitFor(() => expect(lastCallWithMethod("DELETE")).toBeTruthy());
    expect(lastCallWithMethod("DELETE")![0]).toBe("http://test.local:3001/api/automations/r1");
    vi.mocked(window.confirm).mockRestore();
  });

  it("respects a cancelled delete and refreshes a changed rule after a delete conflict", async () => {
    vi.stubGlobal("confirm", vi.fn().mockReturnValueOnce(false).mockReturnValueOnce(true));
    mockAuthFetch.mockResolvedValueOnce(jsonResponse([RULES[1]]))
      .mockResolvedValueOnce(jsonResponse({}, 409))
      .mockResolvedValueOnce(jsonResponse([{ ...RULES[1], name: "Newer version", revision: 2 }]));
    render(<AutomationsPage />);
    const remove = await screen.findByTitle("Delete");
    fireEvent.click(remove);
    expect(lastCallWithMethod("DELETE")).toBeUndefined();
    fireEvent.click(remove);
    await screen.findByText("Newer version");
    expect(screen.getByText(/changed before it could be deleted/i)).toBeInTheDocument();
    expect(lastCallWithMethod("DELETE")![1].headers["If-Match"]).toBe('"1"');
    expect(mockAuthFetch.mock.calls.filter(([, init]) => init?.method === "DELETE")).toHaveLength(1);
  });

  it.each([
    [{ error: "Revision already superseded" }, "Revision already superseded"],
    [{}, /changed on the server/i],
  ] as const)("retains the draft on a save conflict (%#)", async (body, message) => {
    render(<AutomationsPage />);
    fireEvent.click(await screen.findByText("Script Rule"));
    const name = await screen.findByLabelText("Name");
    fireEvent.change(name, { target: { value: "Keep this edit" } });
    mockAuthFetch.mockResolvedValueOnce(jsonResponse(body, 409));
    fireEvent.click(screen.getByText("project-editor-save"));
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(name).toHaveValue("Keep this edit");
    expect(screen.getByRole("button", { name: "Update Automation" })).toBeEnabled();
    expect(mockAuthFetch.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
  });

  it("keeps an inaccessible setup draft when the author creates a different rule on a writable tab", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    const user = { id: "u1", username: "alice", role: "user" as const, groupId: "g1" };
    const accessibleTabs = [{ tabId: "tab-x", permission: "write" as const }];
    useAuthStore.setState({ user, isAuthenticated: true });
    usePermissionsStore.setState({ accessibleTabs, loaded: true });
    useDashboardStore.setState({
      tabs: [{ id: "tab-x", name: "Tab X", icon: "layout", order: 0, pinned: false, createdAt: 1 }],
    });
    const stored = {
      key: "u1:page:new", baseline: "{}", savedAt: 1,
      payload: {
        name: "Original", ownerTabId: "tab-y", topic: "old", triggerType: "mqtt", cronExpression: "",
        project: { logicEntry: "logic/index.ts", uiEntry: null, files: [{ path: "logic/index.ts", content: "// keep" }] },
      },
    };
    await draftStorage.putAutomationDraft(stored);
    mockAuthFetch.mockImplementation(async (url: string, init?: RequestInit) => {
      if (url.endsWith("/auth/me")) return jsonResponse({ ...user, accessibleTabs });
      if (init?.method === "POST") return jsonResponse({ id: "created", revision: 1, success: true });
      return jsonResponse([]);
    });
    render(<AutomationsPage />);
    await screen.findByText("No automation rules");
    await openPanel();
    await screen.findByText(/could not confirm access/i);
    expect(screen.queryByRole("button", { name: "Restore local draft" })).not.toBeInTheDocument();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "New rule" } });
    fireEvent.change(screen.getByLabelText("Trigger Topic"), { target: { value: "motion/x" } });
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Create Automation" })); });
    await waitFor(() => expect(screen.queryByTestId("project-editor")).not.toBeInTheDocument());
    expect(JSON.parse(lastCallWithMethod("POST")![1].body)).toMatchObject({ name: "New rule", tabId: "tab-x" });
    expect(await draftStorage.readAutomationDraft(stored.key)).toEqual(stored);
  });

  it.each([
    { success: false, id: "r2", revision: 2 },
    { success: true, id: "r2", revision: 1 },
    { success: true, id: "r2", revision: 3 },
    { success: true, id: "other", revision: 2 },
  ])("keeps a local edit when the save receipt is invalid (%o)", async receipt => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    render(<AutomationsPage />);
    fireEvent.click(await screen.findByText("Script Rule"));
    fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "Unsaved" } });
    await screen.findByText(/Local recovery draft saved/i, {}, { timeout: 3000 });
    const before = await draftStorage.readAutomationDraft("admin:page:r2");
    expect(before?.payload).toMatchObject({ name: "Unsaved" });
    mockAuthFetch.mockResolvedValueOnce(jsonResponse(receipt));
    fireEvent.click(screen.getByRole("button", { name: "Update Automation" }));
    await screen.findByText(/could not confirm the save/i);
    expect(await draftStorage.readAutomationDraft("admin:page:r2")).toEqual(before);
  });

  it("keeps a different tab's snapshot when the first tab gets a valid save reply", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    render(<AutomationsPage />);
    fireEvent.click(await screen.findByText("Script Rule"));
    fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "First tab" } });
    await screen.findByText(/Local recovery draft saved/i, {}, { timeout: 3000 });
    const first = await draftStorage.readAutomationDraft<{ name: string }>("admin:page:r2");
    expect(first?.payload.name).toBe("First tab");
    let finish!: (res: Response) => void;
    mockAuthFetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "Update Automation" }));
    // The tabs share IndexedDB, not React state. Even equal timestamps can collide.
    const second = { ...first!, payload: { ...first!.payload, name: "Other tab" } };
    await draftStorage.putAutomationDraft(second);
    await act(async () => finish(jsonResponse({ success: true, id: "r2", revision: 2 })));
    await waitFor(() => expect(screen.queryByTestId("project-editor")).not.toBeInTheDocument());
    expect(await draftStorage.readAutomationDraft(second.key)).toEqual(second);
  });

  it("keeps a reopened editor's autosave when the previous page receives a late save reply", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    const first = render(<AutomationsPage />);
    fireEvent.click(await screen.findByText("Script Rule"));
    await screen.findByTestId("project-editor");
    let finish!: (res: Response) => void;
    mockAuthFetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "Update Automation" }));
    expect(lastCallWithMethod("PUT")).toBeTruthy();
    first.unmount();

    render(<AutomationsPage />);
    fireEvent.click(await screen.findByText("Script Rule"));
    fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "Newer local edit" } });
    await screen.findByText(/Local recovery draft saved/i, {}, { timeout: 3000 });
    const newer = await draftStorage.readAutomationDraft("admin:page:r2");
    expect(newer?.payload).toMatchObject({ name: "Newer local edit" });
    await act(async () => finish(jsonResponse({ success: true, id: "r2", revision: 2 })));
    expect(await draftStorage.readAutomationDraft("admin:page:r2")).toEqual(newer);
  });

  it("keeps edits made before the initial local read finishes when the user's role changes", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    let finish!: () => void;
    const reading = new Promise<undefined>(resolve => { finish = () => resolve(undefined); });
    const read = vi.spyOn(draftStorage, "readAutomationDraft").mockReturnValueOnce(reading);
    try {
      const page = render(<AutomationsPage />);
      fireEvent.click(await screen.findByText("Script Rule"));
      fireEvent.change(await screen.findByLabelText("Name"), { target: { value: "Early local edit" } });
      expect(read).toHaveBeenCalledWith("admin:page:r2");
      const user = useAuthStore.getState().user!;
      act(() => useAuthStore.setState({ user: { ...user, role: "user", groupId: "next" }, session: Symbol() }));
      page.unmount();
      await act(async () => finish());
      await waitFor(async () => {
        const stored = await draftStorage.readAutomationDraft("admin:page:r2");
        expect(stored?.payload).toMatchObject({ name: "Early local edit" });
      });
    } finally {
      read.mockRestore();
    }
  });

  it("only restores a local schedule on request and submits it against the open revision", async () => {
    vi.stubGlobal("indexedDB", new IDBFactory());
    const original = mockAuthFetch.getMockImplementation()!;
    mockAuthFetch.mockImplementation((url: string, init?: RequestInit) =>
      url.endsWith("/r2/draft-access") ? Promise.resolve(jsonResponse({ userId: "admin", automationId: "r2" })) : original(url, init));
    const project = {
      logicEntry: "logic/index.ts", uiEntry: null,
      files: [{ path: "logic/index.ts", content: "// restored source" }],
    };
    await draftStorage.putAutomationDraft({
      key: "admin:page:r2", baseline: "{}", savedAt: Date.now(),
      payload: {
        name: "Night shift", topic: "old/topic", triggerType: "cron",
        cronExpression: "0 2 * * *", project, ownerTabId: "",
      },
    });
    render(<AutomationsPage />);
    fireEvent.click(await screen.findByText("Script Rule"));
    // Wait for IndexedDB and the access check before querying the editor's buttons.
    expect(await screen.findByText(/server version changed since this draft/i, {}, { timeout: 3000 })).toBeInTheDocument();
    expect(screen.getByLabelText("Name")).toHaveValue("Script Rule");
    fireEvent.click(screen.getByRole("button", { name: "Restore local draft" }));
    await waitFor(() => expect(screen.getByLabelText("Name")).toHaveValue("Night shift"));
    expect(lastCallWithMethod("PUT")).toBeUndefined();

    mockAuthFetch.mockResolvedValueOnce(jsonResponse({ success: true, id: "r2", revision: 2 }));
    fireEvent.click(screen.getByRole("button", { name: "Update Automation" }));
    await waitFor(() => expect(screen.queryByTestId("project-editor")).not.toBeInTheDocument());
    const [url, init] = lastCallWithMethod("PUT")!;
    expect(url).toMatch(/\/r2$/);
    expect(init.headers["If-Match"]).toBe('"1"');
    const payload = JSON.parse(init.body);
    expect(payload).toMatchObject({ name: "Night shift", triggerType: "cron", cronExpression: "0 2 * * *", project });
    expect(payload).not.toHaveProperty("triggerTopic");
  });

  it("opens a script rule for editing and updates it via PUT", async () => {
    render(<AutomationsPage />);
    await screen.findByText("Script Rule");
    fireEvent.click(screen.getByText("Script Rule"));

    expect(await screen.findByRole("heading", { name: "Edit Automation" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Update Automation" }));

    await waitFor(() => expect(lastCallWithMethod("PUT")).toBeTruthy());
    expect(lastCallWithMethod("PUT")![0]).toBe("http://test.local:3001/api/automations/r2");
  });

  async function saveFirstRevisionByShortcut(id: string) {
    const name = screen.getByLabelText<HTMLInputElement>("Name").value;
    mockAuthFetch
      .mockResolvedValueOnce(jsonResponse({ success: true, id, revision: 2 }))
      .mockResolvedValueOnce(jsonResponse([{ ...RULES[1], id, name, revision: 2 }]));
    fireEvent.click(screen.getByText("project-editor-save"));
    await waitFor(() => {
      expect(screen.queryByTestId("project-editor")).not.toBeInTheDocument();
      expect(screen.queryByText("Refresh list")).not.toBeInTheDocument();
      expect(screen.getByText(name)).toBeInTheDocument();
    });
    expect(mockAuthFetch).toHaveBeenLastCalledWith("http://test.local:3001/api/automations");
  }

  function secondRule() {
    const rows = [...RULES, { ...RULES[1], id: "south", name: "South", topic: "farm/south", revision: 7 }];
    const read = mockAuthFetch.getMockImplementation()!;
    let finish!: (response: Response) => void;
    const response = new Promise<Response>((resolve) => { finish = resolve; });
    mockAuthFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (url.endsWith("/south/project")) return response;
      if (url.endsWith("/api/automations") && !init?.method) return Promise.resolve(jsonResponse(rows));
      return read(url, init);
    });
    return finish;
  }

  it("blocks both save paths during a switch and retains the entire draft on a failed read", async () => {
    const finish = secondRule();
    render(<AutomationsPage />);
    fireEvent.click(await screen.findByText("Script Rule"));
    const name = await screen.findByLabelText("Name");
    fireEvent.change(name, { target: { value: "North unsaved" } });
    fireEvent.click(screen.getByText("South"));
    expect(screen.getByRole("button", { name: "Update Automation" })).toBeDisabled();
    fireEvent.click(screen.getByText("project-editor-save"));
    expect(lastCallWithMethod("PUT")).toBeUndefined();
    await act(async () => finish(jsonResponse({}, 503)));
    expect(name).toHaveValue("North unsaved");
    expect(screen.getByLabelText("Trigger Topic")).toHaveValue("c/d");
    await saveFirstRevisionByShortcut("r2");
    const [url, init] = lastCallWithMethod("PUT")!;
    expect(url).toMatch(/\/r2$/);
    expect(init.headers["If-Match"]).toBe('"1"');
    expect(JSON.parse(init.body)).toMatchObject({
      name: "North unsaved", triggerTopic: "c/d", project: { files: [{ content: "when(x)" }] },
    });
  });

  it("ignores an older response that arrives after the latest selection", async () => {
    const finish = secondRule();
    render(<AutomationsPage />);
    fireEvent.click(await screen.findByText("South"));
    fireEvent.click(screen.getByText("Script Rule"));
    await screen.findByRole("heading", { name: "Edit Automation" });
    await act(async () => finish(jsonResponse({
      automationId: "south", revision: 7, files: [], logicEntry: "logic/index.ts", uiEntry: null,
    })));
    await saveFirstRevisionByShortcut("r2");
    expect(lastCallWithMethod("PUT")![0]).toMatch(/\/r2$/);
  });

  it("ignores a late project failure after opening another editor", async () => {
    const finish = secondRule();
    render(<AutomationsPage />);
    fireEvent.click(await screen.findByText("South"));
    fireEvent.click(screen.getByText("Script Rule"));
    const name = await screen.findByLabelText("Name");
    await act(async () => finish(jsonResponse({}, 503)));
    expect(name).toHaveValue("Script Rule");
    expect(screen.queryByText(/failed to load automation project/i)).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Update Automation" })).toBeEnabled();
  });

  it("keeps edits typed during a save and advances the revision only after acknowledgement", async () => {
    secondRule();
    render(<AutomationsPage />);
    fireEvent.click(await screen.findByText("Script Rule"));
    const name = await screen.findByLabelText("Name");
    fireEvent.change(name, { target: { value: "Submitted" } });
    let finish!: (value: Response) => void;
    mockAuthFetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "Update Automation" }));
    const [, first] = lastCallWithMethod("PUT")!;
    expect(first.headers["If-Match"]).toBe('"1"');
    expect(JSON.parse(first.body).name).toBe("Submitted");
    fireEvent.change(name, { target: { value: "Still editing" } });
    fireEvent.click(screen.getByText("South"));
    expect(mockAuthFetch.mock.calls.some(([url]) => url.endsWith("/south/project"))).toBe(false);

    act(() => useConfigurationInvalidationStore.getState().noteAutomation({
      id: "r2", revision: 2, deleted: false, mutationId: first.headers["X-Aeolus-Mutation-Id"],
    }));
    expect(screen.queryByText(/changed in another browser/i)).not.toBeInTheDocument();
    await act(async () => finish(jsonResponse({ success: true, id: "r2", revision: 2 })));
    expect(name).toHaveValue("Still editing");
    expect(screen.getByText(/newer edits are still open/i)).toBeInTheDocument();

    mockAuthFetch.mockResolvedValueOnce(jsonResponse({ success: true, id: "r2", revision: 3 }));
    fireEvent.click(screen.getByText("project-editor-save"));
    await waitFor(() => expect(screen.queryByTestId("project-editor")).not.toBeInTheDocument());
    const [url, second] = lastCallWithMethod("PUT")!;
    expect(url).toMatch(/\/r2$/);
    expect(second.headers["If-Match"]).toBe('"2"');
    expect(JSON.parse(second.body).name).toBe("Still editing");
  });

  it("does not open a delayed project after a confirmed deletion removes its row", async () => {
    vi.stubGlobal("confirm", vi.fn(() => true));
    let finish!: (response: Response) => void;
    const project = new Promise<Response>(resolve => { finish = resolve; });
    mockAuthFetch.mockResolvedValueOnce(jsonResponse([RULES[1]])).mockReturnValueOnce(project)
      .mockResolvedValueOnce(jsonResponse({ success: true })).mockResolvedValueOnce(jsonResponse([]));
    render(<AutomationsPage />);
    fireEvent.click(await screen.findByTitle("Edit automation"));
    fireEvent.click(screen.getByTitle("Delete"));
    await screen.findByText("No automation rules");
    await act(async () => finish(jsonResponse({
      automationId: "r2", revision: 1, files: [], logicEntry: "logic/index.ts", uiEntry: null,
    })));
    expect(screen.queryByText("Loading automation…")).not.toBeInTheDocument();
    expect(screen.queryByTestId("project-editor")).not.toBeInTheDocument();
    expect(mockAuthFetch.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["GET", "GET", "DELETE", "GET"]);
  });

  it("blocks row and pencil reads until a pending delete is reconciled", async () => {
    vi.stubGlobal("confirm", vi.fn(() => true));
    let finish!: (response: Response) => void;
    const deletion = new Promise<Response>(resolve => { finish = resolve; });
    mockAuthFetch.mockResolvedValueOnce(jsonResponse([RULES[1]])).mockReturnValueOnce(deletion)
      .mockResolvedValueOnce(jsonResponse({}, 503)).mockResolvedValueOnce(jsonResponse([]));
    render(<AutomationsPage />);
    fireEvent.click(await screen.findByTitle("Delete"));
    expect(screen.getByTitle("Edit automation")).toBeDisabled();
    fireEvent.click(screen.getByText("Script Rule"));
    await act(async () => finish(jsonResponse({ success: true })));
    expect(screen.getByTitle("Edit automation")).toBeDisabled();
    fireEvent.click(screen.getByText("Script Rule"));
    fireEvent.click(screen.getByText("Refresh list"));
    await screen.findByText("No automation rules");
    expect(mockAuthFetch.mock.calls.some(([url]) => url.endsWith("/project"))).toBe(false);
  });

  it.each(["removed", "revised", "unchanged"])("checks the pending switch against a newer list (%s)", async state => {
    const finish = secondRule();
    render(<AutomationsPage />);
    fireEvent.click(await screen.findByText("Script Rule"));
    const name = await screen.findByLabelText("Name");
    fireEvent.change(name, { target: { value: "North unsaved" } });
    fireEvent.click(screen.getByText("South"));
    const updated = { ...RULES[1], id: "south", name: "South", revision: state === "revised" ? 8 : 7 };
    mockAuthFetch.mockResolvedValueOnce(jsonResponse(state === "removed" ? RULES : [...RULES, updated]));
    await act(async () => useConfigurationInvalidationStore.getState().noteAutomation({
      id: "r1", revision: 2, deleted: false,
    }));
    if (state !== "unchanged") expect(screen.queryByText("Loading automation…")).not.toBeInTheDocument();
    await act(async () => finish(jsonResponse({
      automationId: "south", revision: 7, files: [], logicEntry: "logic/index.ts", uiEntry: null,
    })));
    expect(screen.getByLabelText("Name")).toHaveValue(state === "unchanged" ? "South" : "North unsaved");
    expect(lastCallWithMethod("PUT")).toBeUndefined();
  });

  it.each([
    ["south", 8, false, true],
    ["south", null, true, true],
    ["south", 7, false, false],
    ["r1", 9, false, false],
  ] as const)("checks pending project ownership before the invalidated list responds (%#)", async (id, revision, deleted, stale) => {
    const finish = secondRule();
    render(<AutomationsPage />);
    fireEvent.click(await screen.findByText("South"));
    let finishList!: (response: Response) => void;
    mockAuthFetch.mockReturnValueOnce(new Promise<Response>(resolve => { finishList = resolve; }));
    act(() => useConfigurationInvalidationStore.getState().noteAutomation({ id, revision, deleted }));
    await act(async () => finish(jsonResponse({
      automationId: "south", revision: 7, files: [], logicEntry: "logic/index.ts", uiEntry: null,
    })));
    expect(screen.getByText("Loading automation list…")).toBeInTheDocument();
    expect(Boolean(screen.queryByLabelText("Name"))).toBe(!stale);
    expect(screen.queryByText("Loading automation…")).not.toBeInTheDocument();
    await act(async () => finishList(jsonResponse(RULES)));
  });

  it("refuses a newer source revision paired with outdated list metadata", async () => {
    const finish = secondRule();
    render(<AutomationsPage />);
    fireEvent.click(await screen.findByText("South"));
    await act(async () => finish(jsonResponse({
      automationId: "south", revision: 8, files: [], logicEntry: "logic/index.ts", uiEntry: null,
    })));
    expect(screen.queryByTestId("project-editor")).not.toBeInTheDocument();
    expect(screen.getByText(/automation changed while loading/i)).toHaveAttribute("role", "alert");
  });

  it.each([503, 200])("keeps the open draft if the stale list refresh returns a non-list (%i)", async (status) => {
    const finish = secondRule();
    render(<AutomationsPage />);
    fireEvent.click(await screen.findByText("Script Rule"));
    const name = await screen.findByLabelText("Name");
    fireEvent.change(name, { target: { value: "North unsaved" } });
    fireEvent.click(screen.getByText("South"));
    mockAuthFetch.mockResolvedValueOnce(jsonResponse({ error: "unavailable" }, status));
    await act(async () => finish(jsonResponse({
      automationId: "south", revision: 8, files: [], logicEntry: "logic/index.ts", uiEntry: null,
    })));
    expect(screen.getByText("South")).toBeInTheDocument();
    expect(name).toHaveValue("North unsaved");
    expect(screen.getByText(/automation changed while loading/i)).toHaveAttribute("role", "alert");
    await saveFirstRevisionByShortcut("r2");
    expect(lastCallWithMethod("PUT")![0]).toMatch(/\/r2$/);
  });

  it("keeps the server ID and newer edits if creating succeeds but local draft storage fails", async () => {
    const failure = vi.spyOn(draftStorage, "putAutomationDraft").mockRejectedValue(new Error("Storage unavailable"));
    try {
      render(<AutomationsPage />);
      await screen.findByText("Script Rule");
      await openPanel();
      const name = screen.getByLabelText("Name");
      fireEvent.change(name, { target: { value: "Sent" } });
      fireEvent.change(screen.getByLabelText("Trigger Topic"), { target: { value: "x/y" } });
      let finish!: (value: Response) => void;
      mockAuthFetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
      fireEvent.click(screen.getByRole("button", { name: "Create Automation" }));
      fireEvent.change(name, { target: { value: "Newer edit" } });
      await act(async () => finish(jsonResponse({ success: true, id: "created", revision: 1 })));
      expect(name).toHaveValue("Newer edit");
      expect(screen.getByText(/saved.*newer edits/i)).toBeInTheDocument();
      await saveFirstRevisionByShortcut("created");
      expect(mockAuthFetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
      const [url, init] = lastCallWithMethod("PUT")!;
      expect(url).toMatch(/\/created$/);
      expect(init.headers["If-Match"]).toBe('"1"');
      expect(JSON.parse(init.body).name).toBe("Newer edit");
    } finally {
      failure.mockRestore();
    }
  });

  it("submits one create when the save button and keyboard overlap", async () => {
    render(<AutomationsPage />);
    await screen.findByText("Script Rule");
    await openPanel();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "New rule" } });
    fireEvent.change(screen.getByLabelText("Trigger Topic"), { target: { value: "x/y" } });
    let finish!: (value: Response) => void;
    mockAuthFetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    fireEvent.click(screen.getByRole("button", { name: "Create Automation" }));
    fireEvent.click(screen.getByText("project-editor-save"));
    expect(mockAuthFetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    const shortcut = screen.getByText("project-editor-save");
    await act(async () => finish(jsonResponse({ success: true, id: "new", revision: 1 })));
    fireEvent.click(shortcut);
    expect(mockAuthFetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
    expect(shortcut).not.toBeInTheDocument();
  });

  it("immediately disconnects both save paths on cancellation", async () => {
    render(<AutomationsPage />);
    await screen.findByText("Script Rule");
    await openPanel();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Cancelled" } });
    fireEvent.change(screen.getByLabelText("Trigger Topic"), { target: { value: "x/y" } });
    const submit = screen.getByRole("button", { name: "Create Automation" });
    const shortcut = await screen.findByText("project-editor-save");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    fireEvent.click(submit);
    fireEvent.click(shortcut);
    expect(lastCallWithMethod("POST")).toBeUndefined();
    expect(submit).not.toBeInTheDocument();
    expect(shortcut).not.toBeInTheDocument();
  });

  it("does not open editing with stale source when the Project read fails", async () => {
    mockAuthFetch.mockImplementation((url: string) => {
      if (url.endsWith("/api/automations/r2/project")) {
        return Promise.resolve(jsonResponse({ error: "unavailable" }, 503));
      }
      return Promise.resolve(jsonResponse(RULES));
    });

    render(<AutomationsPage />);
    await screen.findByText("Script Rule");
    fireEvent.click(screen.getByText("Script Rule"));

    expect(await screen.findByText("Failed to load Automation Project source")).toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: "Edit Automation" })).not.toBeInTheDocument();
  });

  it("does not offer an editor for a legacy form rule", async () => {
    render(<AutomationsPage />);
    await screen.findByText("Toggle Rule");
    // Only the script rule carries a pencil; form rules are runtime-only now.
    expect(screen.getAllByTitle("Edit automation")).toHaveLength(1);
  });

  it.each([400, 403, 408, 503])("keeps a rejected or uncertain creation open without resending (HTTP %i)", async status => {
    mockAuthFetch.mockResolvedValue(jsonResponse([]));
    render(<AutomationsPage />);
    await screen.findByText("No automation rules");
    await openPanel();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Unsaved rule" } });
    fireEvent.change(screen.getByLabelText("Trigger Topic"), { target: { value: "sensor/x" } });
    const response = jsonResponse({ error: "Untrusted reason", details: { unexpected: true } }, status);
    mockAuthFetch.mockResolvedValueOnce(response);
    fireEvent.click(screen.getByRole("button", { name: "Create Automation" }));
    const refused = status === 400 || status === 403;
    expect(await screen.findByText(refused ? /Save refused/ : /Could not confirm the save/)).toHaveAttribute("role", "alert");
    expect(screen.queryByText("Untrusted reason")).toBeNull();
    expect(response.bodyUsed).toBe(refused);
    expect(screen.getByLabelText("Name")).toHaveValue("Unsaved rule");
    expect(mockAuthFetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
  });

  it("renders transpile errors returned by the server on save", async () => {
    render(<AutomationsPage />);
    await screen.findByText("Script Rule");
    fireEvent.click(screen.getByText("Script Rule"));
    await screen.findByText("Edit Automation");

    // Saving an existing automation first re-reads the server project to detect a
    // concurrent change (ADR-0025), so target the PUT by method rather than by
    // call order — the number of preceding reads is not this test's concern.
    const serveReads = mockAuthFetch.getMockImplementation()!;
    mockAuthFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === "PUT") {
        return Promise.resolve(
          jsonResponse({ details: [
            { line: 3, column: 5, message: "Unexpected token" },
            { path: ["project", "files", 0, "path"], message: "File name too long" },
          ] }, 400),
        );
      }
      return serveReads(url, init);
    });
    fireEvent.click(screen.getByRole("button", { name: "Update Automation" }));

    // The panel enters with opacity zero. Check what the operator can see
    // once the real motion transition has started.
    await waitFor(() => {
      expect(screen.getByText(/Line 3:5 — Unexpected token/)).toBeVisible();
      expect(screen.getByText("File name too long")).toBeVisible();
    });
  });

  // The acknowledgement level is chosen per call inside Logic, never per automation:
  // one automation may command many devices with different capabilities, so a
  // rule-wide level could only be clamped per device anyway.
  it("offers no automation-level acknowledgement control and never sends one", async () => {
    mockAuthFetch.mockResolvedValue(jsonResponse([]));
    render(<AutomationsPage />);
    await screen.findByText("No automation rules");
    await openPanel();

    expect(screen.queryByLabelText("Acknowledgement level")).not.toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "No Ack" } });
    fireEvent.change(screen.getByLabelText("Trigger Topic"), { target: { value: "sensor/x" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Automation" }));

    await waitFor(() => expect(lastCallWithMethod("POST")).toBeTruthy());
    expect(JSON.parse(lastCallWithMethod("POST")![1]!.body as string)).not.toHaveProperty("completionTier");
  });

  it("shows no acknowledgement summary in the rule list", async () => {
    render(<AutomationsPage />);
    await screen.findByText("Toggle Rule");
    expect(screen.queryByText(/^ack:/)).not.toBeInTheDocument();
  });

  it("a non-admin author binds the automation to a writable owning tab", async () => {
    mockAuthFetch.mockResolvedValue(jsonResponse([]));
    useAuthStore.setState({
      user: { id: "u1", username: "alice", role: "user", groupId: "g1" },
    });
    usePermissionsStore.setState({
      accessibleTabs: [{ tabId: "tab-x", permission: "write" }],
      loaded: true,
    });
    useDashboardStore.setState({
      tabs: [{ id: "tab-x", name: "Tab X", icon: "layout", order: 0, pinned: false, createdAt: 1 }],
    });

    render(<AutomationsPage />);
    await screen.findByText("No automation rules");
    await openPanel();

    // Owning-tab selector is present and lists the writable tab.
    expect(screen.getByLabelText("Owning tab")).toBeInTheDocument();

    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Scoped" } });
    fireEvent.change(screen.getByLabelText("Trigger Topic"), { target: { value: "motion/x" } });
    fireEvent.click(screen.getByRole("button", { name: "Create Automation" }));

    await waitFor(() => expect(lastCallWithMethod("POST")).toBeTruthy());
    expect(JSON.parse(lastCallWithMethod("POST")![1]!.body as string).tabId).toBe("tab-x");
  });

  it("hides authoring for a non-admin with no writable tab", async () => {
    useAuthStore.setState({
      user: { id: "u2", username: "bob", role: "user", groupId: "g2" },
    });
    usePermissionsStore.setState({ accessibleTabs: [], loaded: true });
    useDashboardStore.setState({ tabs: [] });

    render(<AutomationsPage />);
    await screen.findByText("Form Rule");
    expect(screen.queryByRole("button", { name: "New Automation" })).not.toBeInTheDocument();
    expect(screen.getByText("Authoring requires write access to a tab.")).toBeInTheDocument();
  });
});

describe("AutomationsPage packages", () => {
  const PACKAGED = [
    { id: "p1", name: "Imported", topic: "", hasCondition: false, authoredUnrestricted: false, source: "ui", ruleType: "script", enabled: false, revision: 2, package: { installed: true } },
    { id: "p2", name: "Plain", topic: "x/y", hasCondition: false, authoredUnrestricted: false, source: "ui", ruleType: "script", enabled: false, revision: 4, package: null },
  ];
  beforeEach(() => {
    mockAuthFetch.mockReset();
    useAuthStore.setState({ user: { id: "admin", username: "admin", role: "admin", groupId: null } });
    usePermissionsStore.setState({ accessibleTabs: [], loaded: true });
    useDashboardStore.setState({ tabs: [] });
    useConfigurationInvalidationStore.setState({ automationById: {}, automationSequence: 0, reconcileSequence: 0 });
  });

  it("sends enabling an imported project to the activation screen instead of toggling it", async () => {
    mockAuthFetch.mockImplementation(() => Promise.resolve(jsonResponse(PACKAGED)));
    render(<AutomationsPage />);
    expect(await screen.findByText("imported")).toBeInTheDocument();
    fireEvent.click(screen.getAllByTitle("Review and enable")[0]!);
    expect(screen.getByRole("dialog", { name: "activation" })).toHaveTextContent("activation p1");
    expect(lastCallWithMethod("PATCH")).toBeUndefined();
    fireEvent.click(screen.getByRole("button", { name: "stub-enabled" }));
    expect(screen.queryByRole("dialog", { name: "activation" })).toBeNull();
    await waitForElementToBeRemoved(screen.getByText("Loading automation list…"));
    fireEvent.click(screen.getAllByTitle("Review and enable")[0]!);
    fireEvent.click(screen.getByRole("button", { name: "stub-close" }));
    expect(screen.queryByRole("dialog", { name: "activation" })).toBeNull();
    await waitForElementToBeRemoved(screen.getByText("Loading automation list…"));
  });

  it("still toggles other automations directly, and reports a refused toggle", async () => {
    mockAuthFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method === "PATCH") return Promise.resolve(jsonResponse({ error: "Refused by the server" }, 409));
      return Promise.resolve(jsonResponse(PACKAGED));
    });
    render(<AutomationsPage />);
    await screen.findByText("Plain");
    fireEvent.click(screen.getByTitle("Enable"));
    expect(await screen.findByText("Refused by the server")).toBeInTheDocument();
    expect(lastCallWithMethod("PATCH")![0]).toMatch(/\/api\/automations\/p2\/toggle$/);
  });

  it("falls back to a plain message when a refused toggle has no error text", async () => {
    mockAuthFetch.mockImplementation((_url: string, init?: RequestInit) => {
      if (init?.method === "PATCH") return Promise.resolve(new Response("", { status: 500 }));
      return Promise.resolve(jsonResponse(PACKAGED));
    });
    render(<AutomationsPage />);
    await screen.findByText("Plain");
    fireEvent.click(screen.getByTitle("Enable"));
    expect(await screen.findByText("The automation could not be enabled.")).toBeInTheDocument();
  });

  it("opens Export for a script automation at its listed revision", async () => {
    mockAuthFetch.mockImplementation(() => Promise.resolve(jsonResponse(PACKAGED)));
    render(<AutomationsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Export Plain as a package" }));
    expect(screen.getByRole("dialog", { name: "export" })).toHaveTextContent("export p2 at 4");
    fireEvent.click(screen.getByRole("button", { name: "stub-close-export" }));
    expect(screen.queryByRole("dialog", { name: "export" })).toBeNull();
    await waitForElementToBeRemoved(screen.getByText("Loading automation list…"));
  });
});
