import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useAuthStore } from "../../store/auth-store";
import { clearDashboardLayout, useDashboardStore } from "../../store/dashboard-store";
import { ApiRequestError } from "../../lib/api-client";
import { fetchTabInventory, saveTabResources, type TabInventory, type TabResourcesConfig } from "../../lib/tab-resources";
import { SiteInventory } from "./Inventory";
import { TabResources } from "./TabResources";

vi.mock("../../lib/tab-resources", () => ({ fetchTabInventory: vi.fn(), saveTabResources: vi.fn() }));

const read = vi.mocked(fetchTabInventory);
const save = vi.mocked(saveTabResources);
const refresh = vi.fn();
const reconcile = vi.fn();
const empty: TabResourcesConfig = { deviceIds: [], projectIds: [], homeProjectIds: [], collections: [], warnings: [] };
const shared = { ...empty, projectIds: ["water"], homeProjectIds: ["water"] };
const control = {
  id: "water", name: "Pump", enabled: true, trigger: "mqtt", unrestricted: false, ownerTabId: "farm",
  tabIds: ["overview"], bindings: [{ role: "source", deviceId: "pump" }, { role: "proof", deviceId: "gone" }],
  lan: false, published: false, clientIds: [], consumerIds: [],
};
const site: TabInventory = {
  projects: [
    control,
    { ...control, id: "sample", name: "Sampler", tabIds: ["farm"], trigger: "cron", bindings: [], enabled: false },
    { ...control, id: "free", name: "Logger", trigger: "event", unrestricted: true, ownerTabId: null, tabIds: [],
      bindings: [], lan: true, published: true, consumerIds: ["water", "sample"], clientIds: ["reader"] },
  ],
  devices: [{ id: "level", name: "Tank", tabIds: ["farm"] }, { id: "pump", name: "Pump", tabIds: [] }],
  collections: [{ name: "depth", generation: 3, tabIds: ["farm"] }, { name: "old", generation: null, tabIds: ["farm"] }],
};
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const box = (name: string) => screen.getByRole("checkbox", { name });
const saveButton = () => screen.getByRole("button", { name: "Save resources" });

function configure(resources?: TabResourcesConfig) {
  const common = { order: 0, pinned: false, icon: "water", createdAt: 1 };
  useDashboardStore.setState({
    tabs: [
      { ...common, id: "farm", name: "Farm", resources },
      { ...common, id: "overview", name: "Overview", resources: shared },
    ],
    layoutRevision: 12, handleRemoteLayoutRevision: refresh, reconcileLayout: reconcile,
  });
}

async function edit(resources?: TabResourcesConfig) {
  configure(resources);
  render(<TabResources tabId="farm" />);
  click("Tab resources");
  await screen.findByRole("searchbox");
}

beforeEach(() => {
  vi.resetAllMocks();
  useAuthStore.setState({ ...useAuthStore.getInitialState(), session: Symbol(), user: { id: "a", username: "a", role: "admin", groupId: null } }, true);
  configure();
  read.mockResolvedValue(site);
  save.mockResolvedValue({ revision: 13 });
});

afterEach(() => {
  vi.restoreAllMocks();
  act(() => clearDashboardLayout());
});

describe("Tab resources", () => {
  it("shows neither entry point to readers, demo visitors or changed accounts", () => {
    useAuthStore.setState({ user: { id: "u", username: "u", role: "user", groupId: null } });
    render(<><TabResources tabId="farm" /><SiteInventory /></>);
    expect(screen.queryByRole("button")).toBeNull();
    act(() => useAuthStore.setState({ user: { id: "a", username: "a", role: "admin", groupId: null }, demoSession: true }));
    expect(screen.queryByRole("button")).toBeNull();
    act(() => useAuthStore.setState({ demoSession: false, accountChanged: true }));
    expect(screen.queryByRole("button")).toBeNull();
    expect(read).not.toHaveBeenCalled();
  });

  it("starts empty, keeps an explicit empty selection distinct from the default and applies a confirmed revision", async () => {
    await edit();
    for (const checkbox of screen.getAllByRole("checkbox")) expect(checkbox).not.toBeChecked();
    expect(screen.getByText(/empty list/)).toBeVisible();
    expect(screen.queryByRole("button", { name: "Restore defaults" })).toBeNull();
    click("Save resources");
    await waitFor(() => expect(refresh).toHaveBeenCalledWith(13));
    expect(save).toHaveBeenCalledWith("farm", empty, 12);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "Tab resources" })).toHaveFocus();
  });

  it("adds current matches and selected bindings only on request, including a project with no local pane", async () => {
    await edit();
    click("Add pane matches and owned projects");
    click("Add pane matches and owned projects");
    expect(box("Pump (water)")).toBeChecked();
    expect(box("Pump (pump)")).not.toBeChecked();
    expect(screen.getByText("Home in Overview")).toBeVisible();
    expect(screen.getByText("Also on Overview")).toBeVisible();
    expect(screen.queryByRole("checkbox", { name: /Make Pump/ })).toBeNull();
    expect(screen.getByText(/bound devices are missing/)).toBeVisible();
    click("Add devices bound to selected projects");
    fireEvent.click(box("Make Sampler (sample) home here"));
    expect(box("Tank (level)")).toBeChecked();
    expect(box("depth")).toBeChecked();
    expect(box("Logger (free)")).not.toBeChecked();
    click("Save resources");
    await waitFor(() => expect(save).toHaveBeenCalledWith("farm", {
      ...empty, projectIds: ["water", "sample"], homeProjectIds: ["sample"],
      deviceIds: ["level", "pump"], collections: [{ name: "depth", generation: 3 }],
    }, 12));
  });

  it("reconciles home choices on deselection, filters without losing selections and preserves warnings", async () => {
    const warnings = [{ deviceId: "level", field: "height", seconds: 60 }];
    await edit({ ...empty, deviceIds: ["level"], warnings });
    fireEvent.click(box("Tank (level)"));
    expect(screen.getByRole("alert")).toHaveTextContent("Saving removes 1 reading warning");
    fireEvent.click(box("Tank (level)"));
    expect(screen.queryByRole("alert")).toBeNull();
    fireEvent.click(box("Logger (free)"));
    fireEvent.click(box("Make Logger (free) home here"));
    fireEvent.click(box("Logger (free)"));
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "dept" } });
    expect(screen.queryByRole("checkbox", { name: "Logger (free)" })).toBeNull();
    fireEvent.click(box("depth"));
    click("Save resources");
    await waitFor(() => expect(save).toHaveBeenCalledWith("farm", {
      ...empty, deviceIds: ["level"], warnings, collections: [{ name: "depth", generation: 3 }],
    }, 12));
  });

  it("keeps a recreated collection separate and requires removal of stale links", async () => {
    await edit({ ...empty, collections: [{ name: "depth", generation: 2 }], deviceIds: ["gone"], projectIds: ["removed"],
      homeProjectIds: ["removed"], warnings: [{ deviceId: "gone", field: "v", seconds: 30 }] });
    expect(saveButton()).toBeDisabled();
    expect(screen.queryByRole("checkbox", { name: "depth" })).toBeNull();
    click("Remove device gone");
    click("Remove project removed");
    click("Remove collection depth (generation 2)");
    expect(box("depth")).not.toBeChecked();
    expect(screen.getByRole("alert")).toHaveTextContent("1 reading warning");
    click("Save resources");
    await waitFor(() => expect(save).toHaveBeenCalledWith("farm", empty, 12));
  });

  it("resets to defaults only after confirmation", async () => {
    const confirm = vi.spyOn(window, "confirm").mockReturnValueOnce(false).mockReturnValueOnce(true);
    await edit(empty);
    click("Restore defaults");
    expect(confirm).toHaveBeenCalledWith(expect.stringMatching(/Farm/));
    expect(save).not.toHaveBeenCalled();
    click("Restore defaults");
    await waitFor(() => expect(save).toHaveBeenCalledWith("farm", null, 12));
  });

  it("keeps keyboard navigation in the dialog and returns focus on Escape", async () => {
    await edit();
    const title = screen.getByRole("heading", { name: /Tab resources/ });
    expect(title).toHaveFocus();
    fireEvent.keyDown(title, { key: "Tab", shiftKey: true });
    expect(saveButton()).toHaveFocus();
    fireEvent.keyDown(saveButton(), { key: "Tab" });
    const close = screen.getByRole("button", { name: "Close" });
    expect(close).toHaveFocus();
    expect(fireEvent.keyDown(close, { key: "k", ctrlKey: true })).toBe(false);
    fireEvent.keyDown(close, { key: "Escape" });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.getByRole("button", { name: "Tab resources" })).toHaveFocus();
    expect(save).not.toHaveBeenCalled();
  });

  it("keeps incomplete reads and unsaved layouts from becoming empty saves", async () => {
    read.mockRejectedValueOnce(new Error("offline"));
    useDashboardStore.setState({ layoutRevision: null });
    render(<TabResources tabId="farm" />);
    click("Tab resources");
    expect(screen.getByRole("alert")).toHaveTextContent("Reload");
    act(() => useDashboardStore.setState({ layoutRevision: 12, layoutSaveFailed: true }));
    click("Tab resources");
    expect(read).not.toHaveBeenCalled();
    act(() => useDashboardStore.setState({ layoutSaveFailed: false }));
    click("Tab resources");
    expect(await screen.findByText(/Could not load the inventory/)).toBeVisible();
    expect(saveButton()).toBeDisabled();
    click("Cancel");
    click("Tab resources");
    await screen.findByRole("searchbox");
    act(() => { useDashboardStore.getState().addPane("farm", "sensor-panel"); });
    click("Save resources");
    expect(screen.getByRole("alert")).toHaveTextContent(/Finish saving/);
    expect(save).not.toHaveBeenCalled();
  });

  it("requires fresh choices when another editor saves", async () => {
    await edit();
    act(() => useDashboardStore.setState({ layoutRevision: 13 }));
    expect(screen.getByRole("alert")).toHaveTextContent(/layout changed/);
    expect(saveButton()).toBeDisabled();
    expect(save).not.toHaveBeenCalled();
  });

  it.each([new ApiRequestError(409, "Resource changed"), new Error("offline")])("blocks replay after a rejected or unconfirmed write", async error => {
    save.mockRejectedValueOnce(error);
    await edit();
    click("Save resources");
    expect(await screen.findByRole("alert")).toHaveTextContent(/Resource changed|Could not confirm/);
    expect(reconcile).toHaveBeenCalledOnce();
    expect(saveButton()).toBeDisabled();
    expect(save).toHaveBeenCalledOnce();
  });

  it("does not submit twice or apply a late write in another session", async () => {
    let finish!: (value: { revision: number }) => void;
    save.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    await edit();
    click("Save resources");
    click("Saving…");
    expect(save).toHaveBeenCalledOnce();
    act(() => useAuthStore.setState({ session: Symbol() }));
    await act(async () => finish({ revision: 13 }));
    expect(refresh).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});

describe("Site inventory", () => {
  it("shows existing placements, runtime owner, unplaced jobs, missing links, grants and clients on demand", async () => {
    configure({ ...empty, projectIds: ["removed"], deviceIds: ["gone"], collections: [{ name: "depth", generation: 2 }] });
    useDashboardStore.setState({ panes: [{ id: "p", tabId: "farm", paneType: "automation", config: {ruleId: "lost"}, x: 0, y: 0, w: 2, h: 2, createdAt: 1 }] });
    render(<SiteInventory />);
    expect(read).not.toHaveBeenCalled();
    click("Site inventory");
    await screen.findByText("Sampler");
    expect(screen.getByText(/Home in Overview.*Panes in Overview/)).toBeVisible();
    expect(screen.getAllByText(/Owned by Farm/)).toHaveLength(2);
    expect(screen.getByText(/Site-wide.*LAN grant/)).toBeVisible();
    expect(screen.getByText(/API published.*grants \(1\).*consumers \(2\)/)).toBeVisible();
    expect(screen.getByText(/Missing device \(gone\)/)).toBeVisible();
    expect(screen.getByText(/Unplaced/)).toBeVisible();
    expect(screen.getByText(/Farm · Device gone/)).toBeVisible();
    expect(screen.getByText(/Farm · Project lost/)).toBeVisible();
    expect(screen.getByText(/Farm · Project removed/)).toBeVisible();
    expect(screen.getByText(/Farm · Collection depth/)).toBeVisible();
    fireEvent.click(screen.getByText("Collections (2)"));
    expect(screen.getByText(/Missing collection/)).toBeVisible();
    expect(save).not.toHaveBeenCalled();
  });

  it("supports another read and discards an old response after sign-out", async () => {
    let finish!: (value: TabInventory) => void;
    read.mockRejectedValueOnce(new Error("offline")).mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    render(<SiteInventory />);
    click("Site inventory");
    expect(await screen.findByRole("alert")).toHaveTextContent(/refresh the inventory/);
    click("Refresh inventory");
    act(() => useAuthStore.setState({ session: Symbol() }));
    await act(async () => finish(site));
    expect(screen.queryByText("Sampler")).toBeNull();
    expect(screen.getByRole("button", { name: "Site inventory" })).toHaveAttribute("aria-expanded", "false");
  });
});
