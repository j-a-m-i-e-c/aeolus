// frontend/src/components/panes/StateHistoryPane.test.tsx — device selector, history load, clear actions

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import type { PaneConfig } from "../../types/dashboard";
import type { Device } from "../../store/device-store";

const {
  deviceState,
  mockFetchHistory,
  mockClearDevice,
  mockClearAll,
} = vi.hoisted(() => ({
  deviceState: { devices: {} as Record<string, Device> },
  mockFetchHistory: vi.fn(),
  mockClearDevice: vi.fn(),
  mockClearAll: vi.fn(),
}));

vi.mock("../../store/device-store", () => ({
  useDeviceStore: (selector: (s: typeof deviceState) => unknown) => selector(deviceState),
}));

vi.mock("../../lib/api-client", () => ({
  fetchDeviceHistory: mockFetchHistory,
  clearDeviceHistory: mockClearDevice,
  clearAllDeviceHistory: mockClearAll,
}));

vi.mock("../StateHistoryChart", () => ({
  StateHistoryChart: ({ data, bounds }: { data: unknown[]; bounds?: { from: number; to: number } }) => (
    <div data-testid="history-chart" data-from={bounds?.from} data-to={bounds?.to}>points:{data.length}</div>
  ),
}));

import { StateHistoryPane } from "./StateHistoryPane";

function device(overrides: Partial<Device> = {}): Device {
  return {
    id: "d1",
    name: "Thermostat",
    type: "climate",
    integration: "mqtt",
    capabilities: [],
    lastSeen: 0,
    state: {},
    ...overrides,
  };
}

function renderPane(config: PaneConfig = {}) {
  render(<StateHistoryPane config={config} />);
}

function renderManagement() {
  render(<StateHistoryPane config={{}} manageHistory />);
}

const NOW = Date.UTC(2026, 11, 22, 13);
function windowFor(minutes: number) {
  return { from: NOW - minutes * 60_000, to: NOW, rangeLimit: 500 };
}

const first = [{ deviceId: "d1", state: { temp: 20 }, timestamp: NOW }];
const second = [1, 2].map(age => ({ deviceId: "d2", state: { humidity: 60 }, timestamp: NOW - age * 1000 }));

function heldRequest() {
  let resolve!: (value: unknown) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<unknown>((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

describe("StateHistoryPane", () => {
  beforeEach(() => {
    vi.spyOn(Date, "now").mockReturnValue(NOW);
    deviceState.devices = {};
    mockFetchHistory.mockReset().mockResolvedValue([]);
    mockClearDevice.mockReset().mockResolvedValue({ success: true, deleted: 1 });
    mockClearAll.mockReset().mockResolvedValue({ success: true, deleted: 1 });
    window.confirm = vi.fn(() => true);
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it("prompts to select a device when none is available", () => {
    renderPane();
    expect(screen.getByText("Select a device to view history")).toBeInTheDocument();
  });

  it("lists devices in the selector", async () => {
    deviceState.devices = { d1: device({ id: "d1", name: "Thermostat" }) };
    renderPane();
    expect(screen.getByRole("option", { name: "Thermostat" })).toBeInTheDocument();
    // The auto-select effect kicks off a history load; let it settle.
    await waitFor(() => expect(mockFetchHistory).toHaveBeenCalled());
  });

  it("auto-selects the first device and loads its history", async () => {
    deviceState.devices = { d1: device({ id: "d1", name: "Thermostat" }) };
    mockFetchHistory.mockResolvedValue([
      { deviceId: "d1", state: { temp: 20 }, timestamp: NOW },
    ]);
    renderPane();
    await waitFor(() => expect(mockFetchHistory).toHaveBeenCalledWith("d1", windowFor(60), expect.any(AbortSignal)));
    expect(await screen.findByTestId("history-chart")).toHaveTextContent("points:1");
  });

  it("retires an unavailable selection and resumes only when the device returns", async () => {
    const config = { deviceId: "d1" };
    const sensor = device({ id: "d2", name: "Sensor" });
    deviceState.devices = { d1: device(), d2: sensor };
    mockFetchHistory.mockResolvedValueOnce(first);
    const { rerender } = render(<StateHistoryPane config={config} />);
    await screen.findByText("points:1");
    const refresh = heldRequest();
    mockFetchHistory.mockReturnValueOnce(refresh.promise);
    fireEvent.click(screen.getByTitle("Refresh"));
    deviceState.devices = { d2: sensor };
    rerender(<StateHistoryPane config={config} />);
    await act(async () => refresh.resolve(first));
    expect(screen.queryByTestId("history-chart")).not.toBeInTheDocument();
    expect(screen.getByRole("combobox", { name: "History device" })).toHaveValue("");
    expect(screen.queryByTitle("Clear history for d1")).not.toBeInTheDocument();
    expect(screen.getByTitle("Refresh")).toBeDisabled();
    expect(mockFetchHistory).toHaveBeenCalledTimes(2);
    deviceState.devices = { d1: device(), d2: sensor };
    rerender(<StateHistoryPane config={config} />);
    await screen.findByText("points:0");
    expect(mockFetchHistory).toHaveBeenLastCalledWith("d1", windowFor(60), expect.any(AbortSignal));
  });

  it("drops the previous chart when the pane is rebound in place", async () => {
    deviceState.devices = { d1: device(), d2: device({ id: "d2", name: "Sensor" }) };
    mockFetchHistory.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const { rerender } = render(<StateHistoryPane config={{ deviceId: "d1" }} />);
    await screen.findByText("points:1");
    rerender(<StateHistoryPane config={{ deviceId: "d2", timeRange: "6h" }} />);
    expect(screen.queryByText("points:1")).not.toBeInTheDocument();
    await screen.findByText("points:2");
    expect(mockFetchHistory).toHaveBeenLastCalledWith("d2", windowFor(360), expect.any(AbortSignal));
  });

  it.each(["d2", "missing"])("honours a binding to %s arriving with the first device list", async id => {
    const { rerender } = render(<StateHistoryPane config={{}} />);
    deviceState.devices = { d1: device(), d2: device({ id: "d2", name: "Sensor" }) };
    await act(async () => rerender(<StateHistoryPane config={{ deviceId: id, timeRange: "6h" }} />));
    const available = id === "d2";
    expect(screen.getByRole("combobox", { name: "History device" })).toHaveValue(available ? id : "");
    expect(mockFetchHistory).toHaveBeenCalledTimes(available ? 1 : 0);
    if (available) expect(mockFetchHistory).toHaveBeenCalledWith("d2", windowFor(360), expect.any(AbortSignal));
  });

  it("uses the full configured 24-hour interval", async () => {
    deviceState.devices = { d1: device({ id: "d1" }) };
    renderPane({ deviceId: "d1", timeRange: "24h" } as PaneConfig);
    await waitFor(() => expect(mockFetchHistory).toHaveBeenCalledWith("d1", windowFor(1440), expect.any(AbortSignal)));
  });

  it("refetches the selected interval when the time range button changes", async () => {
    deviceState.devices = { d1: device({ id: "d1" }) };
    renderPane({ deviceId: "d1" } as PaneConfig);
    await waitFor(() => expect(mockFetchHistory).toHaveBeenCalledWith("d1", windowFor(60), expect.any(AbortSignal)));
    fireEvent.click(screen.getByText("15m"));
    await waitFor(() => expect(mockFetchHistory).toHaveBeenCalledWith("d1", windowFor(15), expect.any(AbortSignal)));
  });

  it("keeps exact boundary readings but excludes stale and future samples", async () => {
    deviceState.devices = { d1: device() };
    const { from, to } = windowFor(15);
    mockFetchHistory.mockResolvedValue([to + 1, to, from, from - 1].map(timestamp => ({ ...first[0], timestamp })));
    renderPane({ deviceId: "d1", timeRange: "15m" });
    const chart = await screen.findByText("points:2");
    expect(chart).toHaveAttribute("data-from", String(from));
    expect(chart).toHaveAttribute("data-to", String(to));
    const summary = screen.getByText(/2 retained snapshots/);
    expect([...summary.querySelectorAll("time")].map(t => t.dateTime)).toEqual(
      [from, to].map(t => new Date(t).toISOString()),
    );
  });

  it("keeps the previous axis until a refresh completes and ages offline readings out", async () => {
    deviceState.devices = { d1: device() };
    const pending = heldRequest();
    mockFetchHistory.mockResolvedValueOnce(first).mockReturnValueOnce(pending.promise);
    renderPane({ deviceId: "d1" });
    const chart = await screen.findByText("points:1");
    expect(screen.getByText(/1 retained snapshot/)).toBeVisible();
    const later = NOW + 3_600_001;
    vi.mocked(Date.now).mockReturnValue(later);
    fireEvent.click(screen.getByTitle("Refresh"));
    expect(chart).toHaveAttribute("data-to", String(NOW));
    expect(mockFetchHistory).toHaveBeenLastCalledWith("d1", { from: NOW + 1, to: later, rangeLimit: 500 }, expect.any(AbortSignal));
    await act(async () => pending.resolve([]));
    expect(chart).toHaveAttribute("data-to", String(later));
    expect(chart).toHaveTextContent("points:0");
    expect(screen.queryByText(/retained snapshot/)).not.toBeInTheDocument();
  });

  it("moves the window on each poll and ignores a superseded response for the same range", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    try {
      deviceState.devices = { d1: device() };
      const old = heldRequest();
      mockFetchHistory.mockReturnValueOnce(old.promise).mockResolvedValueOnce(first);
      renderPane({ deviceId: "d1" });
      const signal = mockFetchHistory.mock.calls[0][2];
      vi.mocked(Date.now).mockReturnValue(NOW + 30_000);
      await act(async () => vi.advanceTimersByTimeAsync(30_000));
      expect(signal.aborted).toBe(true);
      const chart = screen.getByTestId("history-chart");
      expect(chart).toHaveAttribute("data-to", String(NOW + 30_000));
      await act(async () => old.resolve([]));
      expect(chart).toHaveTextContent("points:1");
      expect(chart).toHaveAttribute("data-from", String(NOW + 30_000 - 3_600_000));
    } finally {
      vi.useRealTimers();
    }
  });

  it("bounds a dense response even from an older server and flags possible truncation", async () => {
    deviceState.devices = { d1: device() };
    mockFetchHistory.mockResolvedValue(Array.from({ length: 501 }, (_, i) => ({ ...first[0], timestamp: NOW - i * 5000 })));
    renderPane({ deviceId: "d1" });
    await screen.findByText("points:500");
    const summary = screen.getByText(/500 retained snapshots/);
    expect(summary).toHaveTextContent("Earlier snapshots may be omitted");
    expect(summary.querySelector("time")?.dateTime).toBe(new Date(NOW - 499 * 5000).toISOString());
  });

  it.each(["success", "failure"])("ignores a delayed %s from the previous device", async (outcome) => {
    deviceState.devices = { d1: device(), d2: device({ id: "d2", name: "Sensor" }) };
    const pending = heldRequest();
    mockFetchHistory.mockReturnValueOnce(pending.promise).mockResolvedValueOnce(second);
    renderPane({ deviceId: "d1" });
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "d2" } });
    await screen.findByText("points:2");

    await act(async () => {
      if (outcome === "success") pending.resolve(first);
      else pending.reject(new Error("old failure"));
    });
    expect(screen.getByText("points:2")).toBeInTheDocument();
    expect(screen.queryByText("old failure")).not.toBeInTheDocument();
  });

  it("resets the chart on range changes and ignores an older refresh while loading", async () => {
    deviceState.devices = { d1: device() };
    const refresh = heldRequest();
    const latest = heldRequest();
    mockFetchHistory.mockResolvedValueOnce(first)
      .mockReturnValueOnce(refresh.promise).mockReturnValueOnce(latest.promise);
    renderPane({ deviceId: "d1" });
    await screen.findByText("points:1");
    fireEvent.click(screen.getByTitle("Refresh"));
    expect(screen.getByText("points:1")).toBeInTheDocument();
    fireEvent.click(screen.getByText("15m"));
    expect(screen.getByText("points:0")).toBeInTheDocument();
    expect(screen.queryByTitle(/Clear history for/)).not.toBeInTheDocument();

    expect(mockFetchHistory.mock.calls[1][2].aborted).toBe(true);
    await act(async () => refresh.resolve(first));
    expect(screen.getByTitle("Refresh")).toBeDisabled();
    expect(screen.getByText("points:0")).toBeInTheDocument();
    await act(async () => latest.resolve(first));
    expect(screen.getByText("points:1")).toBeInTheDocument();
    expect(screen.getByTitle("Refresh")).toBeEnabled();
  });

  it.each(["success", "failure"])("keeps another device visible after a late clear %s", async (outcome) => {
    deviceState.devices = { d1: device(), d2: device({ id: "d2", name: "Sensor" }) };
    const pending = heldRequest();
    mockFetchHistory.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    mockClearDevice.mockReturnValueOnce(pending.promise);
    renderManagement();
    fireEvent.click(await screen.findByTitle("Clear history for Thermostat"));
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "d2" } });
    await screen.findByText("points:2");
    await act(async () => {
      if (outcome === "success") pending.resolve({ success: true, deleted: 1 });
      else pending.reject(new Error("old clear failure"));
    });
    expect(screen.getByText("points:2")).toBeInTheDocument();
    expect(screen.queryByText("old clear failure")).not.toBeInTheDocument();
  });

  it("keeps a newer range visible if an earlier clear fails", async () => {
    deviceState.devices = { d1: device() };
    const pending = heldRequest();
    mockFetchHistory.mockResolvedValueOnce(first).mockResolvedValueOnce([...first, ...first]);
    mockClearDevice.mockReturnValueOnce(pending.promise);
    renderManagement();
    fireEvent.click(await screen.findByTitle("Clear history for Thermostat"));
    fireEvent.click(screen.getByText("15m"));
    await screen.findByText("points:2");
    await act(async () => pending.reject(new Error("old clear failure")));
    expect(screen.getByText("points:2")).toBeInTheDocument();
  });

  it.each(["device", "all"])("discards a refresh started before clearing %s history", async (scope) => {
    deviceState.devices = { d1: device() };
    const pending = heldRequest();
    mockFetchHistory.mockResolvedValueOnce(first).mockReturnValueOnce(pending.promise);
    renderManagement();
    await screen.findByText("points:1");
    fireEvent.click(screen.getByTitle("Refresh"));
    fireEvent.click(scope === "device" ? screen.getByTitle("Clear history for Thermostat") : screen.getByRole("button", { name: "Clear history for all devices" }));
    await screen.findByText("points:0");
    await act(async () => pending.resolve(first));
    expect(screen.getByText("points:0")).toBeInTheDocument();
    expect(screen.getByTitle("Refresh")).toBeEnabled();
  });

  it("shows an error message when history loading fails", async () => {
    deviceState.devices = { d1: device({ id: "d1" }) };
    mockFetchHistory.mockRejectedValueOnce(new Error("fetch failed"));
    renderPane({ deviceId: "d1" } as PaneConfig);
    expect(await screen.findByText("fetch failed")).toBeInTheDocument();
  });

  it("never exposes installation controls through a saved pane configuration", async () => {
    deviceState.devices = { d1: device() };
    mockFetchHistory.mockResolvedValue(first);
    renderPane({ deviceId: "d1", manageHistory: true });
    await screen.findByText("points:1");
    expect(screen.getByTitle("Refresh")).toBeEnabled();
    expect(screen.queryByTitle(/Clear history/)).toBeNull();
    expect(screen.queryByRole("button", { name: /Clear/i })).toBeNull();
  });

  it("keeps the snapshots if the admin cancels either site-wide clear", async () => {
    window.confirm = vi.fn(() => false);
    deviceState.devices = { d1: device() };
    mockFetchHistory.mockResolvedValue(first);
    renderManagement();
    fireEvent.click(await screen.findByTitle("Clear history for Thermostat"));
    fireEvent.click(screen.getByRole("button", { name: "Clear history for all devices" }));
    expect(window.confirm).toHaveBeenCalledTimes(2);
    expect(mockClearDevice).not.toHaveBeenCalled();
    expect(mockClearAll).not.toHaveBeenCalled();
    expect(screen.getByText("points:1")).toBeVisible();
  });

  it("clears the selected device's history after confirmation", async () => {
    deviceState.devices = { d1: device({ id: "d1", name: "Thermostat" }) };
    mockFetchHistory.mockResolvedValue([
      { deviceId: "d1", state: { temp: 20 }, timestamp: NOW },
    ]);
    renderManagement();
    const clearBtn = await screen.findByTitle(/Clear history for/i);
    fireEvent.click(clearBtn);
    expect(window.confirm).toHaveBeenCalledWith(expect.stringMatching(/Thermostat \(d1\).*all tabs.*cannot be undone/i));
    await waitFor(() => expect(mockClearDevice).toHaveBeenCalledWith("d1"));
  });

  it("shows a failed site-wide clear even with no registered devices and never retries it", async () => {
    mockClearAll.mockRejectedValueOnce(new Error("network disconnected"));
    renderManagement();
    fireEvent.click(screen.getByRole("button", { name: "Clear history for all devices" }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not confirm.*network disconnected/i);
    expect(mockClearAll).toHaveBeenCalledTimes(1);
  });

  it("clears all history after confirmation", async () => {
    deviceState.devices = { d1: device({ id: "d1" }) };
    renderManagement();
    fireEvent.click(screen.getByRole("button", { name: "Clear history for all devices" }));
    expect(window.confirm).toHaveBeenCalledWith(expect.stringMatching(/all devices.*all tabs.*cannot be undone/i));
    await waitFor(() => expect(mockClearAll).toHaveBeenCalled());
  });
});
