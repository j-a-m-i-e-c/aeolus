// frontend/src/components/CommandPalette.test.tsx — Unit tests for command palette

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent } from "@testing-library/react";

vi.mock("../store/device-store", () => ({
  useDeviceStore: (selector: (s: { devices: Record<string, unknown> }) => unknown) =>
    selector({
      devices: {
        "light-1": { id: "light-1", name: "Bedroom Light", type: "light", integration: "hue", state: {} },
        "sensor-2": { id: "sensor-2", name: "Kitchen Temp", type: "sensor", integration: "mqtt", state: {} },
      },
    }),
}));

const mockPublishMqtt = vi.fn();
vi.mock("../lib/api-client", () => ({
  publishMqtt: (...args: unknown[]) => mockPublishMqtt(...args),
}));

vi.mock("framer-motion", () => ({
  m: {
    div: ({ children, ...props }: Record<string, unknown>) => {
      const { initial: _i, animate: _a, exit: _e, transition: _t, ...rest } = props;
      return <div {...rest}>{children as React.ReactNode}</div>;
    },
  },
  AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

import { TabViewContext } from "./tabs/tab-view";
import { CommandPalette } from "./CommandPalette";

describe("CommandPalette", () => {
  const onSelectDevice = vi.fn();

  beforeEach(() => {
    onSelectDevice.mockReset();
    mockPublishMqtt.mockReset();
    mockPublishMqtt.mockResolvedValue({ success: true, topic: "home/test" });
  });

  function openPalette() {
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
  }

  it("uses the same selected devices from touch and Ctrl+K, including an empty list", () => {
    const ref = { current: null as null | (() => void) };
    function scoped(deviceIds: string[]) {
      return <TabViewContext.Provider value={{ tabId: "water", name: "Water", resources: {
        deviceIds, projectIds: [], homeProjectIds: [], warnings: [], collections: [],
      } }}>
        <button onClick={() => ref.current?.()}>Open</button>
        <CommandPalette ref={ref} onSelectDevice={onSelectDevice} />
      </TabViewContext.Provider>;
    }
    const { rerender } = render(scoped(["sensor-2"]));
    fireEvent.click(screen.getByText("Open"));
    expect(screen.getByText("Devices in Water")).toBeInTheDocument();
    expect(screen.getByText("Kitchen Temp")).toBeInTheDocument();
    expect(screen.queryByText("Bedroom Light")).toBeNull();
    fireEvent.keyDown(screen.getByRole("combobox"), { key: "Enter" });
    expect(onSelectDevice).toHaveBeenCalledWith("sensor-2");
    rerender(scoped([]));
    openPalette();
    expect(screen.getByText(/No devices available here/)).toBeInTheDocument();
    expect(screen.queryByRole("option")).toBeNull();
  });

  it("is not visible by default", () => {
    render(<CommandPalette onSelectDevice={onSelectDevice} />);
    expect(screen.queryByPlaceholderText(/search devices/i)).not.toBeInTheDocument();
  });

  it("opens with Ctrl+K and shows the search input", () => {
    render(<CommandPalette onSelectDevice={onSelectDevice} />);
    openPalette();
    expect(screen.getByPlaceholderText(/search devices/i)).toBeInTheDocument();
  });

  it("closes with Escape", () => {
    render(<CommandPalette onSelectDevice={onSelectDevice} />);
    openPalette();
    expect(screen.getByPlaceholderText(/search devices/i)).toBeInTheDocument();
    fireEvent.keyDown(window, { key: "Escape" });
    expect(screen.queryByPlaceholderText(/search devices/i)).not.toBeInTheDocument();
  });

  it("shows all devices when query is empty", () => {
    render(<CommandPalette onSelectDevice={onSelectDevice} />);
    openPalette();
    expect(screen.getByText("Bedroom Light")).toBeInTheDocument();
    expect(screen.getByText("Kitchen Temp")).toBeInTheDocument();
  });

  it("filters devices by name", () => {
    render(<CommandPalette onSelectDevice={onSelectDevice} />);
    openPalette();
    fireEvent.change(screen.getByPlaceholderText(/search devices/i), { target: { value: "bedroom" } });
    expect(screen.getByText("Bedroom Light")).toBeInTheDocument();
    expect(screen.queryByText("Kitchen Temp")).not.toBeInTheDocument();
  });

  it("shows no results message when nothing matches", () => {
    render(<CommandPalette onSelectDevice={onSelectDevice} />);
    openPalette();
    fireEvent.change(screen.getByPlaceholderText(/search devices/i), { target: { value: "zzznomatch" } });
    expect(screen.getByText("No results")).toBeInTheDocument();
  });

  it("opens the separate MQTT tool without publishing or forwarding the query", () => {
    const openTools = vi.fn();
    render(<CommandPalette onSelectDevice={onSelectDevice} onOpenMqtt={openTools} />);
    openPalette();
    fireEvent.change(screen.getByPlaceholderText(/search devices/i), { target: { value: "home/lights" } });
    fireEvent.click(screen.getByRole("option", { name: /Open MQTT tools/ }));
    expect(openTools).toHaveBeenCalledExactlyOnceWith();
    expect(mockPublishMqtt).not.toHaveBeenCalled();
    expect(screen.queryByRole("combobox")).not.toBeInTheDocument();
  });

  it("calls onSelectDevice and closes when a device is clicked", () => {
    render(<CommandPalette onSelectDevice={onSelectDevice} />);
    openPalette();
    fireEvent.click(screen.getByText("Bedroom Light"));
    expect(onSelectDevice).toHaveBeenCalledWith("light-1");
    expect(screen.queryByPlaceholderText(/search devices/i)).not.toBeInTheDocument();
  });

  it("selects device with Enter key", () => {
    render(<CommandPalette onSelectDevice={onSelectDevice} />);
    openPalette();
    const input = screen.getByPlaceholderText(/search devices/i);
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelectDevice).toHaveBeenCalledWith("light-1");
  });

  it("navigates with arrow keys", () => {
    render(<CommandPalette onSelectDevice={onSelectDevice} />);
    openPalette();
    const input = screen.getByPlaceholderText(/search devices/i);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelectDevice).toHaveBeenCalledWith("sensor-2");
  });

  it("exposes the highlighted device while focus stays in the search field", () => {
    render(<CommandPalette onSelectDevice={onSelectDevice} />);
    openPalette();
    const input = screen.getByRole("combobox", { name: /search devices/i });
    const list = screen.getByRole("listbox");
    expect(input).toHaveAttribute("aria-controls", list.id);
    expect(input).toHaveAttribute("aria-expanded", "true");
    const checkSelection = (name: RegExp) => {
      const selected = screen.getByRole("option", { selected: true });
      expect(selected).toHaveAccessibleName(name);
      expect(input).toHaveAttribute("aria-activedescendant", selected.id);
      expect(input).toHaveFocus();
    };
    checkSelection(/Bedroom Light/);
    fireEvent.keyDown(input, { key: "ArrowDown" });
    checkSelection(/Kitchen Temp/);
    fireEvent.change(input, { target: { value: "missing" } });
    expect(screen.getByRole("status")).toHaveTextContent("No results");
    expect(input).toHaveAttribute("aria-expanded", "false");
    expect(input).not.toHaveAttribute("aria-activedescendant");
    expect(input).not.toHaveAttribute("aria-controls");
    fireEvent.change(input, { target: { value: "home/test" } });
    expect(screen.queryByRole("option")).not.toBeInTheDocument();
    expect(mockPublishMqtt).not.toHaveBeenCalled();
  });

  it("ignores a reentrant Enter while closing for a device selection", () => {
    render(<CommandPalette onSelectDevice={onSelectDevice} />);
    openPalette();
    const input = screen.getByPlaceholderText(/search devices/i);
    onSelectDevice.mockImplementationOnce(() => fireEvent.keyDown(input, { key: "Enter" }));
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelectDevice).toHaveBeenCalledTimes(1);
  });
});
