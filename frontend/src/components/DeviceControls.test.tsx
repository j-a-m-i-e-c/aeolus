// Exercise the same Zustand updates that arrive while a foreground action is pending.
import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { sendAction } from "../lib/api-client";
import { useDeviceStore, type Device } from "../store/device-store";
import { DeviceCard } from "./DeviceCard";
import { DeviceDetail } from "./DeviceDetail";
import { HueControlPane } from "./panes/HueControlPane";
import { KasaControlPane } from "./panes/KasaControlPane";

vi.mock("../lib/api-client", () => ({ sendAction: vi.fn(), fetchEnabledConnectors: async () => [] }));
vi.mock("../store/auth-store", () => ({
  useAuthStore: (select: (s: { user: { role: string } }) => unknown) => select({ user: { role: "admin" } }),
}));

const lamp: Device = {
  id: "a", name: "Desk", type: "light", integration: "hue",
  capabilities: ["brightness", "color"], state: { on: false, brightness: 40, hue: 120, saturation: 70 },
  lastSeen: 0,
};
const store = useDeviceStore.getState;

function holdAction() {
  let reply!: (result: { success: boolean }) => void;
  const pending = new Promise<{ success: boolean }>((resolve) => { reply = resolve; });
  vi.mocked(sendAction).mockReturnValueOnce(pending);
  return (success: boolean) => act(async () => { reply({ success }); });
}

describe("foreground device commands", () => {
  beforeEach(() => {
    vi.mocked(sendAction).mockReset().mockResolvedValue({ success: true });
    store().setDevices({ a: lamp, b: { ...lamp, id: "b", name: "Bedside" } });
  });

  it.each(["hue", "kasa"])("keeps a newer %s observation after a dropped toggle reply", async (integration) => {
    store().setDevices({ a: { ...lamp, integration } });
    let drop!: () => void;
    vi.mocked(sendAction).mockReturnValueOnce(new Promise((_resolve, reject) => {
      drop = () => reject(new Error("internal response"));
    }));
    render(integration === "hue" ? <HueControlPane config={{}} /> : <KasaControlPane config={{}} />);
    fireEvent.click(screen.getByText("Turn On"));
    expect(screen.getByText("Turn Off")).toBeDisabled();
    expect(store().devices.a.state.on).toBe(false);
    act(() => store().updateDevice("a", { on: true, brightness: 62 }));
    await act(async () => { drop(); });
    expect(store().devices.a.state).toMatchObject({ on: true, brightness: 62 });
    expect(screen.getByRole("alert")).not.toHaveTextContent("internal response");
    expect(sendAction).toHaveBeenCalledTimes(1);
  });

  it.each(["card", "detail", "hue", "kasa"])("blocks duplicate %s toggles and reports a negative receipt", async (view) => {
    const reply = holdAction();
    store().setDevices({ a: { ...lamp, integration: view === "kasa" ? "kasa" : "hue" } });
    const open = vi.fn();
    render({
      card: <DeviceCard device={lamp} onClick={open} />,
      detail: <DeviceDetail deviceId="a" onClose={open} />,
      hue: <HueControlPane config={{}} />,
      kasa: <KasaControlPane config={{}} />,
    }[view]);
    const button = screen.getByText("Turn On");
    fireEvent.click(button);
    fireEvent.click(button);
    await reply(false);
    expect(sendAction).toHaveBeenCalledTimes(1);
    expect(open).not.toHaveBeenCalled();
    expect(store().devices.a.state.on).toBe(false);
    expect(screen.getByRole("alert")).toHaveTextContent(/toggle/i);
    expect(button).toBeEnabled();
  });

  it("keeps a late failure off the newly selected device", async () => {
    const reply = holdAction();
    const { rerender } = render(<DeviceDetail deviceId="a" onClose={vi.fn()} />);
    fireEvent.click(screen.getByText("Turn On"));
    rerender(<DeviceDetail deviceId="b" onClose={vi.fn()} />);
    expect(screen.getByText("Turn On")).toBeEnabled();
    vi.mocked(sendAction).mockResolvedValueOnce({ success: false });
    await act(async () => { fireEvent.change(screen.getByRole("slider"), { target: { value: "55" } }); });
    await reply(false);
    expect(sendAction).toHaveBeenLastCalledWith("b", "brightness", { brightness: 55 });
    expect(screen.getByRole("alert")).toHaveTextContent(/brightness/i);
    expect(screen.getByRole("alert")).not.toHaveTextContent(/toggle/i);
  });

  it("keeps the newest brightness result when responses arrive out of order", async () => {
    const reply = holdAction();
    render(<DeviceDetail deviceId="a" onClose={vi.fn()} />);
    const slider = screen.getByRole("slider");
    fireEvent.change(slider, { target: { value: "35" } });
    await act(async () => { fireEvent.change(slider, { target: { value: "45" } }); });
    await reply(false);
    expect(sendAction).toHaveBeenCalledTimes(2);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("sends one brightness action per changed gesture, including touch followed by mouse and keyboard", async () => {
    render(<HueControlPane config={{}} />);
    const slider = screen.getAllByRole("slider")[0];
    await act(async () => {
      fireEvent.mouseUp(slider);
      fireEvent.change(slider, { target: { value: "50" } });
      fireEvent.touchEnd(slider);
      fireEvent.mouseUp(slider);
      fireEvent.change(slider, { target: { value: "51" } });
      fireEvent.keyUp(slider, { key: "ArrowRight" });
    });
    expect(vi.mocked(sendAction).mock.calls).toEqual([
      ["a", "brightness", { brightness: 50 }],
      ["a", "brightness", { brightness: 51 }],
    ]);
  });

  it("reverts a rejected swatch and reports the result", async () => {
    const reply = holdAction();
    render(<HueControlPane config={{}} />);
    const chip = screen.getAllByText("Colour")[0].querySelector("div")!;
    const original = chip.style.backgroundColor;
    fireEvent.click(screen.getAllByText("Colour")[0]);
    fireEvent.click(screen.getByTitle("Red"));
    expect(chip.style.backgroundColor).not.toBe(original);
    expect(store().devices.a.state.hue).toBe(120);
    await reply(false);
    expect(chip.style.backgroundColor).toBe(original);
    expect(store().devices.a.state).toMatchObject({ hue: 120, saturation: 70 });
    expect(screen.getByRole("alert")).toHaveTextContent(/colou?r/i);
  });

  it("does not close another light's draft or overwrite a newer name when a rename resolves", async () => {
    const reply = holdAction();
    render(<HueControlPane config={{}} />);
    fireEvent.click(screen.getAllByTitle("Rename")[0]);
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "Office" } });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.keyDown(input, { key: "Enter" });
    fireEvent.click(screen.getByTitle("Rename"));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "Second draft" } });
    act(() => store().setDevices({ ...store().devices, a: { ...lamp, name: "Updated elsewhere" } }));
    await reply(true);
    expect(screen.getByRole("textbox")).toHaveValue("Second draft");
    expect(store().devices.a.name).toBe("Updated elsewhere");
    expect(sendAction).toHaveBeenCalledTimes(1);
  });

  it("retains the draft on a rejected rename", async () => {
    const reply = holdAction();
    render(<HueControlPane config={{}} />);
    fireEvent.click(screen.getAllByTitle("Rename")[0]);
    const input = screen.getByRole("textbox");
    fireEvent.change(input, { target: { value: "Office" } });
    fireEvent.keyDown(input, { key: "Enter" });
    await reply(false);
    expect(store().devices.a.name).toBe("Desk");
    expect(screen.getByRole("textbox")).toHaveValue("Office");
    expect(screen.getByRole("alert")).toHaveTextContent(/rename/i);
  });

  it("never removes on a negative receipt or dismisses another confirmation", async () => {
    const reply = holdAction();
    render(<HueControlPane config={{}} />);
    fireEvent.click(screen.getAllByTitle("Remove from bridge")[0]);
    const remove = screen.getByText("Remove");
    fireEvent.click(remove);
    fireEvent.click(remove);
    fireEvent.click(screen.getAllByTitle("Remove from bridge")[1]);
    await reply(false);
    expect(sendAction).toHaveBeenCalledTimes(1);
    expect(store().devices.a.name).toBe("Desk");
    expect(screen.getByRole("alert")).toHaveTextContent(/remov|delet/i);
    expect(screen.getByText("Remove")).toBeEnabled();
    expect(screen.getByText("Bedside", { selector: "strong" })).toBeInTheDocument();
  });

  it.each(["color", "toggle"])("does not treat a rejected %s preview as the baseline for another swatch", async (firstAction) => {
    const first = holdAction();
    const second = holdAction();
    store().setDevices({ a: lamp });
    render(<HueControlPane config={{}} />);
    const original = screen.getByText("Colour").querySelector("div")?.style.backgroundColor;
    if (firstAction === "toggle") fireEvent.click(screen.getByText("Turn On"));
    else {
      fireEvent.click(screen.getByText("Colour"));
      fireEvent.click(screen.getByTitle("Red"));
    }
    fireEvent.click(screen.getByText("Colour"));
    fireEvent.click(screen.getByTitle("Blue"));
    if (firstAction === "toggle") {
      await second(false);
      await first(false);
    } else {
      await first(false);
      await second(false);
    }
    expect(store().devices.a.state).toEqual(lamp.state);
    expect(screen.getByText("Colour").querySelector("div")?.style.backgroundColor).toBe(original);
    expect(screen.getByText("Turn On")).toBeEnabled();
    expect(sendAction).toHaveBeenCalledTimes(2);
  });

  it.each(["rename", "delete"])("ignores late %s success for a removed and reinserted light, even with the same owner", async (action) => {
    const reply = holdAction();
    const original = { ...lamp, connectorInstanceId: "bridge" };
    store().setDevices({ a: original });
    render(<HueControlPane config={{}} />);
    if (action === "rename") {
      fireEvent.click(screen.getByTitle("Rename"));
      fireEvent.change(screen.getByRole("textbox"), { target: { value: "Stale" } });
      fireEvent.click(screen.getByRole("button", { name: "Save name" }));
    } else {
      fireEvent.click(screen.getByTitle("Remove from bridge"));
      fireEvent.click(screen.getByText("Remove"));
    }
    const replacement = { ...original, state: { ...lamp.state } };
    act(() => {
      store().removeDevice("a");
      store().setDevices({ a: replacement }, "snapshot");
    });
    await reply(true);
    expect(store().devices.a).toBe(replacement);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.queryByText("Remove")).toBeNull();
    expect(sendAction).toHaveBeenCalledTimes(1);
  });

  it("does not remove a different bridge's light replacing the same id in one snapshot", async () => {
    const reply = holdAction();
    const original = { ...lamp, connectorInstanceId: "original" };
    store().setDevices({ a: original });
    render(<HueControlPane config={{}} />);
    fireEvent.click(screen.getByTitle("Remove from bridge"));
    fireEvent.click(screen.getByText("Remove"));
    const replacement = { ...lamp, connectorInstanceId: "other" };
    act(() => store().setDevices({ a: replacement }, "snapshot"));
    await reply(true);
    expect(store().devices.a).toBe(replacement);
    expect(screen.queryByText("Remove")).toBeNull();
  });

  it("lets newer telemetry replace a pending preview even when the command later succeeds", async () => {
    const reply = holdAction();
    store().setDevices({ a: lamp });
    render(<HueControlPane config={{}} />);
    fireEvent.click(screen.getByText("Turn On"));
    expect(screen.getByText("Turn Off")).toBeDisabled();
    act(() => store().updateDevice("a", { on: false, brightness: 35 }));
    expect(screen.getByText("Turn On")).toBeDisabled();
    await reply(true);
    expect(screen.getByText("Turn On")).toBeEnabled();
    expect(store().devices.a.state).toMatchObject({ on: false, brightness: 35 });
  });

  it("discards an unsent temperature change across a batched removal and reinsertion", async () => {
    vi.useFakeTimers();
    try {
      const light = { ...lamp, state: { ct: 300 }, capabilities: ["color-temperature"], connectorInstanceId: "bridge" };
      store().setDevices({ a: light });
      render(<HueControlPane config={{}} />);
      fireEvent.change(screen.getByRole("slider"), { target: { value: "450" } });
      act(() => {
        store().removeDevice("a");
        store().setDevices({ a: { ...light, state: { ct: 280 } } }, "snapshot");
      });
      await act(async () => { await vi.advanceTimersByTimeAsync(350); });
      expect(sendAction).not.toHaveBeenCalled();
      expect(screen.getByRole("slider")).toHaveValue("280");
    } finally {
      vi.useRealTimers();
    }
  });
});
