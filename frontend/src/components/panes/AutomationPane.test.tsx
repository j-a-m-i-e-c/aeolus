// frontend/src/components/panes/AutomationPane.test.tsx — self-contained automation pane
//
// Covers the three modes (setup / status / editing) and their branches. All the
// heavy children (Monaco editors, flow diagram, snippet picker,
// dynamic custom component) and the zustand stores are mocked so the pane's own
// logic — fetching, project save/update/toggle, mode transitions, error/notFound —
// runs in jsdom. The real activity feed runs with the pane.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, act, cleanup } from "@testing-library/react";
import type { PaneConfig } from "../../types/dashboard";

const { mockAuthFetch } = vi.hoisted(() => ({ mockAuthFetch: vi.fn() }));
vi.mock("../../lib/auth-fetch", () => ({ authFetch: mockAuthFetch }));
const env = vi.hoisted(() => ({ API_URL: "http://test.local:3001", PUBLIC_DEMO: false }));
vi.mock("../../lib/env", () => env);

// Heavy child stubs
vi.mock("../AutomationProjectEditor", () => ({
  AutomationProjectEditor: ({ bindings, onSave, errors = [] }: { bindings?: { automationId: string }; onSave?: () => void; errors?: Array<{ message: string }> }) => (
    <div data-testid="project-editor" data-bindings={bindings?.automationId}>
      <button onClick={() => onSave?.()}>project-save</button>
      {errors.map((error, index) => <span key={index}>{error.message}</span>)}
    </div>
  ),
}));
vi.mock("../FlowDiagram", () => ({ FlowDiagram: () => <div data-testid="flow-diagram" /> }));
vi.mock("../SnippetPicker", () => ({
  SnippetPicker: ({ onClose }: { onClose: () => void }) => (
    <div data-testid="snippet-picker">
      <button onClick={onClose}>close-snippets</button>
    </div>
  ),
}));
vi.mock("../CustomComponentBoundary", () => ({
  CustomComponentBoundary: ({ children }: { children: React.ReactNode }) => (
    <div data-testid="custom-boundary">{children}</div>
  ),
}));
vi.mock("../TriggerSelector", () => ({
  TriggerSelector: ({ onMqttTopicChange }: { onMqttTopicChange: (v: string) => void }) => (
    <input data-testid="trigger-selector" onChange={(e) => onMqttTopicChange(e.target.value)} />
  ),
}));

vi.mock("../deployments/DeploymentHistoryDialog", () => ({
  DeploymentHistoryDialog: ({ automationId, onClose, onRestored }: { automationId: string; onClose: () => void; onRestored: () => void }) => (
    <div data-testid="deployment-history" data-automation-id={automationId}>
      <button onClick={onRestored}>Report restored</button>
      <button onClick={onClose}>Close history</button>
    </div>
  ),
}));
const { sandboxMounts, sandboxHistory } = vi.hoisted(() => ({
  sandboxMounts: [] as Array<number | null>,
  sandboxHistory: vi.fn(),
}));
vi.mock("../../sandbox/SandboxHost", async () => {
  const { useEffect } = await import("react");
  return {
    SandboxHost: ({ entityType, entityId, generation, props, readOnly }: {
      entityType: string; entityId: string; generation?: number | null; readOnly?: boolean;
      props: { history: Array<{ id: string }> };
    }) => {
      // Records each mount, so a test can tell a remount from a re-render.
      useEffect(() => { sandboxMounts.push(generation ?? null); }, []); // eslint-disable-line react-hooks/exhaustive-deps
      sandboxHistory(props.history);
      return <div data-testid="sandbox-host" data-read-only={String(readOnly)}
        data-history={props.history.map(entry => entry.id).join(",")} data-entity-type={entityType} data-entity-id={entityId} data-generation={String(generation ?? "")} />;
    },
  };
});

const updatePaneConfig = vi.fn();
const dashboard = {
  updatePaneConfig,
  panes: [{ id: "p1", paneType: "automation", tabId: "tab", config: {} as PaneConfig }],
  activeTabId: null,
};
vi.mock("../../store/dashboard-store", () => ({
  useDashboardStore: Object.assign(
    (sel: (s: typeof dashboard) => unknown) => sel(dashboard),
    { getState: () => dashboard },
  ),
}));
const automationEvents: Array<{ruleId: string; timestamp: number}> = [];
vi.mock("../../store/device-store", () => ({
  // `automationEvents` is always an array on the real store; the pane reads it to
  // surface the latest fire time, so the mock has to provide it.
  useDeviceStore: (
    sel: (s: { devices: Record<string, unknown>; automationEvents: unknown[] }) => unknown,
  ) => sel({ devices: {}, automationEvents }),
}));
import * as draftStorage from "../../lib/automation-drafts";
import { useAutomationStateStore } from "../../store/automation-state-store";
import { useAuthStore } from "../../store/auth-store";
import { usePermissionsStore } from "../../store/permissions-store";
import { AutomationPane } from "./AutomationPane";
import { useConfigurationInvalidationStore } from "../../store/configuration-invalidation-store";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}
function lastCallWithMethod(method: string) {
  return [...mockAuthFetch.mock.calls].reverse().find(([, init]) => (init?.method ?? "GET") === method);
}

const RULE = {
  source: "ui",
  hasCondition: false,
  authoredUnrestricted: false,
  id: "r1",
  revision: 1,
  name: "My Rule",
  topic: "a/b",
  ruleType: "script",
  enabled: true,
  triggerType: "mqtt" as const,
};

function execution(id = "latest", timestamp = 1000) {
  return {
    id, timestamp, ruleId: "r1", ruleType: "script", ruleName: "My Rule", triggerTopic: "a/b",
    duration: 2, actions: [{ type: "log", target: id, success: true }],
  };
}

function historyLimits() {
  return mockAuthFetch.mock.calls.filter(([url]) => url.includes("/history?"))
    .map(([url]) => Number(new URL(url).searchParams.get("limit")));
}

/** Route status-mode reads by URL; single rule in the list by default. */
function routeStatus(rule: Record<string, unknown> = RULE) {
  mockAuthFetch.mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method === "PATCH") return Promise.resolve(jsonResponse({ success: true, enabled: JSON.parse(String(init.body)).enabled }));
    if (init?.method === "PUT") return Promise.resolve(jsonResponse({ success: true, id: "r1", revision: 2 }));
    if (url.endsWith("/api/automations")) return Promise.resolve(jsonResponse([rule]));
    if (url.endsWith("/api/automations/r1/project")) return Promise.resolve(jsonResponse({
      automationId: "r1",
      revision: 1,
      files: [{ path: "logic/index.ts", content: `automation({ actions: [] });` }],
      logicEntry: "logic/index.ts",
      uiEntry: null,
      legacyProjection: true,
    }));
    if (url.includes("/history")) return Promise.resolve(jsonResponse([execution()]));
    if (url.includes("/state")) return Promise.resolve(jsonResponse({}));
    return Promise.resolve(jsonResponse({}));
  });
}

async function openEditor(rule: Record<string, unknown> = RULE) {
  routeStatus(rule);
  render(<AutomationPane config={{ ruleId: "r1" }} paneId="p1" />);
  fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
  await screen.findByTestId("project-editor");
  return screen.getByRole("button", { name: "Save Automation" });
}

describe("AutomationPane — setup mode", () => {
  beforeEach(() => {
    mockAuthFetch.mockReset();
    updatePaneConfig.mockClear();
    dashboard.panes[0].config = {};
    useConfigurationInvalidationStore.setState({
      automationById: {}, automationSequence: 0, reconcileSequence: 0,
    });
  });

  it("renders a project editor and a disabled Save Automation button", async () => {
    render(<AutomationPane config={{} as PaneConfig} paneId="p1" />);
    expect(screen.getByPlaceholderText("Automation name")).toBeInTheDocument();
    expect(await screen.findByTestId("project-editor")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save Automation" })).toBeDisabled();
  });

  it("rejects editor keyboard saves without a name or configured trigger", async () => {
    render(<AutomationPane config={{}} paneId="p1" />);
    const shortcut = await screen.findByText("project-save");
    fireEvent.click(shortcut);
    fireEvent.change(screen.getByPlaceholderText("Automation name"), { target: { value: "Heat logic" } });
    fireEvent.click(shortcut);
    expect(lastCallWithMethod("POST")).toBeUndefined();
    expect(updatePaneConfig).not.toHaveBeenCalled();
  });

  it("keeps a visitor's demo draft, trigger and source entirely local", async () => {
    const previous = useAuthStore.getState().user;
    env.PUBLIC_DEMO = true;
    try {
      useAuthStore.setState({ user: { id: "visitor", username: "visitor", role: "user", groupId: null } });
      const project = {
        files: [{ path: "logic/index.ts", content: "export default () => 42" }],
        logicEntry: "logic/index.ts", uiEntry: null,
      };
      render(<AutomationPane config={{
        demoDraft: true, draftProject: project,
        draftTriggerType: "cron", draftCronExpression: "0 9 * * *",
      }} paneId="p1" />);
      await screen.findByTestId("project-editor");
      fireEvent.change(screen.getByDisplayValue("Demo Draft"), { target: { value: "Morning routine" } });
      fireEvent.click(screen.getByRole("button", { name: "Keep Draft" }));
      expect(screen.getByText("Draft kept locally.")).toBeInTheDocument();
      expect(updatePaneConfig).toHaveBeenCalledWith("p1", {
        demoDraft: true, ruleName: "Morning routine", draftTriggerType: "cron",
        draftTriggerTopic: "", draftCronExpression: "0 9 * * *", draftProject: project,
      });
      expect(mockAuthFetch).not.toHaveBeenCalled();
    } finally {
      cleanup();
      env.PUBLIC_DEMO = false;
      useAuthStore.setState({ user: previous });
    }
  });

  it("creates new automations as Automation Projects", async () => {
    mockAuthFetch.mockResolvedValue(jsonResponse({ success: true, id: "new-1", revision: 1 }));
    render(<AutomationPane config={{} as PaneConfig} paneId="p1" />);

    fireEvent.change(screen.getByPlaceholderText("Automation name"), { target: { value: "Heat logic" } });
    // Saving is gated on a configured trigger, so the MQTT topic must be set too.
    fireEvent.change(screen.getByTestId("trigger-selector"), { target: { value: "a/b" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Automation" }));

    await waitFor(() => expect(lastCallWithMethod("POST")).toBeTruthy());
    const [url, init] = lastCallWithMethod("POST")!;
    expect(url).toBe("http://test.local:3001/api/automations");
    expect(JSON.parse(init!.body as string)).toMatchObject({
      name: "Heat logic",
      triggerTopic: "a/b",
      triggerType: "mqtt",
      ruleType: "script",
      project: { logicEntry: "logic/index.ts", uiEntry: null },
    });
    await waitFor(() =>
      expect(updatePaneConfig).toHaveBeenCalledWith("p1", expect.objectContaining({ ruleId: "new-1", ruleName: "Heat logic" })),
    );
  });

  it("keeps a confirmed creation linked after leaving the tab, preserving newer pane settings", async () => {
    let finish!: (value: Response) => void;
    mockAuthFetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    const { unmount } = render(<AutomationPane config={{}} paneId="p1" />);
    fireEvent.change(screen.getByPlaceholderText("Automation name"), { target: { value: "Heat logic" } });
    fireEvent.change(screen.getByTestId("trigger-selector"), { target: { value: "a/b" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Automation" }));
    unmount();
    dashboard.panes[0].config = { showSections: ["activity"] };
    await act(async () => finish(jsonResponse({ success: true, id: "new-1", revision: 1 })));
    expect(updatePaneConfig).toHaveBeenCalledWith("p1", {
      ruleId: "new-1", ruleName: "Heat logic", showSections: ["activity"],
    });
  });

  async function createDraft() {
    const view = render(<AutomationPane config={{}} paneId="p1" />);
    await screen.findByTestId("project-editor");
    fireEvent.change(screen.getByPlaceholderText("Automation name"), { target: { value: "Heat" } });
    fireEvent.change(screen.getByTestId("trigger-selector"), { target: { value: "a/b" } });
    return view;
  }

  it.each(["same user", "another user"])("ignores confirmation after logout and a new login (%s)", async login => {
    const previous = useAuthStore.getState();
    const user = { id: "author", username: "mock", role: "admin" as const, groupId: null };
    const remove = vi.spyOn(draftStorage, "deleteAutomationDraft").mockResolvedValue();
    try {
      useAuthStore.setState({ user, isAuthenticated: true });
      const view = await createDraft();
      let finish!: (value: Response) => void;
      mockAuthFetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
      fireEvent.click(screen.getByText("Save Automation"));
      view.unmount();
      useAuthStore.setState({ user: null, isAuthenticated: false });
      useAuthStore.setState({ user: { ...user, id: login === "same user" ? "author" : "other" }, isAuthenticated: true });
      await act(async () => finish(jsonResponse({ success: true, id: "created", revision: 1 })));
      expect(updatePaneConfig).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
    } finally {
      remove.mockRestore();
      useAuthStore.setState(previous, true);
    }
  });

  it("keeps the editor and its local draft when a save completes after an account mismatch", async () => {
    const previous = useAuthStore.getState();
    const remove = vi.spyOn(draftStorage, "deleteAutomationDraft").mockResolvedValue();
    try {
      const user = { id: "author", username: "mock", role: "admin" as const, groupId: null };
      useAuthStore.setState({ user, isAuthenticated: true, accountChanged: false });
      await createDraft();
      let finish!: (res: Response) => void;
      mockAuthFetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
      fireEvent.click(screen.getByText("Save Automation"));
      expect(lastCallWithMethod("POST")).toBeTruthy();
      // The refresh conflict retires the session while retaining the original editor and user.
      act(() => useAuthStore.setState({ session: Symbol(), accountChanged: true }));
      await act(async () => finish(jsonResponse({ success: true, id: "created", revision: 1 })));
      expect(updatePaneConfig).not.toHaveBeenCalled();
      expect(remove).not.toHaveBeenCalled();
      expect(screen.getByDisplayValue("Heat")).toBeInTheDocument();
    } finally {
      cleanup();
      remove.mockRestore();
      useAuthStore.setState(previous, true);
    }
  });

  it("does not replace a reopened setup editor or delete its draft on a late confirmation", async () => {
    const remove = vi.spyOn(draftStorage, "deleteAutomationDraft").mockResolvedValue();
    try {
      const first = await createDraft();
      let finish!: (value: Response) => void;
      mockAuthFetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
      fireEvent.click(screen.getByText("Save Automation"));
      first.unmount();
      await createDraft();
      fireEvent.change(screen.getByDisplayValue("Heat"), { target: { value: "Different automation" } });
      await act(async () => finish(jsonResponse({ success: true, id: "created", revision: 1 })));
      expect(remove).not.toHaveBeenCalled();
      expect(updatePaneConfig).not.toHaveBeenCalled();
      expect(screen.getByDisplayValue("Different automation")).toBeInTheDocument();
    } finally { remove.mockRestore(); }
  });

  it("accepts just one create across the editor shortcut and a reentrant click", async () => {
    await createDraft();
    mockAuthFetch.mockImplementationOnce(async () => {
      fireEvent.click(screen.getByText("project-save"));
      return jsonResponse({ success: true, id: "created", revision: 1 });
    });
    await act(async () => { fireEvent.click(screen.getByText("Save Automation")); });
    expect(mockAuthFetch).toHaveBeenCalledTimes(1);
    expect(updatePaneConfig).toHaveBeenCalledTimes(1);
  });

  it.each(["offline", "invalid receipt", "unavailable"])("warns about an unconfirmed create (%s) without rebinding or retrying", async failure => {
    await createDraft();
    if (failure === "offline") mockAuthFetch.mockRejectedValueOnce(new Error("private transport error"));
    else mockAuthFetch.mockResolvedValueOnce(jsonResponse({ success: false, id: "wrong" }, failure === "unavailable" ? 503 : 200));
    await act(async () => { fireEvent.click(screen.getByText("Save Automation")); });
    expect(updatePaneConfig).not.toHaveBeenCalled();
    expect(screen.getByText(/could not confirm.*save/i)).toBeInTheDocument();
    expect(screen.getByDisplayValue("Heat")).toBeInTheDocument();
    expect(screen.queryByText(/private transport error/)).not.toBeInTheDocument();
    expect(mockAuthFetch).toHaveBeenCalledTimes(1);
  });

  it("keeps newer edits linked to the confirmed project if local draft transfer fails", async () => {
    const put = vi.spyOn(draftStorage, "putAutomationDraft").mockRejectedValue(new Error("unavailable"));
    try {
      const view = await createDraft();
      let finish!: (value: Response) => void;
      mockAuthFetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
      fireEvent.click(screen.getByText("Save Automation"));
      fireEvent.change(screen.getByDisplayValue("Heat"), { target: { value: "Newer local changes" } });
      await act(async () => finish(jsonResponse({ success: true, id: "created", revision: 1 })));
      expect(updatePaneConfig).toHaveBeenCalledWith("p1", { ruleId: "created", ruleName: "Heat" });
      dashboard.panes[0].config = { ruleId: "created" };
      view.rerender(<AutomationPane config={dashboard.panes[0].config} paneId="p1" />);
      expect(screen.getByDisplayValue("Newer local changes")).toBeInTheDocument();
      expect(screen.getByText(/draft storage unavailable|local recovery failed/i)).toBeInTheDocument();
      mockAuthFetch.mockResolvedValueOnce(jsonResponse({}, 409));
      await act(async () => { fireEvent.click(screen.getByText("project-save")); });
      expect(mockAuthFetch.mock.calls.filter(([, init]) => init?.method === "POST")).toHaveLength(1);
      const [url, init] = lastCallWithMethod("PUT")!;
      expect(url).toMatch(/automations\/created$/);
      expect(init.headers["If-Match"]).toBe('"1"');
      expect(JSON.parse(init.body).name).toBe("Newer local changes");
    } finally { put.mockRestore(); }
  });

  it("shows project compile errors without falling back to the helper editor", async () => {
    mockAuthFetch.mockResolvedValue(jsonResponse({ details: [{ path: "logic/index.ts", line: 2, column: 4, message: "boom" }] }, 400));
    render(<AutomationPane config={{} as PaneConfig} paneId="p1" />);
    fireEvent.change(screen.getByPlaceholderText("Automation name"), { target: { value: "X" } });
    fireEvent.change(screen.getByTestId("trigger-selector"), { target: { value: "a/b" } });
    fireEvent.click(screen.getByRole("button", { name: "Save Automation" }));
    expect(await screen.findByText("boom")).toBeInTheDocument();
    expect(screen.getByTestId("project-editor")).toBeInTheDocument();
  });
});

describe("AutomationPane — status mode", () => {
  beforeEach(() => {
    useAutomationStateStore.setState({ stateByRule: {} });
    dashboard.panes[0].config = { ruleId: "r1" };
    mockAuthFetch.mockReset();
    updatePaneConfig.mockClear();
    useConfigurationInvalidationStore.setState({
      automationById: {}, automationSequence: 0, reconcileSequence: 0,
    });
  });

  it("loads the rule and shows its trigger + activity feed (no ui/structured)", async () => {
    routeStatus();
    render(<AutomationPane config={{ ruleId: "r1" } as unknown as PaneConfig} paneId="p1" />);
    // Status mode summarises the trigger rather than printing the bare topic.
    expect(await screen.findByText("MQTT · a/b")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit" })).toBeInTheDocument();
    expect(await screen.findByText("latest")).toBeInTheDocument();
    expect(historyLimits()).toEqual([5]);
  });


  it("keeps live state that arrives while the initial snapshot is in flight", async () => {
    const store = useAutomationStateStore.getState();
    store.initRuleState("r1", { value: "tank:18", removed: true });
    let resolveSnapshot!: (value: Response) => void;
    const pending = new Promise<Response>(resolve => { resolveSnapshot = resolve; });
    mockAuthFetch.mockImplementation((url: string) => {
      if (url.endsWith("/state")) return pending;
      return Promise.resolve(jsonResponse(url.endsWith("/api/automations") ? [RULE] : []));
    });
    render(<AutomationPane config={{ ruleId: "r1" } as unknown as PaneConfig} />);
    await screen.findByText("MQTT · a/b");
    act(() => {
      store.setRuleState("r1", "count", 1);
      // Even an update equal to the cached value supersedes a stale response.
      store.setRuleState("r1", "value", "tank:18");
    });
    await act(async () => resolveSnapshot(jsonResponse({ value: "old", label: "Gauge" })));
    expect(useAutomationStateStore.getState().stateByRule.r1).toEqual({ count: 1, value: "tank:18", label: "Gauge" });
  });

  it("recovers a missed event on authenticated reconnect and ignores an older snapshot", async () => {
    let resolveSnapshot!: (value: Response) => void;
    const pending = new Promise<Response>(resolve => { resolveSnapshot = resolve; });
    let reads = 0;
    mockAuthFetch.mockImplementation((url: string) => {
      if (url.endsWith("/state")) return ++reads === 1 ? pending : Promise.resolve(jsonResponse({ value: "tank:18" }));
      return Promise.resolve(jsonResponse(url.endsWith("/api/automations") ? [RULE] : []));
    });
    render(<AutomationPane config={{ ruleId: "r1" } as unknown as PaneConfig} />);
    await screen.findByText("MQTT · a/b");
    act(() => useConfigurationInvalidationStore.getState().noteReconcile());
    await act(async () => resolveSnapshot(jsonResponse({})));
    expect(reads).toBe(2);
    expect(useAutomationStateStore.getState().stateByRule.r1).toEqual({ value: "tank:18" });
  });

  it("reads status once per entry and reconnect after the socket has already reconciled", async () => {
    routeStatus();
    const { noteReconcile } = useConfigurationInvalidationStore.getState();
    const expectStatusReads = (count: number) => {
      expect(mockAuthFetch.mock.calls.filter(([url]) => url.endsWith("/api/automations"))).toHaveLength(count);
      expect(mockAuthFetch.mock.calls.filter(([url]) => url.endsWith("/r1/state"))).toHaveLength(count);
    };
    act(() => noteReconcile());
    render(<AutomationPane config={{ ruleId: "r1" }} />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    await screen.findByTestId("project-editor");
    expectStatusReads(1);

    await act(async () => noteReconcile());
    expectStatusReads(1);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await screen.findByText("MQTT · a/b");
    expectStatusReads(2);

    routeStatus({ ...RULE, topic: "renamed/topic" });
    act(() => noteReconcile());
    await screen.findByText("MQTT · renamed/topic");
    expectStatusReads(3);
    expect(lastCallWithMethod("PUT")).toBeUndefined();
  });

  it("refetches a passive status pane at a reconnect reconciliation boundary", async () => {
    let currentRule = RULE;
    mockAuthFetch.mockImplementation((url: string) => {
      if (url.endsWith("/api/automations")) return Promise.resolve(jsonResponse([currentRule]));
      if (url.includes("/history")) return Promise.resolve(jsonResponse([]));
      if (url.includes("/state")) return Promise.resolve(jsonResponse({}));
      return Promise.resolve(jsonResponse({}));
    });

    render(<AutomationPane config={{ ruleId: "r1" } as unknown as PaneConfig} />);
    await screen.findByText("MQTT · a/b");
    currentRule = { ...RULE, topic: "renamed/topic" };

    act(() => useConfigurationInvalidationStore.getState().noteReconcile());
    expect(await screen.findByText("MQTT · renamed/topic")).toBeInTheDocument();
  });

  it("does not replay an invalidation that predates the editor being opened", async () => {
    // The pane reloads its source when the editor opens, so an invalidation it
    // already handled in status mode describes a change the editor has in hand.
    // Replaying it on the mode change would report a conflict against itself.
    routeStatus();
    render(<AutomationPane config={{ ruleId: "r1" } as unknown as PaneConfig} paneId="p1" />);
    await screen.findByText("MQTT · a/b");

    act(() => useConfigurationInvalidationStore.getState().noteAutomation({
      id: "r1", revision: 9, deleted: false, mutationId: "remote-earlier",
    }));

    // The pane refetches on the invalidation, so wait for it to settle before
    // entering the editor.
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    await screen.findByTestId("project-editor");

    await waitFor(() => {
      expect(screen.queryByText(/changed in another browser/i)).not.toBeInTheDocument();
    });
  });

  it("reports a missing automation after reconnect without discarding the open editor", async () => {
    routeStatus();
    render(<AutomationPane config={{ ruleId: "r1" } as unknown as PaneConfig} paneId="p1" />);
    await screen.findByText("MQTT · a/b");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByTestId("project-editor");

    const normalReads = mockAuthFetch.getMockImplementation()!;
    mockAuthFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (!init?.method && url.endsWith("/api/automations/r1/project")) {
        return Promise.resolve(jsonResponse({ error: "not found" }, 404));
      }
      return normalReads(url, init);
    });

    act(() => useConfigurationInvalidationStore.getState().noteReconcile());
    expect(await screen.findByText(/deleted or is no longer available/i)).toBeInTheDocument();
    expect(screen.getByTestId("project-editor")).toBeInTheDocument();
  });

  it("keeps local edits through a repeated revision, a concurrent change and a deletion", async () => {
    await openEditor();
    const name = screen.getByDisplayValue("My Rule");
    fireEvent.change(name, { target: { value: "Unsaved name" } });
    const { noteAutomation } = useConfigurationInvalidationStore.getState();
    act(() => noteAutomation({ id: "r1", revision: 1, deleted: false }));
    expect(screen.queryByText(/in another browser/i)).not.toBeInTheDocument();
    act(() => noteAutomation({ id: "r1", revision: 2, deleted: false }));
    expect(screen.getByText(/changed in another browser/i)).toBeInTheDocument();
    act(() => noteAutomation({ id: "r1", revision: null, deleted: true }));
    expect(screen.getByText(/deleted in another browser/i)).toBeInTheDocument();
    expect(name).toHaveValue("Unsaved name");
    expect(screen.getByTestId("project-editor")).toBeInTheDocument();
    expect(lastCallWithMethod("PUT")).toBeUndefined();
  });

  it("keeps the newer reconnect warning when an obsolete deletion response arrives last", async () => {
    await openEditor();
    let finish!: (response: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    const normalReads = mockAuthFetch.getMockImplementation()!;
    let reads = 0;
    mockAuthFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (!url.endsWith("/project")) return normalReads(url, init);
      return ++reads === 1 ? pending : Promise.resolve(jsonResponse({ revision: 2 }));
    });
    const { noteReconcile } = useConfigurationInvalidationStore.getState();
    act(() => noteReconcile());
    act(() => noteReconcile());
    await screen.findByText(/changed while this browser was disconnected/i);
    await act(async () => finish(jsonResponse({ error: "not found" }, 404)));
    expect(screen.queryByText(/deleted or is no longer available/i)).not.toBeInTheDocument();
    expect(screen.getByText(/changed while this browser was disconnected/i)).toBeInTheDocument();
    expect(screen.getByDisplayValue("My Rule")).toBeInTheDocument();
  });

  it("ignores a superseded reconnect body even when its headers arrived before the newer check", async () => {
    await openEditor();
    fireEvent.change(screen.getByDisplayValue("My Rule"), { target: { value: "Local changes" } });
    let finish!: (value: { revision: number }) => void;
    const delayed = jsonResponse({});
    const readBody = vi.spyOn(delayed, "json").mockReturnValue(new Promise(resolve => { finish = resolve; }));
    mockAuthFetch.mockResolvedValueOnce(delayed).mockResolvedValueOnce(jsonResponse({}, 404));
    const { noteReconcile } = useConfigurationInvalidationStore.getState();
    await act(async () => noteReconcile());
    expect(readBody).toHaveBeenCalledOnce();
    act(() => noteReconcile());
    await screen.findByText(/deleted or is no longer available/i);
    await act(async () => finish({ revision: 2 }));
    expect(screen.getByText(/deleted or is no longer available/i)).toBeInTheDocument();
    expect(screen.getByDisplayValue("Local changes")).toBeInTheDocument();
    expect(lastCallWithMethod("PUT")).toBeUndefined();
  });

  it.each([
    [409, { error: "Revision conflict" }, "Revision conflict"],
    [403, { error: "Write access required", details: [{ message: "Not a compile error" }] }, "Write access required"],
    [400, { error: "Missing trigger", details: [null] }, "Missing trigger"],
    [400, { details: [{ line: 4, column: 1, message: "Invalid project source" }] }, "Invalid project source"],
    [408, { error: "Timed out", details: [{ message: "Not a compile error" }] }, /could not confirm the save/i],
  ] as const)("retains unsaved cron changes after a %i without a forced write", async (status, body, message) => {
    const save = await openEditor({ ...RULE, triggerType: "cron", cronExpression: "0 9 * * *" });
    fireEvent.change(screen.getByDisplayValue("My Rule"), { target: { value: "Local schedule" } });
    mockAuthFetch.mockResolvedValueOnce(jsonResponse(body, status));
    fireEvent.click(save);
    expect(await screen.findByText(message)).toBeInTheDocument();
    expect(screen.getByDisplayValue("Local schedule")).toBeInTheDocument();
    expect(save).toBeEnabled();
    const writes = mockAuthFetch.mock.calls.filter(([, init]) => init?.method === "PUT");
    expect(writes).toHaveLength(1);
    expect(writes[0][1].headers["If-Match"]).toBe('"1"');
    const payload = JSON.parse(writes[0][1].body);
    expect(payload).toMatchObject({ triggerType: "cron", cronExpression: "0 9 * * *", name: "Local schedule" });
    expect(payload).not.toHaveProperty("triggerTopic");
    expect(updatePaneConfig).not.toHaveBeenCalled();
  });

  it("ignores its own save event and keeps edits made during the write for an explicit second save", async () => {
    const save = await openEditor();
    let finish!: (response: Response) => void;
    mockAuthFetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    fireEvent.click(save);
    const mutationId = lastCallWithMethod("PUT")![1].headers["X-Aeolus-Mutation-Id"];
    expect(mutationId).toBeTruthy();
    act(() => useConfigurationInvalidationStore.getState().noteAutomation({
      id: "r1", revision: 2, deleted: false, mutationId,
    }));
    expect(screen.queryByText(/changed in another browser/i)).not.toBeInTheDocument();
    fireEvent.change(screen.getByDisplayValue("My Rule"), { target: { value: "Newer local edit" } });
    fireEvent.click(screen.getByText("project-save"));
    expect(mockAuthFetch.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
    await act(async () => finish(jsonResponse({ success: true, id: "r1", revision: 2 })));
    expect(screen.getByText(/newer edits remain in this editor/i)).toBeInTheDocument();
    expect(screen.getByDisplayValue("Newer local edit")).toBeInTheDocument();
    expect(updatePaneConfig).not.toHaveBeenCalled();

    mockAuthFetch.mockResolvedValueOnce(jsonResponse({ success: true, id: "r1", revision: 3 }));
    fireEvent.click(save);
    await screen.findByRole("button", { name: "Edit" });
    const [, retry] = lastCallWithMethod("PUT")!;
    expect(retry.headers["If-Match"]).toBe('"2"');
    expect(JSON.parse(retry.body).name).toBe("Newer local edit");
    expect(updatePaneConfig).toHaveBeenCalledWith("p1", { ruleId: "r1", ruleName: "Newer local edit" });
  });

  it.each(["offline", "forbidden"])("reverts an optimistic enable when the write fails (%s)", async (failure) => {
    routeStatus({ ...RULE, enabled: false });
    render(<AutomationPane config={{ ruleId: "r1" }} />);
    const toggle = await screen.findByRole("button", { name: "Disabled" });
    if (failure === "offline") mockAuthFetch.mockRejectedValueOnce(new Error("offline"));
    else mockAuthFetch.mockResolvedValueOnce(jsonResponse({ error: "Not allowed" }, 403));
    fireEvent.click(toggle);
    expect(screen.getByRole("button", { name: "Enabled" })).toBeDisabled();
    expect(await screen.findByRole("button", { name: "Disabled" })).toBeEnabled();
    expect(JSON.parse(lastCallWithMethod("PATCH")![1].body)).toEqual({ enabled: true });
    expect(mockAuthFetch.mock.calls.filter(([, init]) => init?.method === "PATCH")).toHaveLength(1);
  });

  it.each(["offline", "other id", "stale revision", "negative"])("keeps the editor and precondition on an unconfirmed save (%s)", async failure => {
    const save = await openEditor();
    fireEvent.change(screen.getByDisplayValue("My Rule"), { target: { value: "Keep this" } });
    if (failure === "offline") mockAuthFetch.mockRejectedValueOnce(new Error("private transport error"));
    else mockAuthFetch.mockResolvedValueOnce(jsonResponse({
      success: failure !== "negative", id: failure === "other id" ? "other" : "r1", revision: failure === "stale revision" ? 1 : 2,
    }));
    await act(async () => { fireEvent.click(save); });
    expect(screen.getByDisplayValue("Keep this")).toBeInTheDocument();
    expect(screen.getByText(/could not confirm.*save/i)).toBeInTheDocument();
    expect(updatePaneConfig).not.toHaveBeenCalled();
    expect(mockAuthFetch.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
    mockAuthFetch.mockResolvedValueOnce(jsonResponse({}, 409));
    await act(async () => { fireEvent.click(save); });
    expect(lastCallWithMethod("PUT")![1].headers["If-Match"]).toBe('"1"');
  });

  it("does not issue a nested PUT from the keyboard during a button save", async () => {
    const save = await openEditor();
    mockAuthFetch.mockImplementationOnce(async () => {
      fireEvent.click(screen.getByText("project-save"));
      return jsonResponse({ error: "Conflict" }, 409);
    });
    await act(async () => { fireEvent.click(save); });
    expect(mockAuthFetch.mock.calls.filter(([, init]) => init?.method === "PUT")).toHaveLength(1);
  });

  it("does not roll back newer metadata or enablement when a toggle reply is lost", async () => {
    routeStatus();
    render(<AutomationPane config={{ ruleId: "r1" }} />);
    const toggle = await screen.findByRole("button", { name: "Enabled" });
    let drop!: () => void;
    mockAuthFetch.mockReturnValueOnce(new Promise((_resolve, reject) => { drop = () => reject(new Error("private")); }));
    fireEvent.click(toggle);
    routeStatus({ ...RULE, topic: "current/topic", enabled: false, revision: 2 });
    act(() => useConfigurationInvalidationStore.getState().noteReconcile());
    await screen.findByText("MQTT · current/topic");
    await act(async () => drop());
    expect(screen.getByText("MQTT · current/topic")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Disabled" })).toBeEnabled();
    expect(mockAuthFetch.mock.calls.filter(([, init]) => init?.method === "PATCH")).toHaveLength(1);
  });

  it("reports an uncertain toggle even when the recovery read returns the original state", async () => {
    routeStatus();
    render(<AutomationPane config={{ ruleId: "r1" }} />);
    const toggle = await screen.findByRole("button", { name: "Enabled" });
    mockAuthFetch.mockRejectedValueOnce(new Error("private reason"));
    await act(async () => { fireEvent.click(toggle); });
    expect(screen.getByRole("alert")).toHaveTextContent(/could not confirm/i);
    expect(screen.getByRole("button", { name: "Enabled" })).toBeEnabled();
    expect(mockAuthFetch.mock.calls.filter(([, init]) => init?.method === "PATCH")).toHaveLength(1);
  });

  it("does not start a recovery read for an old toggle after the pane changes rules", async () => {
    routeStatus();
    const { rerender } = render(<AutomationPane config={{ ruleId: "r1" }} />);
    const toggle = await screen.findByRole("button", { name: "Enabled" });
    let finish!: (value: Response) => void;
    mockAuthFetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    fireEvent.click(toggle);
    expect(lastCallWithMethod("PATCH")![0]).toContain("/r1/toggle");

    routeStatus({ ...RULE, id: "r2", topic: "new/topic", hasUi: true });
    rerender(<AutomationPane config={{ ruleId: "r2" }} />);
    const host = await screen.findByTestId("sandbox-host");
    expect(host).toHaveAttribute("data-entity-id", "r2");
    const lists = () => mockAuthFetch.mock.calls.filter(([url]) => url.endsWith("/api/automations")).length;
    const before = lists();
    await act(async () => finish(jsonResponse({}, 503)));
    expect(lists()).toBe(before);
    expect(screen.getByTestId("sandbox-host")).toBe(host);
    expect(screen.getByRole("button", { name: "Enabled" })).toBeEnabled();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("aborts an unfinished activation review on close and refreshes the pane without enabling", async () => {
    routeStatus({ ...RULE, enabled: false, package: { installed: true } });
    render(<AutomationPane config={{ ruleId: "r1" }} />);
    const toggle = await screen.findByRole("button", { name: "Disabled" });
    let finish!: (value: Response) => void;
    mockAuthFetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    fireEvent.click(toggle);
    const [url, init] = mockAuthFetch.mock.calls.find(([url]) => url.endsWith("/activation"))!;
    expect(url).toContain("/r1/activation");
    expect(init.signal.aborted).toBe(false);
    routeStatus({ ...RULE, enabled: false, package: { installed: true }, topic: "new/topic" });
    fireEvent.click(screen.getByRole("button", { name: "Close" }));
    expect(init.signal.aborted).toBe(true);
    await screen.findByText("MQTT · new/topic");
    await act(async () => finish(jsonResponse({}, 503)));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "Disabled" })).toBeEnabled();
    expect(lastCallWithMethod("PATCH")).toBeUndefined();
  });

  it("enables only the reviewed package revision and loads the server's active UI generation", async () => {
    const rule = { ...RULE, enabled: false, package: { installed: true }, hasUi: true, activeGeneration: 1 };
    routeStatus(rule);
    render(<AutomationPane config={{ ruleId: "r1" }} />);
    const toggle = await screen.findByRole("button", { name: "Disabled" });
    mockAuthFetch.mockResolvedValueOnce(jsonResponse({
      automationId: "r1", name: RULE.name, enabled: false, revision: 4,
      package: { id: "example.water", name: "Water", version: "1.0.0" },
      installedFrom: { digest: "ab".repeat(32) }, trustNotice: "Review before running.",
      bindings: [], activation: { ready: true, problems: [] },
    }));
    fireEvent.click(toggle);
    const enable = await screen.findByRole("button", { name: "Enable project" });
    expect(enable).toBeDisabled();
    expect(lastCallWithMethod("PATCH")).toBeUndefined();
    fireEvent.click(screen.getByRole("checkbox"));
    routeStatus({ ...rule, revision: 4, enabled: true, activeGeneration: 3 });
    fireEvent.click(enable);
    expect(await screen.findByRole("button", { name: "Enabled" })).toBeEnabled();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByTestId("sandbox-host")).toHaveAttribute("data-generation", "3");
    const writes = mockAuthFetch.mock.calls.filter(([, init]) => init?.method === "PATCH");
    expect(writes).toHaveLength(1);
    expect(writes[0][0]).toContain("/r1/toggle");
    expect(writes[0][1].headers["If-Match"]).toBe('"4"');
    expect(JSON.parse(writes[0][1].body)).toEqual({ enabled: true });
  });

  it.each([{}, { ...RULE, revision: null }, { ...RULE, ruleType: "unknown" }])(
    "keeps a lost toggle warning and retries only the status read after a malformed list (%#)", async invalid => {
      routeStatus();
      render(<AutomationPane config={{ ruleId: "r1" }} />);
      const toggle = await screen.findByRole("button", { name: "Enabled" });
      mockAuthFetch.mockRejectedValueOnce(new Error("network")).mockResolvedValueOnce(jsonResponse([invalid]));
      await act(async () => { fireEvent.click(toggle); });
      expect(screen.getByRole("alert")).toHaveTextContent(/could not confirm/i);
      expect(screen.queryByText("Rule not found")).not.toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: "Retry" }));
      expect(await screen.findByRole("button", { name: "Enabled" })).toBeEnabled();
      expect(mockAuthFetch.mock.calls.filter(([, init]) => init?.method === "PATCH")).toHaveLength(1);
    },
  );

  it("uses one five-row read per tick and shows execution failures without failed actions", async () => {
    vi.useFakeTimers();
    try {
      routeStatus();
      const normal = mockAuthFetch.getMockImplementation()!;
      let reads = 0;
      mockAuthFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (!url.includes("/history?")) return normal(url, init);
        if (++reads === 1) return jsonResponse([execution()]);
        return jsonResponse([{ ...execution("failed", 60000), actions: [], success: false, failureReason: "Fixture failure" }]);
      });
      await act(async () => { render(<AutomationPane config={{ ruleId: "r1" }} />); });
      expect(screen.getByText("latest")).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(screen.getByText("Fixture failure")).toBeInTheDocument();
      expect(screen.getByText(/Last fired/)).toHaveTextContent(new Date(60000).toLocaleTimeString());
      expect(historyLimits()).toEqual([5, 5]);
    } finally { vi.useRealTimers(); }
  });

  it("recovers from a stalled activity request without letting the late reply replace the newer feed", async () => {
    vi.useFakeTimers();
    try {
      let release!: (value: Response) => void;
      routeStatus();
      const normal = mockAuthFetch.getMockImplementation()!;
      mockAuthFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (!url.includes("/history?")) return normal(url, init);
        if (url.endsWith("limit=5") && !release) {
          return new Promise<Response>((resolve, reject) => {
            release = resolve;
            init?.signal?.addEventListener("abort", () => reject(new Error("aborted")), { once: true });
          });
        }
        return jsonResponse([execution("current execution", 120000)]);
      });
      await act(async () => { render(<AutomationPane config={{ ruleId: "r1" }} />); });
      expect(screen.getByText("Loading activity…")).toBeInTheDocument();
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      expect(screen.getByText("current execution")).toBeInTheDocument();
      await act(async () => release(jsonResponse([execution("obsolete execution")])));
      expect(screen.queryByText("obsolete execution")).not.toBeInTheDocument();
      expect(screen.getByText("current execution")).toBeInTheDocument();
    } finally { vi.useRealTimers(); }
  });

  it("discards a late activity body after its request expires even when abort is ignored", async () => {
    vi.useFakeTimers();
    try {
      let deliver!: (entries: ReturnType<typeof execution>[]) => void;
      const body = new Promise<ReturnType<typeof execution>[]>(resolve => { deliver = resolve; });
      const held = jsonResponse([]);
      vi.spyOn(held, "json").mockReturnValue(body);
      let reads = 0;
      routeStatus();
      const normal = mockAuthFetch.getMockImplementation()!;
      mockAuthFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (!url.includes("/history?")) return normal(url, init);
        return ++reads === 1 ? held : jsonResponse([execution("recovered", 50000)]);
      });
      await act(async () => { render(<AutomationPane config={{ ruleId: "r1" }} />); });
      await act(async () => { await vi.advanceTimersByTimeAsync(30_000); });
      expect(screen.getByText("Unable to load activity")).toBeInTheDocument();
      expect(historyLimits()).toEqual([5]);
      await act(async () => deliver([execution("late")]));
      expect(screen.queryByText("late")).not.toBeInTheDocument();
      expect(screen.getByText(/Last fired/)).toHaveTextContent("—");
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(screen.getByText("recovered")).toBeInTheDocument();
      expect(historyLimits()).toEqual([5, 5]);
    } finally { vi.useRealTimers(); }
  });

  it.each(["structured", "custom"])("only polls the latest execution for %s panes", async view => {
    vi.useFakeTimers();
    try {
      const custom = view === "custom";
      routeStatus({ ...RULE, hasUi: custom, structured: { trigger: "t", conditions: [], actions: [] } });
      const normal = mockAuthFetch.getMockImplementation()!;
      const snapshot = Array.from({ length: 10 }, (_, i) => execution("run-" + i, 10000 - i));
      mockAuthFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (!url.includes("/history?")) return normal(url, init);
        return jsonResponse(url.endsWith("limit=10") ? snapshot : [execution("live", 130000)]);
      });
      await act(async () => { render(<AutomationPane config={{ ruleId: "r1" }} />); });
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      if (custom) {
        expect(screen.getByTestId("sandbox-host")).toHaveAttribute("data-history", snapshot.map(e => e.id).join(","));
      } else {
        expect(screen.getByTestId("flow-diagram")).toBeInTheDocument();
      }
      expect(screen.getByText(/Last fired/)).toHaveTextContent(new Date(130000).toLocaleTimeString());
      expect(historyLimits()).toEqual([custom ? 10 : 1, 1, 1]);
    } finally { vi.useRealTimers(); }
  });

  it("retries a failed custom snapshot before switching to one-entry polls", async () => {
    vi.useFakeTimers();
    try {
      routeStatus({ ...RULE, hasUi: true });
      const normal = mockAuthFetch.getMockImplementation()!;
      let reads = 0;
      mockAuthFetch.mockImplementation(async (url: string, init?: RequestInit) => {
        if (!url.includes("/history?")) return normal(url, init);
        if (++reads === 1) return jsonResponse({}, 503);
        return jsonResponse([execution(reads === 2 ? "snapshot" : "recent", 60000 * reads)]);
      });
      await act(async () => { render(<AutomationPane config={{ ruleId: "r1" }} />); });
      await act(async () => { await vi.advanceTimersByTimeAsync(20_000); });
      expect(historyLimits()).toEqual([10, 10, 1]);
      expect(screen.getByTestId("sandbox-host")).toHaveAttribute("data-history", "snapshot");
      expect(screen.getByText(/Last fired/)).toHaveTextContent(new Date(180000).toLocaleTimeString());
    } finally { vi.useRealTimers(); }
  });

  it("reports failed or mismatched reads without changing last fired and recovers on a valid feed", async () => {
    vi.useFakeTimers();
    try {
      const previous = execution("before", 60000);
      const invalid = [
        jsonResponse({}, 503),
        jsonResponse([{ ...previous, ruleId: "other", timestamp: 180000 }]),
        jsonResponse([{ ...previous, actions: [null] }]),
        jsonResponse([{ ...previous, timestamp: 9e15 }]),
      ];
      routeStatus();
      const normal = mockAuthFetch.getMockImplementation()!;
      const replies = [jsonResponse([previous]), ...invalid, jsonResponse([execution("after", 120000)])];
      mockAuthFetch.mockImplementation(async (url: string, init?: RequestInit) =>
        url.includes("/history?") ? replies.shift() : normal(url, init));
      await act(async () => { render(<AutomationPane config={{ ruleId: "r1" }} />); });
      expect(screen.getByText("before")).toBeInTheDocument();
      for (let i = 0; i < invalid.length; i++) {
        await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
        expect(screen.getByRole("alert")).toHaveTextContent("Unable to load activity");
        expect(screen.getByText(/Last fired/)).toHaveTextContent(new Date(60000).toLocaleTimeString());
      }
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(screen.getByText("after")).toBeInTheDocument();
      expect(screen.getByText(/Last fired/)).toHaveTextContent(new Date(120000).toLocaleTimeString());
      expect(screen.queryByRole("alert")).toBeNull();
    } finally { vi.useRealTimers(); }
  });

  it.each(["editor", "structured"])("does not show the previous activity when returning from %s", async transition => {
    routeStatus();
    render(<AutomationPane config={{ ruleId: "r1" }} />);
    expect(await screen.findByText("latest")).toBeInTheDocument();
    if (transition === "editor") {
      fireEvent.click(screen.getByRole("button", { name: "Edit" }));
      await screen.findByText("Cancel");
    } else {
      routeStatus({ ...RULE, structured: { trigger: "t", conditions: [], actions: [] } });
      act(() => useConfigurationInvalidationStore.getState().noteReconcile());
      await screen.findByTestId("flow-diagram");
    }
    routeStatus();
    const normal = mockAuthFetch.getMockImplementation()!;
    let finish!: (value: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    mockAuthFetch.mockImplementation(async (url: string, init?: RequestInit) =>
      url.includes("/history?") ? pending : normal(url, init));
    await act(async () => {
      if (transition === "editor") fireEvent.click(screen.getByText("Cancel"));
      else useConfigurationInvalidationStore.getState().noteReconcile();
    });
    expect(screen.queryByText("latest")).not.toBeInTheDocument();
    expect(screen.getByText("Loading activity…")).toBeInTheDocument();
    await act(async () => finish(jsonResponse([execution("fresh", 70000)])));
    expect(screen.getByText("fresh")).toBeInTheDocument();
  });

  it("keeps one empty iframe history while its snapshot is pending", async () => {
    routeStatus({ ...RULE, hasUi: true });
    const normal = mockAuthFetch.getMockImplementation()!;
    mockAuthFetch.mockImplementation(async (url: string, init?: RequestInit) =>
      url.includes("/history?") ? new Promise(() => {}) : normal(url, init));
    const view = render(<AutomationPane config={{ ruleId: "r1" }} />);
    await screen.findByTestId("sandbox-host");
    const initial = sandboxHistory.mock.lastCall![0];
    expect(initial).toEqual([]);
    sandboxHistory.mockClear();
    view.rerender(<AutomationPane config={{ ruleId: "r1" }} />);
    expect(sandboxHistory.mock.lastCall![0]).toBe(initial);
  });

  it("limits stalled history to one read, resumes after settlement and aborts on unmount", async () => {
    vi.useFakeTimers();
    try {
      let resolve!: (value: Response) => void;
      const outstanding = new Promise<Response>(done => { resolve = done; });
      let histories = 0;
      mockAuthFetch.mockImplementation(async (url: string) => {
        if (url.includes("/history")) return ++histories === 1 ? outstanding : jsonResponse([]);
        return jsonResponse(url.endsWith("/automations") ? [RULE] : {});
      });
      const view = render(<AutomationPane config={{ ruleId: "r1" }} />);
      await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
      expect(histories).toBe(1);
      await act(async () => resolve(jsonResponse([], 503)));
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(histories).toBe(2);
      view.unmount();
      expect(mockAuthFetch.mock.calls.find(([url]) => url.includes("/history"))![1].signal.aborted).toBe(true);
    } finally { vi.useRealTimers(); }
  });

  it("preserves a live event over delayed initial history and older polls", async () => {
    const now = new Date(2025, 2, 1, 12, 41, 30).getTime();
    automationEvents.push({ ruleId: "r1", timestamp: now });
    try {
      routeStatus();
      vi.useFakeTimers();
      await act(async () => { render(<AutomationPane config={{ ruleId: "r1" }} />); });
      expect(screen.getByText(/Last fired/)).toHaveTextContent(new Date(now).toLocaleTimeString());
      await act(async () => { await vi.advanceTimersByTimeAsync(10_000); });
      expect(screen.getByText(/Last fired/)).toHaveTextContent(new Date(now).toLocaleTimeString());
    } finally {
      vi.useRealTimers();
      automationEvents.length = 0;
    }
  });

  it("toggles the rule via PATCH", async () => {
    routeStatus();
    render(<AutomationPane config={{ ruleId: "r1" } as unknown as PaneConfig} />);
    await screen.findByText("MQTT · a/b");
    fireEvent.click(screen.getByRole("button", { name: "Enabled" }));
    await waitFor(() => expect(lastCallWithMethod("PATCH")).toBeTruthy());
    expect(lastCallWithMethod("PATCH")![0]).toBe("http://test.local:3001/api/automations/r1/toggle");
  });

  it("does not expose a generic Fire Now bypass", async () => {
    routeStatus();
    render(<AutomationPane config={{ ruleId: "r1" } as unknown as PaneConfig} />);
    await screen.findByText("MQTT · a/b");
    expect(screen.queryByRole("button", { name: "Fire Now" })).not.toBeInTheDocument();
  });

  it("opens platform-owned Command Evidence beside Edit", async () => {
    routeStatus();
    render(<AutomationPane config={{ ruleId: "r1" } as unknown as PaneConfig} />);
    await screen.findByText("MQTT · a/b");

    const evidence = screen.getByRole("button", { name: "Evidence" });
    expect(evidence).toBeInTheDocument();
    fireEvent.click(evidence);

    expect(await screen.findByRole("dialog", { name: "Command evidence for My Rule" })).toBeInTheDocument();
    expect(screen.getByText("No command evidence yet")).toBeInTheDocument();
    expect(
      mockAuthFetch.mock.calls.some(([url]) =>
        String(url).includes("/api/automations/r1/command-evidence?limit=100"),
      ),
    ).toBe(true);

    fireEvent.click(screen.getAllByRole("button", { name: "Close command evidence" })[1]!);
    await waitFor(() =>
      expect(screen.queryByRole("dialog", { name: "Command evidence for My Rule" })).not.toBeInTheDocument(),
    );
  });

  it.each([
    ["admin", false, true],
    ["user", false, false],
    ["admin", true, false],
  ] as const)("gates saved bindings for %s with public demo %s", async (role, demo, allowed) => {
    const previous = useAuthStore.getState().user;
    env.PUBLIC_DEMO = demo;
    try {
      useAuthStore.setState({ user: { id: "u1", username: "alice", role, groupId: null } });
      routeStatus();
      render(<AutomationPane config={{ ruleId: "r1" } as unknown as PaneConfig} paneId="p1" />);
      fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
      const editor = await screen.findByTestId("project-editor");
      if (allowed) expect(editor).toHaveAttribute("data-bindings", "r1");
      else expect(editor).not.toHaveAttribute("data-bindings");
    } finally {
      cleanup();
      env.PUBLIC_DEMO = false;
      useAuthStore.setState({ user: previous });
    }
  });

  it("returns a visitor to the shared demo UI without saving through the editor shortcut", async () => {
    const previous = useAuthStore.getState().user;
    env.PUBLIC_DEMO = true;
    try {
      useAuthStore.setState({ user: { id: "visitor", username: "visitor", role: "user", groupId: null } });
      routeStatus({ ...RULE, hasUi: true });
      render(<AutomationPane config={{ ruleId: "r1" }} paneId="p1" />);
      fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
      fireEvent.click(await screen.findByText("project-save"));
      expect(screen.getByText("Local edits only")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: "Save Automation" })).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Close" }));
      expect(await screen.findByTestId("sandbox-host")).toHaveAttribute("data-entity-id", "r1");
      expect(lastCallWithMethod("PUT")).toBeUndefined();
      expect(updatePaneConfig).not.toHaveBeenCalled();
    } finally {
      cleanup();
      env.PUBLIC_DEMO = false;
      useAuthStore.setState({ user: previous });
    }
  });

  it("refreshes mismatched metadata and requires a fresh Edit before saving", async () => {
    const latest = { ...RULE, revision: 8, name: "Updated", topic: "new/trigger" };
    let listReads = 0;
    mockAuthFetch.mockImplementation((url: string, init?: RequestInit) => {
      if (init?.method) return Promise.resolve(jsonResponse({ success: true, id: "r1", revision: 9 }));
      if (url.endsWith("/api/automations")) {
        return Promise.resolve(jsonResponse([++listReads === 1 ? { ...RULE, revision: 7 } : latest]));
      }
      if (url.endsWith("/project")) return Promise.resolve(jsonResponse({
        automationId: "r1", revision: 8, files: [{ path: "logic/index.ts", content: "source 8" }],
        logicEntry: "logic/index.ts", uiEntry: null,
      }));
      return Promise.resolve(jsonResponse([]));
    });
    render(<AutomationPane config={{ ruleId: "r1" }} />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));

    expect(await screen.findByRole("alert")).toHaveTextContent(/changed while loading/i);
    await screen.findByText("MQTT · new/trigger");
    expect(screen.queryByTestId("project-editor")).not.toBeInTheDocument();
    expect(lastCallWithMethod("PUT")).toBeUndefined();

    fireEvent.click(screen.getByRole("button", { name: "Edit" }));
    await screen.findByDisplayValue("Updated");
    fireEvent.click(screen.getByRole("button", { name: "Save Automation" }));
    await waitFor(() => expect(lastCallWithMethod("PUT")).toBeTruthy());
    const [, init] = lastCallWithMethod("PUT")!;
    expect(init.headers["If-Match"]).toBe('"8"');
    expect(JSON.parse(init.body)).toMatchObject({
      name: "Updated", triggerTopic: "new/trigger", project: { files: [{ content: "source 8" }] },
    });
  });

  it.each([
    [jsonResponse({ automationId: "other", revision: 1 }), /changed while loading/i],
    [jsonResponse({ automationId: "r1" }), /changed while loading/i],
    [jsonResponse({ automationId: "r1", revision: 1, logicEntry: "logic/index.ts", uiEntry: null,
      files: [{ path: "logic/index.ts", content: 7 }] }), /changed while loading/i],
    [jsonResponse({}, 503), /failed to load automation project/i],
  ] as const)("keeps status visible if a project cannot be opened (%#)", async (response, message) => {
    routeStatus();
    render(<AutomationPane config={{ ruleId: "r1" }} />);
    const edit = await screen.findByRole("button", { name: "Edit" });
    mockAuthFetch.mockResolvedValueOnce(response);
    fireEvent.click(edit);
    expect(await screen.findByRole("alert")).toHaveTextContent(message);
    expect(screen.queryByTestId("project-editor")).not.toBeInTheDocument();
    expect(screen.getByText("MQTT · a/b")).toBeInTheDocument();
  });

  it.each(["rebind", "invalidation"])("ignores a pending editor after %s", async (change) => {
    routeStatus();
    const { rerender } = render(<AutomationPane config={{ ruleId: "r1" }} paneId="p1" />);
    const edit = await screen.findByRole("button", { name: "Edit" });
    let finish!: (value: Response) => void;
    mockAuthFetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    fireEvent.click(edit);

    if (change === "rebind") {
      routeStatus({ ...RULE, id: "r2", topic: "new/trigger" });
      rerender(<AutomationPane config={{ ruleId: "r2" }} paneId="p1" />);
    } else {
      routeStatus({ ...RULE, revision: 2, topic: "new/trigger" });
      act(() => useConfigurationInvalidationStore.getState().noteAutomation({
        id: "r1", revision: 2, deleted: false, mutationId: "remote",
      }));
    }
    await screen.findByText("MQTT · new/trigger");
    await act(async () => finish(jsonResponse({ automationId: "r1", revision: 1, files: [] })));
    expect(screen.getByText("MQTT · new/trigger")).toBeInTheDocument();
    expect(screen.queryByTestId("project-editor")).not.toBeInTheDocument();
  });

  it("does not rebind the pane when its old save completes", async () => {
    routeStatus();
    const { rerender } = render(<AutomationPane config={{ ruleId: "r1" }} paneId="p1" />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit" }));
    const save = await screen.findByRole("button", { name: "Save Automation" });
    let finish!: (value: Response) => void;
    mockAuthFetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
    fireEvent.click(save);
    expect(lastCallWithMethod("PUT")![0]).toContain("/api/automations/r1");

    routeStatus({ ...RULE, id: "r2", topic: "new/trigger" });
    dashboard.panes[0].config = { ruleId: "r2" };
    rerender(<AutomationPane config={{ ruleId: "r2" }} paneId="p1" />);
    await screen.findByText("MQTT · new/trigger");
    await act(async () => finish(jsonResponse({ success: true, id: "r1", revision: 2 })));
    expect(updatePaneConfig).not.toHaveBeenCalled();
    expect(screen.getByText("MQTT · new/trigger")).toBeInTheDocument();
  });

  it("ignores a late initial list after a newer reconnect read", async () => {
    let finish!: (value: Response) => void;
    const pending = new Promise<Response>(resolve => { finish = resolve; });
    mockAuthFetch.mockImplementation((url: string) =>
      url.endsWith("/api/automations") ? pending : Promise.resolve(jsonResponse([])),
    );
    render(<AutomationPane config={{ ruleId: "r1" }} />);
    routeStatus({ ...RULE, revision: 2, topic: "new/trigger" });
    act(() => useConfigurationInvalidationStore.getState().noteReconcile());
    await screen.findByText("MQTT · new/trigger");
    await act(async () => finish(jsonResponse([RULE])));
    expect(screen.getByText("MQTT · new/trigger")).toBeInTheDocument();
  });

  it("enters editing mode and updates via PUT", async () => {
    routeStatus();
    render(<AutomationPane config={{ ruleId: "r1" } as unknown as PaneConfig} paneId="p1" />);
    await screen.findByText("MQTT · a/b");
    fireEvent.click(screen.getByRole("button", { name: "Edit" }));

    // Existing single-file automations now enter the same Project editor used
    // by new automations and the public demo. Entering it awaits the project
    // fetch, and the editor itself is lazy-loaded behind Suspense.
    expect(await screen.findByDisplayValue("My Rule")).toBeInTheDocument();
    expect(await screen.findByTestId("project-editor")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Save Automation" }));
    await waitFor(() => expect(lastCallWithMethod("PUT")).toBeTruthy());
    expect(lastCallWithMethod("PUT")![0]).toBe("http://test.local:3001/api/automations/r1");
  });

  it("still offers the project when a legacy script only describes its actions", async () => {
    routeStatus({ ...RULE, structured: { actions: ["publish"] } });
    render(<AutomationPane config={{ ruleId: "r1" }} />);
    expect(await screen.findByRole("button", { name: "History" })).toBeInTheDocument();
    expect(screen.queryByTestId("flow-diagram")).not.toBeInTheDocument();
  });

  it("renders a flow diagram for a structured rule", async () => {
    routeStatus({ ...RULE, structured: { trigger: "t", conditions: [], actions: [] } });
    render(<AutomationPane config={{ ruleId: "r1" } as unknown as PaneConfig} />);
    expect(await screen.findByTestId("flow-diagram")).toBeInTheDocument();
  });

  it("renders SandboxHost with entityType=automation and the rule id when hasUi is true", async () => {
    routeStatus({ ...RULE, hasUi: true });
    render(<AutomationPane config={{ ruleId: "r1" } as unknown as PaneConfig} />);
    const host = await screen.findByTestId("sandbox-host");
    expect(host).toBeInTheDocument();
    expect(host).toHaveAttribute("data-entity-type", "automation");
    expect(host).toHaveAttribute("data-entity-id", "r1");
  });

  it("keeps a custom UI bound to the pane's permissions as grants change", async () => {
    const auth = useAuthStore.getState();
    const permissions = usePermissionsStore.getState();
    try {
      useAuthStore.setState({ user: { id: "member", username: "member", groupId: "g", role: "user" } });
      usePermissionsStore.setState({ loaded: true, accessibleTabs: [
        { tabId: "other", permission: "write" }, { tabId: "tab", permission: "read" },
      ] });
      routeStatus({ ...RULE, hasUi: true });
      render(<AutomationPane config={{ ruleId: "r1" }} paneId="p1" />);
      const host = await screen.findByTestId("sandbox-host");
      expect(host).toHaveAttribute("data-read-only", "true");
      act(() => usePermissionsStore.setState({ accessibleTabs: [{ tabId: "tab", permission: "interact" }] }));
      expect(host).toHaveAttribute("data-read-only", "false");
      act(() => usePermissionsStore.setState({ accessibleTabs: [] }));
      expect(host).toHaveAttribute("data-read-only", "true");
      act(() => useAuthStore.setState({ user: { id: "admin", username: "admin", groupId: null, role: "admin" } }));
      expect(host).toHaveAttribute("data-read-only", "false");
    } finally {
      cleanup();
      useAuthStore.setState(auth);
      usePermissionsStore.setState(permissions);
    }
  });

  it("opens the deployment history for a script automation, and refetches when it closes (F2-D3)", async () => {
    routeStatus();
    render(<AutomationPane config={{ ruleId: "r1" } as unknown as PaneConfig} />);
    fireEvent.click(await screen.findByRole("button", { name: "History" }));
    const dialog = screen.getByTestId("deployment-history");
    expect(dialog).toHaveAttribute("data-automation-id", "r1");
    const lists = () => mockAuthFetch.mock.calls.filter(([u]) => String(u).endsWith("/api/automations")).length;
    // A restore refreshes the pane without blanking it: the open dialog stays mounted with its message.
    const atRestore = lists();
    fireEvent.click(screen.getByRole("button", { name: "Report restored" }));
    await waitFor(() => expect(lists()).toBeGreaterThan(atRestore));
    expect(screen.getByTestId("deployment-history")).toBe(dialog);
    const before = lists();
    fireEvent.click(screen.getByRole("button", { name: "Close history" }));
    expect(screen.queryByTestId("deployment-history")).toBeNull();
    await waitFor(() => expect(lists()).toBeGreaterThan(before));
  });

  it("shows an active source that is not running, with a way to its history (F2-D3)", async () => {
    routeStatus({ ...RULE, runtime: { state: "not-running", generation: 3, reason: "registration-failed", message: "Active source not running: it could not be registered.", since: 1 } });
    render(<AutomationPane config={{ ruleId: "r1" } as unknown as PaneConfig} />);
    expect(await screen.findByRole("alert")).toHaveTextContent("Active source not running: it could not be registered.");
    fireEvent.click(screen.getByRole("button", { name: "Open the deployment history" }));
    expect(screen.getByTestId("deployment-history")).toBeInTheDocument();
  });

  it("mounts SandboxHost with the active generation, and a new one after an activation (F2-D2)", async () => {
    sandboxMounts.length = 0;
    let currentRule: Record<string, unknown> = { ...RULE, hasUi: true, activeGeneration: 3 };
    mockAuthFetch.mockImplementation((url: string) => {
      if (url.endsWith("/api/automations")) return Promise.resolve(jsonResponse([currentRule]));
      if (url.includes("/history")) return Promise.resolve(jsonResponse([]));
      return Promise.resolve(jsonResponse({}));
    });
    render(<AutomationPane config={{ ruleId: "r1" } as unknown as PaneConfig} />);
    expect(await screen.findByTestId("sandbox-host")).toHaveAttribute("data-generation", "3");

    currentRule = { ...currentRule, activeGeneration: 4 };
    act(() => useConfigurationInvalidationStore.getState().noteReconcile());
    await waitFor(() => expect(screen.getByTestId("sandbox-host")).toHaveAttribute("data-generation", "4"));
    // Every mount presented the generation that was active when it was made.
    expect(sandboxMounts[0]).toBe(3);
    // The mock records the mount in a passive effect, after the DOM commit.
    await waitFor(() => expect(sandboxMounts.at(-1)).toBe(4));

    // An older server without deployment history sends no generation.
    currentRule = { ...RULE, hasUi: true };
    act(() => useConfigurationInvalidationStore.getState().noteReconcile());
    await waitFor(() => expect(screen.getByTestId("sandbox-host")).toHaveAttribute("data-generation", ""));
  });

  it("shows the not-found state and resets the pane", async () => {
    mockAuthFetch.mockImplementation((url: string) => {
      if (url.endsWith("/api/automations")) return Promise.resolve(jsonResponse([])); // rule missing
      return Promise.resolve(jsonResponse([]));
    });
    render(<AutomationPane config={{ ruleId: "r1" } as unknown as PaneConfig} paneId="p1" />);
    expect(await screen.findByText("Rule not found")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Reset Pane" }));
    expect(updatePaneConfig).toHaveBeenCalledWith("p1", expect.objectContaining({ ruleId: "" }));
  });

  it("shows the fetch-error state and retries", async () => {
    mockAuthFetch.mockImplementation((url: string) => {
      if (url.endsWith("/api/automations")) return Promise.resolve(jsonResponse({ error: "nope" }, 500));
      return Promise.resolve(jsonResponse([]));
    });
    render(<AutomationPane config={{ ruleId: "r1" } as unknown as PaneConfig} />);
    expect(await screen.findByText("Failed to load automation")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Retry" })).toBeInTheDocument();
  });
});
