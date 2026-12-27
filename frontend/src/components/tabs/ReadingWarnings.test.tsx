import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { fetchTabInventory, saveTabResources, type TabResourcesConfig } from "../../lib/tab-resources";
import { useAuthStore } from "../../store/auth-store";
import { clearDashboardLayout, useDashboardStore } from "../../store/dashboard-store";
import { useDeviceStore, type Device } from "../../store/device-store";
import { ReadingWarnings } from "./ReadingWarnings";
import { TabResources } from "./TabResources";
import { TabViewContext } from "./tab-view";

vi.mock("../../lib/tab-resources", () => ({ fetchTabInventory: vi.fn(), saveTabResources: vi.fn() }));

const minute = 60_000;
const levelTime = Date.UTC(2026, 11, 27, 10, 0);
const batteryTime = levelTime + 10 * minute;
const now = batteryTime + minute;
const tank: Device = {
  id: "tank", name: "Header tank", type: "sensor", capabilities: [], integration: "mqtt",
  lastSeen: batteryTime, lastReportAt: batteryTime, reportTimeoutSeconds: 120,
  state: { level: 75, battery: 12 },
  stateProvenance: {
    level: { origin: "mqtt", receivedAt: levelTime },
    battery: { origin: "mqtt", receivedAt: batteryTime },
  },
};
const warning = (seconds: number, field = "level") => ({ deviceId: "tank", field, seconds });
const water: TabResourcesConfig = { deviceIds: ["tank"], projectIds: [], homeProjectIds: [], collections: [], warnings: [] };

function view(resources?: TabResourcesConfig, tabId = "water") {
  return <TabViewContext.Provider value={{ tabId, name: tabId, resources }}><ReadingWarnings /></TabViewContext.Provider>;
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const show = () => fireEvent.click(button(/Readings/));
const status = () => screen.getByRole("status");

beforeEach(() => {
  vi.resetAllMocks();
  useDeviceStore.setState({
    devices: { tank, other: { ...tank, id: "other", name: "Garden" } }, wsConnected: true, snapshotReady: true,
  });
  useAuthStore.setState({ ...useAuthStore.getInitialState(), session: Symbol(), user: { id: "u", username: "u", role: "user", groupId: null } }, true);
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  clearDashboardLayout();
});

describe("Reading ages", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(now);
  });

  it("keeps 10:00 level separate from 10:10 battery at 10:11 and applies only the active tab’s limit", () => {
    const { rerender } = render(view({ ...water, warnings: [warning(120), warning(120, "battery")] }));
    expect(status()).toHaveTextContent("1 overdue");
    show();
    expect(screen.getByText("level · 75").parentElement).toHaveTextContent(/Received 11m ago.*Overdue · Limit 2m/);
    expect(screen.getByText("battery · 12").parentElement).toHaveTextContent(/Received 1m ago.*Limit 2m/);
    expect(screen.queryByText(/Garden/)).toBeNull();
    rerender(view({ ...water, warnings: [warning(1800)] }, "overview"));
    expect(status()).toBeEmptyDOMElement();
    expect(button(/Readings/)).toHaveAttribute("aria-expanded", "false");
    show();
    expect(screen.getByText("level · 75").parentElement).toHaveTextContent(/Received 11m ago.*Limit 30m/);
    expect(screen.queryByText(/Overdue/)).toBeNull();
    expect(useDeviceStore.getState().devices.tank).toBe(tank);
    expect(fetchTabInventory).not.toHaveBeenCalled();
    expect(saveTabResources).not.toHaveBeenCalled();
  });

  it("shows ages without warnings by default and never falls back to a site-wide list", () => {
    const { rerender, container } = render(<ReadingWarnings />);
    expect(container).toBeEmptyDOMElement();
    rerender(view());
    expect(container).toBeEmptyDOMElement();
    rerender(view({ ...water, deviceIds: [] }));
    expect(container).toBeEmptyDOMElement();
    rerender(view(water));
    expect(vi.getTimerCount()).toBe(0);
    show();
    expect(screen.getByText("Received 11m ago · sample time unknown")).toBeVisible();
    expect(screen.queryByText(/Limit/)).toBeNull();
    show();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("advances while collapsed, marks disconnected data and stops on a tab change", () => {
    const { rerender } = render(view({ ...water, warnings: [warning(61, "battery")] }));
    expect(status()).toBeEmptyDOMElement();
    act(() => { vi.advanceTimersByTime(1000); });
    expect(status()).toHaveTextContent("1 overdue");
    act(() => useDeviceStore.getState().setWsConnected(false));
    expect(status()).toHaveTextContent("Updates paused");
    show();
    expect(screen.getByText(/Overdue · Limit 61s/)).toBeVisible();
    rerender(view(undefined, "empty"));
    expect(vi.getTimerCount()).toBe(0);
  });

  it("preserves unknown ages for replays, command previews, derived, missing and legacy fields", () => {
    const state = { level: 75, battery: 12, power: 0, legacy: false, missing: null, skew: 42, object: {}, title: "x".repeat(121) };
    useDeviceStore.setState({ devices: { tank: { ...tank, state, stateProvenance: {
      level: { origin: "retained", receivedAt: now },
      battery: { origin: "optimistic", receivedAt: now },
      power: { origin: "derived", receivedAt: now },
      skew: { origin: "mqtt", receivedAt: now + minute },
    } } } });
    render(view({ ...water, warnings: Object.keys(state).map(field => warning(120, field)) }));
    expect(status()).toHaveTextContent("8 cannot be checked");
    show();
    expect(screen.getByText(/Retained MQTT replay/)).toBeVisible();
    expect(screen.getByText(/Command preview · unconfirmed/)).toBeVisible();
    expect(screen.getByText(/Derived value/)).toBeVisible();
    expect(screen.getByText("legacy · false").parentElement).toHaveTextContent("Age unknown");
    expect(screen.getByText("Reading unavailable")).toBeVisible();
    expect(screen.getByText("object · Structured value")).toBeVisible();
    expect(screen.getByText(/title · x+…/)).toBeVisible();
    expect(screen.queryByText(/ago/)).toBeNull();
  });

  it("never renews a retained or previewed field on a later update", () => {
    render(view({ ...water, warnings: [warning(120)] }));
    for (const origin of ["retained", "optimistic"] as const) {
      act(() => useDeviceStore.getState().updateDevice("tank", { level: 75 }, {
        stateProvenance: { level: { origin, receivedAt: now } }, lastReportAt: batteryTime,
      }));
      expect(status()).toHaveTextContent("1 cannot be checked");
    }
    act(() => useDeviceStore.getState().updateDevice("tank", { level: 74 }, {
      stateProvenance: { level: { origin: "mqtt", receivedAt: now } }, lastReportAt: now,
    }));
    expect(status()).toBeEmptyDOMElement();
  });

  it("uses Remote sample time before fetch time and never presents lastKnown as a current reading", () => {
    function remote(sourceAt?: number, data: unknown = { level: 76 }) {
      useDeviceStore.setState({ devices: { tank: {
        ...tank, integration: "aeolus-remote",
        state: { data, sourceTime: sourceAt, fetchedAt: batteryTime, stale: false, staleAfterMs: 3600000, lastKnown: "withdrawn" },
        stateProvenance: { data: { origin: "connector", receivedAt: batteryTime, sourceAt } },
      } } });
    }
    remote(levelTime);
    render(view({ ...water, warnings: [warning(120, "data")] }));
    expect(status()).toHaveTextContent("1 overdue");
    show();
    expect(screen.getByText("Sampled 11m ago · Fetched 1m ago")).toBeVisible();
    expect(screen.queryByText(/withdrawn|lastKnown/)).toBeNull();
    act(() => remote());
    expect(screen.getByText("Fetched 1m ago · sample time unknown")).toBeVisible();
    act(() => remote(now));
    expect(screen.getByText(/check source clock/)).toBeVisible();
    expect(status()).toHaveTextContent("1 cannot be checked");
    act(() => remote(undefined, null));
    expect(screen.getByText("Reading unavailable")).toBeVisible();
    expect(screen.queryByText("76")).toBeNull();
  });

  it("handles missing fields and disappearing devices without leaking unlinked names or values", () => {
    useDeviceStore.setState({ devices: { tank: { ...tank, state: {}, stateProvenance: undefined } } });
    const { rerender } = render(view(water));
    show();
    expect(screen.getByText("No readings yet")).toBeVisible();
    rerender(view({ ...water, warnings: [warning(120), { deviceId: "other", field: "hidden", seconds: 1 }] }));
    expect(screen.getByText("Reading unavailable")).toBeVisible();
    act(() => useDeviceStore.getState().removeDevice("tank"));
    expect(screen.getByText(/linked devices are unavailable/)).toBeVisible();
    expect(screen.queryByText(/Header tank|hidden/)).toBeNull();
    expect(status()).toHaveTextContent("1 cannot be checked");
  });
});

async function edit(resources = water) {
  useAuthStore.setState({ user: { id: "a", username: "a", role: "admin", groupId: null } });
  useDashboardStore.setState({
    tabs: [{ id: "water", name: "Water", icon: "water", order: 0, pinned: false, createdAt: 1, resources }],
    layoutRevision: 12, handleRemoteLayoutRevision: vi.fn(),
  });
  vi.mocked(fetchTabInventory).mockResolvedValue({
    devices: [{ id: "tank", name: "Header tank", tabIds: [] }, { id: "other", name: "Garden", tabIds: [] }],
    projects: [], collections: [],
  });
  vi.mocked(saveTabResources).mockResolvedValue({ revision: 13 });
  render(<TabResources tabId="water" />);
  fireEvent.click(button("Tab resources"));
  return screen.findByRole("combobox", { name: "Reading to watch" });
}

describe("Editing reading warnings", () => {
  it("stages an optional limit for one linked field and saves it only with the tab", async () => {
    const picker = await edit();
    expect(screen.queryByRole("option", { name: /Garden/ })).toBeNull();
    expect(button("Add warning")).toBeDisabled();
    const level = screen.getByRole<HTMLOptionElement>("option", { name: /level/ });
    fireEvent.change(picker, { target: { value: level.value } });
    fireEvent.click(button("Add warning"));
    expect(picker).toHaveFocus();
    expect(screen.queryByRole("option", { name: /level/ })).toBeNull();
    const duration = screen.getByRole("spinbutton", { name: /level.*warn after/ });
    expect(duration).toHaveValue(2);
    fireEvent.change(duration, { target: { value: "" } });
    expect(screen.getByRole("alert")).toHaveTextContent(/whole seconds/);
    expect(button("Save resources")).toBeDisabled();
    fireEvent.change(duration, { target: { value: "30" } });
    expect(saveTabResources).not.toHaveBeenCalled();
    fireEvent.click(button("Save resources"));
    await waitFor(() => expect(saveTabResources).toHaveBeenCalledWith("water", { ...water, warnings: [warning(1800)] }, 12));
  });

  it("edits exact seconds and removes only the requested warning", async () => {
    await edit({ ...water, warnings: [warning(120), warning(75, "battery")] });
    expect(screen.getByText("No more readings available")).toBeInTheDocument();
    const units = screen.getByRole("combobox", { name: /Time unit.*level/ });
    expect(units).toHaveValue("60");
    fireEvent.change(units, { target: { value: "1" } });
    const duration = screen.getByRole("spinbutton", { name: /level/ });
    fireEvent.change(duration, { target: { value: "2.5" } });
    expect(button("Save resources")).toBeDisabled();
    fireEvent.change(duration, { target: { value: "31536001" } });
    expect(button("Save resources")).toBeDisabled();
    fireEvent.change(duration, { target: { value: "75" } });
    fireEvent.click(button(/Remove warning.*battery/));
    expect(screen.getByRole("option", { name: /battery/ })).toBeInTheDocument();
    fireEvent.click(button("Save resources"));
    await waitFor(() => expect(saveTabResources).toHaveBeenCalledWith("water", { ...water, warnings: [warning(75)] }, 12));
  });

  it("preserves a configured warning when a field is unavailable and warns before deselection", async () => {
    useDeviceStore.setState({ devices: {} });
    await edit({ ...water, warnings: [warning(120)] });
    const check = screen.getByRole("checkbox", { name: /Header tank/ });
    fireEvent.click(check);
    expect(screen.getByRole("alert")).toHaveTextContent(/removes 1 reading warning/);
    fireEvent.click(check);
    expect(screen.getByRole("spinbutton")).toHaveValue(2);
    fireEvent.click(button("Save resources"));
    await waitFor(() => expect(saveTabResources).toHaveBeenCalledWith("water", { ...water, warnings: [warning(120)] }, 12));
  });
});
