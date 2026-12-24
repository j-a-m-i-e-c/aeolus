import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAuthStore } from "../store/auth-store";
import { useDashboardStore } from "../store/dashboard-store";
import { useDeviceStore } from "../store/device-store";
import { usePermissionsStore } from "../store/permissions-store";
import { refreshRuleState, useAutomationStateStore } from "../store/automation-state-store";
import { fetchLayout, saveLayout } from "./api-client";
import { authFetch } from "./auth-fetch";
import { bindDashboardSession } from "./dashboard-session";

vi.mock("./api-client", async importOriginal => ({
  ...await importOriginal<typeof import("./api-client")>(),
  fetchLayout: vi.fn(), saveLayout: vi.fn(),
}));
vi.mock("./auth-fetch", () => ({ authFetch: vi.fn() }));

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((done, fail) => { resolve = done; reject = fail; });
  return { promise, resolve, reject };
}

function login(id: string) {
  useAuthStore.setState({
    accessToken: id, isAuthenticated: true, loading: false,
    user: { id, username: id, role: "user", groupId: null },
  });
}

function logout() {
  useAuthStore.setState({ accessToken: null, isAuthenticated: false, user: null });
}

const dashboard = useDashboardStore.getState;
const permissions = usePermissionsStore.getState;
const layout = (revision: number) => ({ tabs: [], panes: [], revision });
const response = (tabId: string) => Response.json({ accessibleTabs: [{ tabId, permission: "write" }] });

describe("dashboard login lifetime", () => {
  let release: () => void;
  const http = vi.fn<typeof fetch>();

  beforeEach(async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", http);
    release = bindDashboardSession();
    login("alice");
    vi.mocked(fetchLayout).mockResolvedValue(layout(5));
    vi.mocked(saveLayout).mockResolvedValue({ success: true, revision: 6 });
    await dashboard().initialize();
  });

  afterEach(() => {
    logout();
    release();
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.resetAllMocks();
  });

  it("clears cached views and cancels the outgoing edit before another user can send it", async () => {
    const devices = useDeviceStore.getState();
    devices.addMqttMessage({ topic: "one", payload: "previous", timestamp: 1 });
    devices.addDeviceValue("one", 38);
    useAutomationStateStore.getState().setRuleState("rule", "private", 1);
    http.mockResolvedValueOnce(response("old"));
    await permissions().fetchPermissions();
    dashboard().addTab("Alice", "leaf");
    logout();
    login("bob");
    await vi.advanceTimersByTimeAsync(2100);
    expect(saveLayout).not.toHaveBeenCalled();
    expect(dashboard()).toMatchObject({ initialized: false, layoutRevision: null, tabs: [], panes: [] });
    expect(permissions()).toMatchObject({ loaded: false, accessibleTabs: [] });
    expect(useDeviceStore.getState()).toMatchObject({ mqttMessages: [], deviceHistory: {} });
    expect(useAutomationStateStore.getState().stateByRule).toEqual({});
  });

  it("ignores prior permission, device, layout and rule responses even on returning to the same account", async () => {
    const access = deferred<Response>();
    const rules = deferred<Response>();
    const initial = deferred<Awaited<ReturnType<typeof fetchLayout>>>();
    const initialVersion = useDeviceStore.getState().snapshotVersion;
    http.mockReturnValueOnce(access.promise);
    vi.mocked(authFetch).mockReturnValueOnce(rules.promise);
    vi.mocked(fetchLayout).mockReturnValueOnce(initial.promise);
    const pending = [dashboard().initialize(), permissions().fetchPermissions(), refreshRuleState("r")];
    logout();
    login("alice");
    http.mockResolvedValueOnce(response("new"));
    await Promise.all([dashboard().initialize(), permissions().fetchPermissions()]);
    useDeviceStore.getState().setDevices({ old: { id: "old", type: "light", integration: "hue",
      state: {}, name: "Old", lastSeen: 0, capabilities: [] } }, { initialVersion });
    access.resolve(response("old"));
    rules.resolve(Response.json({ old: true }));
    initial.resolve(layout(88));
    await Promise.all(pending);
    expect(permissions().accessibleTabs).toEqual([{ tabId: "new", permission: "write" }]);
    expect(dashboard().layoutRevision).toBe(5);
    expect(useAutomationStateStore.getState().stateByRule).toEqual({});
    expect(useDeviceStore.getState().devices).toEqual({});
  });

  it("starts the next user's save independently and discards the previous queue and delayed result", async () => {
    const saved = deferred<Awaited<ReturnType<typeof saveLayout>>>();
    vi.mocked(saveLayout).mockReturnValueOnce(saved.promise);
    dashboard().persistLayout();
    dashboard().persistLayout();
    const reset = dashboard().resetLayout();
    logout();
    login("bob");
    await dashboard().initialize();
    dashboard().persistLayout();
    await vi.advanceTimersByTimeAsync(0);
    const before = dashboard().layoutRevision;
    saved.resolve({ success: true, revision: 77 });
    await reset;
    expect(before).toBe(6);
    expect(dashboard().layoutRevision).toBe(6);
    expect(fetchLayout).toHaveBeenCalledTimes(2);
    expect(saveLayout).toHaveBeenCalledTimes(2);
  });

  it("ignores stale failures and background layout checks after a switch", async () => {
    const setup = deferred<Awaited<ReturnType<typeof fetchLayout>>>();
    const check = deferred<Awaited<ReturnType<typeof fetchLayout>>>();
    const reset = deferred<Awaited<ReturnType<typeof fetchLayout>>>();
    const read = deferred<Response>();
    vi.mocked(fetchLayout).mockReturnValueOnce(setup.promise)
      .mockReturnValueOnce(check.promise).mockReturnValueOnce(reset.promise);
    http.mockReturnValueOnce(read.promise);
    const old = [dashboard().initialize(), permissions().fetchPermissions()];
    dashboard().reconcileLayout();
    old.push(dashboard().resetLayout());
    logout();
    login("bob");
    http.mockResolvedValueOnce(response("new"));
    await Promise.all([dashboard().initialize(), permissions().fetchPermissions()]);
    dashboard().addTab("Current", "leaf");
    setup.reject(new Error("old"));
    read.reject(new Error("old"));
    check.resolve(layout(88));
    reset.resolve(layout(88));
    await Promise.all(old);
    expect(permissions().hasTabAccess("new")).toBe(true);
    expect(dashboard()).toMatchObject({ layoutConflict: false, layoutRevision: 5 });
    expect(dashboard().tabs.some(tab => tab.name === "Current")).toBe(true);
  });

  it("invalidates permission responses even when access changes while reading the body", async () => {
    const body = deferred<object>();
    const started = deferred<void>();
    const result = response("old");
    vi.spyOn(result, "json").mockImplementation(() => { started.resolve(); return body.promise; });
    http.mockResolvedValueOnce(result);
    const old = permissions().fetchPermissions();
    await started.promise;
    permissions().clear();
    body.resolve({ accessibleTabs: [{ tabId: "old", permission: "write" }] });
    await old;
    expect(permissions()).toMatchObject({ accessibleTabs: [], loaded: false });
  });

  it.each([{ id: "bob" }, { groupId: "different" }, { role: "admin" as const }])(
    "retires the authenticated shell and pending writes on changed scope %o",
    async change => {
      const { sessionVersion } = dashboard();
      const user = useAuthStore.getState().user!;
      dashboard().addTab("Private", "leaf");
      useAuthStore.setState({ user: { ...user, ...change } });
      await vi.advanceTimersByTimeAsync(2100);
      expect(dashboard()).toMatchObject({ initialized: false, tabs: [], sessionVersion: sessionVersion + 1 });
      expect(saveLayout).not.toHaveBeenCalled();
    },
  );

  it("prevents a delayed panel callback from configuring the same pane under new grants", async () => {
    const previous = dashboard().updatePaneConfig;
    const user = useAuthStore.getState().user!;
    useAuthStore.setState({ user: { ...user, groupId: "new" } });
    vi.mocked(fetchLayout).mockResolvedValueOnce({ ...layout(9), panes: [{
      id: "p", tabId: "t", paneType: "automation", x: 0, y: 0, w: 6, h: 4, createdAt: 0, config: {},
    }] });
    await dashboard().initialize();
    previous("p", { ruleId: "stale" });
    await vi.advanceTimersByTimeAsync(2100);
    expect(dashboard().panes[0].config).toEqual({});
    expect(saveLayout).not.toHaveBeenCalled();
    dashboard().updatePaneConfig("p", { ruleId: "current" });
    await vi.advanceTimersByTimeAsync(2100);
    expect(dashboard().panes[0].config).toEqual({ ruleId: "current" });
    expect(saveLayout).toHaveBeenCalledTimes(1);
  });

  it("preserves work across ordinary token renewal and a transient outage", async () => {
    dashboard().addTab("Alice", "leaf");
    useAuthStore.setState({ connectionInterrupted: true });
    useAuthStore.setState({ accessToken: "renewed", connectionInterrupted: false });
    await vi.advanceTimersByTimeAsync(2100);
    expect(saveLayout).toHaveBeenCalledTimes(1);
    expect(dashboard().tabs.some(tab => tab.name === "Alice")).toBe(true);
  });
});
