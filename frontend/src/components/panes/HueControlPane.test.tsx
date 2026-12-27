// frontend/src/components/panes/HueControlPane.test.tsx — Hue light cards, toggle, color, rename, delete

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, fireEvent, waitFor } from "@testing-library/react";
import type { PaneConfig } from "../../types/dashboard";
import type { MotionProps } from "framer-motion";
import type { Device } from "../../store/device-store";
import type { AuthUser } from "../../store/auth-store";

// Discovery can omit capabilities for an on/off-only light.
type HueLight = Omit<Device, "capabilities"> & { capabilities?: Device["capabilities"] };

const { deviceState, useDeviceStoreMock, authState, useAuthStoreMock, mockSendAction, mockFetchConnectors } = vi.hoisted(
  () => {
    const state = {
      devices: {} as Record<string, HueLight>,
      updateDevice: vi.fn(),
      removeDevice: vi.fn(),
      setDevices: vi.fn(),
    };
    const store = Object.assign((selector: (s: typeof state) => unknown) => selector(state), {
      getState: () => state,
      subscribe: () => () => {},
    });
    const auth: { user: Pick<AuthUser, "role"> } = { user: { role: "admin" } };
    const authStore = Object.assign((selector: (s: typeof auth) => unknown) => selector(auth), {
      getState: () => auth,
    });
    return {
      deviceState: state,
      useDeviceStoreMock: store,
      authState: auth,
      useAuthStoreMock: authStore,
      mockSendAction: vi.fn(),
      mockFetchConnectors: vi.fn(),
    };
  },
);

vi.mock("../../store/device-store", () => ({
  useDeviceStore: useDeviceStoreMock,
}));

vi.mock("../../store/auth-store", () => ({
  useAuthStore: useAuthStoreMock,
}));

vi.mock("../../lib/api-client", () => ({
  sendAction: mockSendAction,
  fetchEnabledConnectors: mockFetchConnectors,
}));

// Isolate the pane from its Hue sub-widgets.
vi.mock("./hue/ColorTempSlider", () => ({
  ColorTempSlider: () => <div data-testid="color-temp-slider" />,
}));
vi.mock("./hue/SearchLightsButton", () => ({
  SearchLightsButton: () => <div data-testid="search-lights" />,
}));
vi.mock("./hue/FirmwareUpdateBanner", () => ({
  FirmwareUpdateBanner: () => <div data-testid="firmware-banner" />,
}));

vi.mock("framer-motion", () => ({
  AnimatePresence: ({ children }: { children: React.ReactNode }) => children,
  m: new Proxy(
    {},
    {
      get: () =>
        function MotionEl({
          children,
          initial: _i,
          animate: _a,
          exit: _e,
          transition: _t,
          ...rest
        }: React.HTMLAttributes<HTMLDivElement> & MotionProps) {
          return <div {...rest}>{children}</div>;
        },
    },
  ),
}));

import { HueControlPane } from "./HueControlPane";
import HueBridgeLights from "./hue/HueBridgeLights";

function hueLight(overrides: Partial<HueLight> = {}): HueLight {
  return {
    id: "hue-1",
    name: "Lamp",
    type: "light",
    integration: "hue",
    capabilities: ["brightness"],
    lastSeen: 0,
    state: { on: false, brightness: 200 },
    ...overrides,
  };
}

function renderPane() {
  render(<HueControlPane config={{} as PaneConfig} />);
}

describe("HueControlPane", () => {
  beforeEach(() => {
    deviceState.devices = {};
    authState.user = { role: "admin" };
    mockSendAction.mockReset();
    mockFetchConnectors.mockResolvedValue([]);
  });

  afterEach(() => {
    vi.clearAllMocks();
  });

  it("shows an empty state when there are no Hue lights", () => {
    renderPane();
    expect(screen.getByText("No Hue lights found.")).toBeInTheDocument();
  });

  it("renders a light card with name and a brightness slider", () => {
    deviceState.devices = { "hue-1": hueLight({ name: "Lamp" }) };
    renderPane();
    expect(screen.getByText("Lamp")).toBeInTheDocument();
    expect(screen.getByText("Turn On")).toBeInTheDocument();
    expect(screen.getByRole("slider")).toBeInTheDocument();
  });

  it("keeps the model and manufacturer visible in the light pane", () => {
    deviceState.devices = { "hue-1": hueLight({ state: { manufacturer: "Example", modelId: "A42" } }) };
    renderPane();
    expect(screen.getByText("Example · A42")).toBeInTheDocument();
  });

  it("only manages lights from this bridge when several are enabled", () => {
    deviceState.devices = {
      a: hueLight({ id: "a", name: "Office", connectorInstanceId: "bridge" }),
      b: hueLight({ id: "b", name: "Outside", connectorInstanceId: "other" }),
      c: hueLight({ id: "c", name: "Unknown" }),
    };
    render(<HueBridgeLights connectorId="bridge" includeLegacy={false} health={{}} />);
    expect(screen.getByText("Office")).toBeInTheDocument();
    expect(screen.queryByText("Outside")).toBeNull();
    expect(screen.queryByText("Unknown")).toBeNull();
    expect(screen.getAllByTitle("Remove from bridge")).toHaveLength(1);
  });

  it("offers only on/off when discovery reports no light capabilities", () => {
    deviceState.devices = { "hue-1": hueLight({ capabilities: undefined, state: { on: true } }) };
    renderPane();
    expect(screen.getByText("On/Off")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Turn Off" })).toBeEnabled();
    expect(screen.queryByRole("slider")).not.toBeInTheDocument();
    expect(screen.queryByText("Colour")).not.toBeInTheDocument();
    expect(screen.queryByTestId("color-temp-slider")).not.toBeInTheDocument();
  });

  it.each(["touchCancel", "blur"] as const)("discards brightness on %s before a later release", cancel => {
    deviceState.devices = { "hue-1": hueLight({ state: { on: true, brightness: 42 } }) };
    renderPane();
    const slider = screen.getByRole("slider", { name: "Brightness" });
    fireEvent.change(slider, { target: { value: "78" } });
    expect(screen.getByText("78%")).toBeInTheDocument();
    fireEvent[cancel](slider);
    fireEvent.mouseUp(slider);
    expect(screen.getByText("42%")).toBeInTheDocument();
    expect(mockSendAction).not.toHaveBeenCalled();
  });

  it("cancels a blank rename and a bridge removal without sending either", () => {
    deviceState.devices = { "hue-1": hueLight({ state: { manufacturer: "Example", modelId: "A42" } }) };
    render(<HueBridgeLights connectorId="bridge" includeLegacy health={{}} />);
    fireEvent.click(screen.getByTitle("Rename"));
    const input = screen.getByDisplayValue("Lamp");
    fireEvent.change(input, { target: { value: " " } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(input).toBeInTheDocument();
    fireEvent.keyDown(input, { key: "Escape" });
    expect(screen.queryByRole("textbox")).toBeNull();
    fireEvent.click(screen.getByTitle("Remove from bridge"));
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("button", { name: "Remove" })).toBeNull();
    expect(screen.getByText("Lamp")).toBeInTheDocument();
    expect(mockSendAction).not.toHaveBeenCalled();
    expect(deviceState.removeDevice).not.toHaveBeenCalled();
  });

  it("toggles a light and calls sendAction", async () => {
    mockSendAction.mockResolvedValueOnce({ success: true });
    deviceState.devices = { "hue-1": hueLight({ state: { on: false } }) };
    renderPane();
    fireEvent.click(screen.getByText("Turn On"));
    expect(screen.getByText("Turn Off")).toBeDisabled();
    expect(deviceState.updateDevice).not.toHaveBeenCalled();
    await waitFor(() => expect(mockSendAction).toHaveBeenCalledWith("hue-1", "toggle"));
  });

  it("shows a Color badge and opens the swatch picker for color lights", async () => {
    mockSendAction.mockResolvedValue({ success: true });
    deviceState.devices = {
      "hue-1": hueLight({ capabilities: ["brightness", "color"], state: { on: true } }),
    };
    renderPane();
    expect(screen.getByText("Color")).toBeInTheDocument();
    const chip = screen.getByText("Colour").querySelector("div")!;
    const previous = chip.style.backgroundColor;
    fireEvent.click(screen.getByText("Colour"));
    const red = screen.getByTitle("Red");
    fireEvent.click(red);
    expect(chip.style.backgroundColor).not.toBe(previous);
    expect(deviceState.updateDevice).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(mockSendAction).toHaveBeenCalledWith("hue-1", "color", { hue: 0, saturation: 254 }),
    );
  });

  it("renames a light via the rename control", async () => {
    mockSendAction.mockResolvedValueOnce({ success: true });
    deviceState.devices = { "hue-1": hueLight({ name: "Lamp" }) };
    render(<HueBridgeLights connectorId="bridge" includeLegacy health={{}} />);
    fireEvent.click(screen.getByTitle("Rename"));
    const input = screen.getByDisplayValue("Lamp");
    fireEvent.change(input, { target: { value: "Reading Light" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await waitFor(() =>
      expect(mockSendAction).toHaveBeenCalledWith("hue-1", "rename", { name: "Reading Light" }),
    );
    expect(deviceState.setDevices).toHaveBeenCalled();
  });

  it("removes a light after confirming deletion", async () => {
    mockSendAction.mockResolvedValueOnce({ success: true });
    deviceState.devices = { "hue-1": hueLight({ name: "Lamp" }) };
    render(<HueBridgeLights connectorId="bridge" includeLegacy health={{}} />);
    fireEvent.click(screen.getByTitle("Remove from bridge"));
    const confirm = screen.getByText("Remove");
    fireEvent.click(confirm);
    await waitFor(() =>
      expect(mockSendAction).toHaveBeenCalledWith("hue-1", "delete", {}),
    );
    expect(deviceState.removeDevice).toHaveBeenCalledWith("hue-1");
  });

  it("renders the color temperature slider for tunable lights", () => {
    deviceState.devices = {
      "hue-1": hueLight({ capabilities: ["brightness", "color-temperature"] }),
    };
    renderPane();
    expect(screen.getByTestId("color-temp-slider")).toBeInTheDocument();
  });

  it("marks unreachable lights as offline", () => {
    deviceState.devices = {
      "hue-1": hueLight({ state: { on: false, reachable: false } }),
    };
    renderPane();
    expect(screen.getByText("offline")).toBeInTheDocument();
  });

  it.each(["admin", "user"] as const)("keeps bridge management out of the %s light pane", role => {
    authState.user = { role };
    deviceState.devices = { "hue-1": hueLight({ name: "Lamp" }) };
    renderPane();
    expect(screen.queryByTitle("Rename")).not.toBeInTheDocument();
    expect(screen.queryByTitle("Remove from bridge")).not.toBeInTheDocument();
    expect(screen.queryByTestId("search-lights")).not.toBeInTheDocument();
    expect(mockFetchConnectors).not.toHaveBeenCalled();
    // Operate-level controls remain available.
    expect(screen.getByText("Turn On")).toBeInTheDocument();
  });
});
