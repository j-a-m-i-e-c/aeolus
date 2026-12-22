// frontend/src/components/panes/AutomationPane.test.tsx — self-contained automation pane
//
// Covers the three modes (setup / status / editing) and their branches. All the
// heavy children (Monaco editors, flow diagram, activity feed, snippet picker,
// dynamic custom component) and the zustand stores are mocked so the pane's own
// logic — fetching, project save/update/toggle, mode transitions, error/notFound —
// runs in jsdom.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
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
vi.mock("../ActivityFeed", () => ({ ActivityFeed: () => <div data-testid="activity-feed" /> }));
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
const { sandboxMounts } = vi.hoisted(() => ({ sandboxMounts: [] as Array<number | null> }));
vi.mock("../../sandbox/SandboxHost", async () => {
  const { useEffect } = await import("react");
  return {
    SandboxHost: ({ entityType, entityId, generation }: { entityType: string; entityId: string; generation?: number | null }) => {
      // Records each mount, so a test can tell a remount from a re-render.
      useEffect(() => { sandboxMounts.push(generation ?? null); }, []); // eslint-disable-line react-hooks/exhaustive-deps
      return <div data-testid="sandbox-host" data-entity-type={entityType} data-entity-id={entityId} data-generation={String(generation ?? "")} />;
    },
  };
});

const updatePaneConfig = vi.fn();
vi.mock("../../store/dashboard-store", () => ({
  useDashboardStore: (
    sel: (s: {
      updatePaneConfig: typeof updatePaneConfig;
      panes: unknown[];
      activeTabId: string | null;
    }) => unknown,
  ) => sel({ updatePaneConfig, panes: [], activeTabId: null }),
}));
vi.mock("../../store/device-store", () => ({
  // `automationEvents` is always an array on the real store; the pane reads it to
  // surface the latest fire time, so the mock has to provide it.
  useDeviceStore: (
    sel: (s: { devices: Record<string, unknown>; automationEvents: unknown[] }) => unknown,
  ) => sel({ devices: {}, automationEvents: [] }),
}));
import { useAutomationStateStore } from "../../store/automation-state-store";
import { useAuthStore } from "../../store/auth-store";
import { AutomationPane } from "./AutomationPane";
import { useConfigurationInvalidationStore } from "../../store/configuration-invalidation-store";

function jsonResponse(body: unknown, status = 200) {
  return new Response(JSON.stringify(body), { status });
}
function lastCallWithMethod(method: string) {
  return [...mockAuthFetch.mock.calls].reverse().find(([, init]) => (init?.method ?? "GET") === method);
}

const RULE = {
  id: "r1",
  name: "My Rule",
  topic: "a/b",
  ruleType: "script",
  enabled: true,
  triggerType: "mqtt" as const,
};

/** Route status-mode reads by URL; single rule in the list by default. */
function routeStatus(rule: Record<string, unknown> = RULE) {
  mockAuthFetch.mockImplementation((url: string, init?: RequestInit) => {
    if (init?.method) return Promise.resolve(jsonResponse({ id: "r1" }));
    if (url.endsWith("/api/automations")) return Promise.resolve(jsonResponse([rule]));
    if (url.endsWith("/api/automations/r1/project")) return Promise.resolve(jsonResponse({
      automationId: "r1",
      revision: 1,
      files: [{ path: "logic/index.ts", content: `automation({ actions: [] });` }],
      logicEntry: "logic/index.ts",
      uiEntry: null,
      legacyProjection: true,
    }));
    if (url.includes("/history")) return Promise.resolve(jsonResponse([{ timestamp: 1000 }]));
    if (url.includes("/state")) return Promise.resolve(jsonResponse({}));
    return Promise.resolve(jsonResponse({}));
  });
}

describe("AutomationPane — setup mode", () => {
  beforeEach(() => {
    mockAuthFetch.mockReset();
    updatePaneConfig.mockClear();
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

  it("creates new automations as Automation Projects", async () => {
    mockAuthFetch.mockResolvedValue(jsonResponse({ id: "new-1" }));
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
    expect(screen.getByTestId("activity-feed")).toBeInTheDocument();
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
      env.PUBLIC_DEMO = false;
      act(() => useAuthStore.setState({ user: previous }));
    }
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
    expect(sandboxMounts.at(-1)).toBe(4);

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
