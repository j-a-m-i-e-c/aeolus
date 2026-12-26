// frontend/src/components/CommandPalette.test.tsx — Unit tests for command palette

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";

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

  it("shows a publish option when query contains a slash", () => {
    render(<CommandPalette onSelectDevice={onSelectDevice} />);
    openPalette();
    fireEvent.change(screen.getByPlaceholderText(/search devices/i), { target: { value: "home/lights" } });
    expect(screen.getByText("Publish to home/lights")).toBeInTheDocument();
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
    checkSelection(/Publish to home/);
    expect(mockPublishMqtt).not.toHaveBeenCalled();
  });

  it("publishes MQTT message when publish option is selected", async () => {
    vi.spyOn(window, "prompt").mockReturnValue("test-payload");
    render(<CommandPalette onSelectDevice={onSelectDevice} />);
    openPalette();
    fireEvent.change(screen.getByPlaceholderText(/search devices/i), { target: { value: "home/test" } });
    fireEvent.click(screen.getByText("Publish to home/test"));
    await waitFor(() => expect(mockPublishMqtt).toHaveBeenCalledWith("home/test", "test-payload"));
    vi.restoreAllMocks();
  });

  it("keeps a reopened search when a previous publish settles and blocks duplicate prompts", async () => {
    const prompt = vi.spyOn(window, "prompt").mockReturnValue("payload");
    let finish!: () => void;
    mockPublishMqtt.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({ success: true, topic: "home/test" }); }));
    render(<CommandPalette onSelectDevice={onSelectDevice} />);
    openPalette();
    const input = screen.getByPlaceholderText(/search devices/i);
    fireEvent.change(input, { target: { value: "home/test" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Enter", repeat: true });
    fireEvent.click(screen.getByText("Publish to home/test"));
    fireEvent.keyDown(window, { key: "Escape" });
    openPalette();
    fireEvent.change(screen.getByPlaceholderText(/search devices/i), { target: { value: "Bedroom" } });
    await act(async () => finish());
    expect(mockPublishMqtt).toHaveBeenCalledTimes(1);
    expect(prompt).toHaveBeenCalledTimes(1);
    expect(screen.getByPlaceholderText(/search devices/i)).toHaveValue("Bedroom");
    prompt.mockRestore();
  });

  it("does not treat an invalid receipt as success or discard the query", async () => {
    const prompt = vi.spyOn(window, "prompt").mockReturnValue("private");
    mockPublishMqtt.mockResolvedValueOnce({ success: false });
    render(<CommandPalette onSelectDevice={onSelectDevice} />);
    openPalette();
    const input = screen.getByPlaceholderText(/search devices/i);
    fireEvent.change(input, { target: { value: "home/test" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not confirm/i);
    expect(input).toHaveValue("home/test");
    expect(mockPublishMqtt).toHaveBeenCalledTimes(1);
    prompt.mockRestore();
  });

  it("handles rejection without displaying the payload and releases the control for a deliberate retry", async () => {
    const prompt = vi.spyOn(window, "prompt").mockReturnValue("private");
    mockPublishMqtt.mockRejectedValueOnce(new Error("private"));
    render(<CommandPalette onSelectDevice={onSelectDevice} />);
    openPalette();
    const input = screen.getByPlaceholderText(/search devices/i);
    fireEvent.change(input, { target: { value: "home/test" } });
    fireEvent.keyDown(input, { key: "Enter", repeat: true });
    fireEvent.keyDown(input, { key: "Enter", isComposing: true });
    expect(prompt).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("option", { name: /Publish to home/ }));
    expect(await screen.findByRole("alert")).not.toHaveTextContent("private");
    expect(mockPublishMqtt).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByRole("option", { name: /Publish to home/ }));
    await waitFor(() => expect(screen.queryByPlaceholderText(/search devices/i)).not.toBeInTheDocument());
    expect(mockPublishMqtt).toHaveBeenCalledTimes(2);
    prompt.mockRestore();
  });

  it("ignores a reentrant Enter while closing for a device selection", () => {
    render(<CommandPalette onSelectDevice={onSelectDevice} />);
    openPalette();
    const input = screen.getByPlaceholderText(/search devices/i);
    onSelectDevice.mockImplementationOnce(() => fireEvent.keyDown(input, { key: "Enter" }));
    fireEvent.keyDown(input, { key: "Enter" });
    expect(onSelectDevice).toHaveBeenCalledTimes(1);
  });

  it("does not publish when prompt is cancelled", async () => {
    vi.spyOn(window, "prompt").mockReturnValue(null);
    render(<CommandPalette onSelectDevice={onSelectDevice} />);
    openPalette();
    fireEvent.change(screen.getByPlaceholderText(/search devices/i), { target: { value: "home/test" } });
    fireEvent.click(screen.getByText("Publish to home/test"));
    expect(mockPublishMqtt).not.toHaveBeenCalled();
    vi.restoreAllMocks();
  });
});
