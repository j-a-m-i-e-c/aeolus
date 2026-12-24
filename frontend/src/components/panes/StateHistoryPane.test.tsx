// frontend/src/components/panes/StateHistoryPane.test.tsx — device selector, history load, clear actions

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import type { PaneConfig } from "../../types/dashboard";

const {
  deviceState,
  mockFetchHistory,
  mockClearDevice,
  mockClearAll,
} = vi.hoisted(() => ({
  deviceState: {} as any,
  mockFetchHistory: vi.fn(),
  mockClearDevice: vi.fn(),
  mockClearAll: vi.fn(),
}));

vi.mock("../../store/device-store", () => ({
  useDeviceStore: (selector: (s: any) => unknown) => selector(deviceState),
}));

vi.mock("../../lib/api-client", () => ({
  fetchDeviceHistory: mockFetchHistory,
  clearDeviceHistory: mockClearDevice,
  clearAllDeviceHistory: mockClearAll,
}));

vi.mock("../StateHistoryChart", () => ({
  StateHistoryChart: ({ data }: { data: unknown[] }) => (
    <div data-testid="history-chart">points:{data.length}</div>
  ),
}));

import { StateHistoryPane } from "./StateHistoryPane";

function device(overrides: Record<string, unknown> = {}) {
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

const first = [{ deviceId: "d1", state: { temp: 20 }, timestamp: 1 }];
const second = [1, 2].map(timestamp => ({ deviceId: "d2", state: { humidity: 60 }, timestamp }));

function heldRequest() {
  let resolve!: (value: unknown) => void;
  let reject!: (reason: Error) => void;
  const promise = new Promise<unknown>((accept, fail) => { resolve = accept; reject = fail; });
  return { promise, resolve, reject };
}

describe("StateHistoryPane", () => {
  beforeEach(() => {
    Object.assign(deviceState, { devices: {} });
    mockFetchHistory.mockReset().mockResolvedValue([]);
    mockClearDevice.mockReset().mockResolvedValue({ success: true, deleted: 1 });
    mockClearAll.mockReset().mockResolvedValue({ success: true, deleted: 1 });
    window.confirm = vi.fn(() => true);
  });

  afterEach(() => {
    vi.clearAllMocks();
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
      { deviceId: "d1", state: { temp: 20 }, timestamp: 1 },
    ]);
    renderPane();
    await waitFor(() => expect(mockFetchHistory).toHaveBeenCalledWith("d1", 60, expect.any(AbortSignal)));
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
    expect(mockFetchHistory).toHaveBeenLastCalledWith("d1", 60, expect.any(AbortSignal));
  });

  it("drops the previous chart when the pane is rebound in place", async () => {
    deviceState.devices = { d1: device(), d2: device({ id: "d2", name: "Sensor" }) };
    mockFetchHistory.mockResolvedValueOnce(first).mockResolvedValueOnce(second);
    const { rerender } = render(<StateHistoryPane config={{ deviceId: "d1" }} />);
    await screen.findByText("points:1");
    rerender(<StateHistoryPane config={{ deviceId: "d2", timeRange: "6h" }} />);
    expect(screen.queryByText("points:1")).not.toBeInTheDocument();
    await screen.findByText("points:2");
    expect(mockFetchHistory).toHaveBeenLastCalledWith("d2", 100, expect.any(AbortSignal));
  });

  it.each(["d2", "missing"])("honours a binding to %s arriving with the first device list", async id => {
    const { rerender } = render(<StateHistoryPane config={{}} />);
    deviceState.devices = { d1: device(), d2: device({ id: "d2", name: "Sensor" }) };
    await act(async () => rerender(<StateHistoryPane config={{ deviceId: id, timeRange: "6h" }} />));
    const available = id === "d2";
    expect(screen.getByRole("combobox", { name: "History device" })).toHaveValue(available ? id : "");
    expect(mockFetchHistory).toHaveBeenCalledTimes(available ? 1 : 0);
    if (available) expect(mockFetchHistory).toHaveBeenCalledWith("d2", 100, expect.any(AbortSignal));
  });

  it("uses the configured time range to choose the fetch limit", async () => {
    deviceState.devices = { d1: device({ id: "d1" }) };
    renderPane({ deviceId: "d1", timeRange: "24h" } as PaneConfig);
    await waitFor(() => expect(mockFetchHistory).toHaveBeenCalledWith("d1", 200, expect.any(AbortSignal)));
  });

  it("refetches with a new limit when the time range button changes", async () => {
    deviceState.devices = { d1: device({ id: "d1" }) };
    renderPane({ deviceId: "d1" } as PaneConfig);
    await waitFor(() => expect(mockFetchHistory).toHaveBeenCalledWith("d1", 60, expect.any(AbortSignal)));
    fireEvent.click(screen.getByText("15m"));
    await waitFor(() => expect(mockFetchHistory).toHaveBeenCalledWith("d1", 30, expect.any(AbortSignal)));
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
    renderPane({ deviceId: "d1" });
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
    renderPane({ deviceId: "d1" });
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
    renderPane({ deviceId: "d1" });
    await screen.findByText("points:1");
    fireEvent.click(screen.getByTitle("Refresh"));
    fireEvent.click(scope === "device" ? screen.getByTitle("Clear history for Thermostat") : screen.getByText("Clear All"));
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

  it("clears the selected device's history after confirmation", async () => {
    deviceState.devices = { d1: device({ id: "d1", name: "Thermostat" }) };
    mockFetchHistory.mockResolvedValue([
      { deviceId: "d1", state: { temp: 20 }, timestamp: 1 },
    ]);
    renderPane({ deviceId: "d1" } as PaneConfig);
    const clearBtn = await screen.findByTitle(/Clear history for/i);
    fireEvent.click(clearBtn);
    expect(window.confirm).toHaveBeenCalled();
    await waitFor(() => expect(mockClearDevice).toHaveBeenCalledWith("d1"));
  });

  it("clears all history after confirmation", async () => {
    deviceState.devices = { d1: device({ id: "d1" }) };
    renderPane({ deviceId: "d1" } as PaneConfig);
    fireEvent.click(screen.getByText("Clear All"));
    expect(window.confirm).toHaveBeenCalled();
    await waitFor(() => expect(mockClearAll).toHaveBeenCalled());
  });
});
