import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import type { TabInventory, TabResourcesConfig } from "../../lib/tab-resources";
import { fetchTabInventory, saveTabResources } from "../../lib/tab-resources";
import { useAuthStore } from "../../store/auth-store";
import { clearDashboardLayout, useDashboardStore } from "../../store/dashboard-store";
import type { Tab } from "../../types/dashboard";
import AccessComparison from "./AccessComparison";
import { SiteInventory } from "./Inventory";

vi.mock("../../lib/tab-resources", () => ({ fetchTabInventory: vi.fn(), saveTabResources: vi.fn() }));

const empty: TabResourcesConfig = { deviceIds: [], projectIds: [], homeProjectIds: [], warnings: [], collections: [] };
const water = { ...empty, deviceIds: ["meter", "new"], projectIds: ["site"], collections: [{ name: "flow", generation: 4 }] };
const tab = (id: string, name: string, resources?: TabResourcesConfig): Tab => ({
  id, name, resources, order: 0, pinned: false, icon: "water", createdAt: 1,
});
const job: TabInventory["projects"][number] = {
  id: "timer", name: "Irrigation", enabled: true, ownerTabId: "water", unrestricted: false, tabIds: [], trigger: "cron",
  bindings: [{ role: "supply", deviceId: "pump" }, { role: "backup", deviceId: "new" }, { role: "sensor", deviceId: "lost" }],
  lan: false, published: false, consumerIds: [], clientIds: [],
};
const inventory: TabInventory = {
  devices: [
    { id: "pump", name: "Pump", tabIds: ["water", "energy"] },
    { id: "new", name: "Battery", tabIds: ["energy"] },
    { id: "meter", name: "Meter", tabIds: ["water"] },
  ],
  projects: [
    job,
    { ...job, id: "site", name: "Weather", unrestricted: true, ownerTabId: null, lan: true, published: true,
      clientIds: ["receiver"], consumerIds: ["timer", "missing"], bindings: [] },
    { ...job, id: "cross", name: "Supply", ownerTabId: "energy", tabIds: ["water"], enabled: false },
    { ...job, id: "orphan", name: "Legacy", ownerTabId: null, tabIds: ["water"], bindings: [] },
  ],
  collections: [
    { name: "flow", generation: 4, tabIds: ["energy"] },
    { name: "archive", generation: 3, tabIds: ["water"] },
    { name: "unknown", generation: null, tabIds: ["water"] },
  ],
};

beforeEach(() => {
  vi.clearAllMocks();
  useAuthStore.setState({ ...useAuthStore.getInitialState(), user: { id: "admin", username: "user", role: "admin", groupId: null } }, true);
  useDashboardStore.setState({
    layoutRevision: 6, tabs: [
      { ...tab("system", "System"), pinned: true },
      tab("default", "Default"), tab("water", "Water", water),
      tab("energy", "Energy", { ...empty, projectIds: ["timer"], homeProjectIds: ["timer"] }),
      tab("none", "Empty", empty),
    ],
  });
});
afterEach(() => act(() => clearDashboardLayout()));

function section(name: string) {
  return within(screen.getByText(name).closest("details")!);
}

describe("Access comparison", () => {
  it("opens inside Site inventory, using its one admin read and no writes", async () => {
    vi.mocked(fetchTabInventory).mockResolvedValue(inventory);
    render(<SiteInventory />);
    fireEvent.click(screen.getByRole("button", { name: "Site inventory" }));
    fireEvent.click(await screen.findByRole("button", { name: "Compare access by tab" }));
    const panel = await screen.findByRole("region", { name: "Access comparison" });
    expect(within(panel).getByText(/changes no permissions/)).toBeVisible();
    expect(within(panel).getByRole("combobox")).toHaveValue("water");
    expect(within(panel).queryByRole("option", { name: "System" })).toBeNull();
    fireEvent.change(within(panel).getByRole("combobox"), { target: { value: "energy" } });
    expect(fetchTabInventory).toHaveBeenCalledOnce();
    expect(saveTabResources).not.toHaveBeenCalled();
    act(() => useAuthStore.setState({ accountChanged: true }));
    expect(screen.queryByRole("region", { name: "Access comparison" })).toBeNull();
  });

  it("compares server exposure to explicit selections and identifies alternate tabs", () => {
    render(<AccessComparison inventory={inventory} />);
    const added = section("Would add access through this tab (3)");
    expect(added.getByText(/Device · Battery/)).toHaveTextContent("Energy");
    expect(added.getByText(/Project · Weather/)).toBeVisible();
    expect(added.getByText(/Collection · flow/)).toBeVisible();
    const removed = section("Would remove access through this tab (4)");
    expect(removed.getByText(/Device · Pump/)).toHaveTextContent("Energy");
    expect(removed.getByText(/Collection · archive/)).toBeVisible();
    expect(screen.getByText("Collection · unknown")).toBeVisible();
    expect(section("Access retained through this tab (2)").getByText(/Device · Meter/)).toBeInTheDocument();
    expect(screen.getByText(/strongest group permission/)).toBeVisible();
  });

  it("retains owner access with or without a pane or a saved project link", () => {
    const onlyOwners = { devices: [], collections: [], projects: [
      job, { ...job, id: "switch", name: "Switch", tabIds: ["water"] },
      { ...job, id: "feed", name: "Feed", ownerTabId: "energy" },
    ] };
    useDashboardStore.setState({
      tabs: [tab("water", "Water", { ...empty, projectIds: ["timer", "feed"] }), tab("energy", "Energy")],
    });
    render(<AccessComparison inventory={onlyOwners} />);
    expect(screen.getByText("Would remove access through this tab (0)")).toBeVisible();
    const retained = section("Access retained through this tab (2)");
    expect(retained.getByText(/Project · Irrigation/)).toBeInTheDocument();
    expect(retained.getByText(/Project · Switch/)).toBeInTheDocument();
    expect(section("Would add access through this tab (1)").getByText(/Project · Feed/)).toHaveTextContent("Energy");
    expect(screen.queryByText(/Check this project/)).toBeNull();
  });

  it("checks background Logic against its owner even when its display home is elsewhere", () => {
    render(<AccessComparison inventory={inventory} />);
    const timer = within(screen.getByText("Irrigation (timer)").closest("li")!);
    expect(timer.getByText(/Owner · Water/)).toHaveTextContent("Home · Energy");
    expect(timer.getByText(/supply → Pump/)).toHaveTextContent("Could lose access");
    expect(timer.getByText(/backup → Battery/)).toHaveTextContent("Could gain access");
    expect(timer.getByText(/sensor → Unknown/)).toHaveTextContent("Missing device");
    expect(timer.getByText(/Approved event sources/)).toHaveTextContent("Weather");
    expect(screen.getByText(/Approved event consumers/)).toHaveTextContent("Missing project (missing)");
    expect(screen.getByText(/LAN grant · API published/)).toHaveTextContent("receiver");
    expect(screen.getByText(/Site-wide Logic/)).toBeVisible();
    expect(screen.getByText(/Owner missing/)).toBeVisible();
    expect(screen.getAllByText(/Check this project/)).toHaveLength(1);
    const supply = within(screen.getByText("Supply (cross)").closest("li")!);
    expect(supply.getByText(/supply → Pump/)).toHaveTextContent("Within owner’s access");
  });

  it("distinguishes defaults from an explicitly empty list and blocks a stale layout", () => {
    render(<AccessComparison inventory={inventory} />);
    const select = screen.getByRole("combobox");
    fireEvent.change(select, { target: { value: "default" } });
    expect(screen.getByText(/uses the defaults/)).toBeVisible();
    expect(screen.queryByText(/Would remove access/)).toBeNull();
    fireEvent.change(select, { target: { value: "none" } });
    expect(screen.getByText(/saved list is empty/)).toBeVisible();
    act(() => useDashboardStore.setState({ layoutConflict: true }));
    expect(screen.getByRole("alert")).toHaveTextContent("Reload");
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("keeps missing links and a replaced collection out of projected changes", () => {
    useDashboardStore.setState({
      tabs: [tab("water", "Water", { ...empty, collections: [{ name: "archive", generation: 1 }], projectIds: ["missing"], deviceIds: ["gone"] })],
      panes: [{ id: "p", tabId: "water", paneType: "automation", config: { ruleId: "deleted" }, x: 0, y: 0, w: 1, h: 1, createdAt: 1 }],
    });
    render(<AccessComparison inventory={inventory} />);
    expect(screen.getByText("Would add access through this tab (0)")).toBeVisible();
    expect(screen.getByText("Collection · archive (generation 1)")).toBeVisible();
    expect(screen.getByText("Device · gone")).toBeVisible();
    expect(screen.getByText("Project · deleted")).toBeVisible();
    expect(screen.getByText("Project · missing")).toBeVisible();
    expect(section("Would remove access through this tab (4)").queryByText(/archive/)).toBeNull();
  });
});
