import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { authFetch } from "../lib/auth-fetch";
import { useDeviceStore, type Device } from "../store/device-store";
import { DeviceDetail } from "./DeviceDetail";

// Isolate disclosure visibility from the modal's opacity animation.
vi.mock("framer-motion", () => ({
  motion: { div: ({ children }: { children: React.ReactNode }) => <div>{children}</div> },
}));
vi.mock("../lib/auth-fetch", () => ({ authFetch: vi.fn() }));
const get = vi.mocked(authFetch);

const light: Device = {
  id: "light/a?b", type: "light", name: "Lamp", integration: "mqtt",
  lastSeen: 1000, capabilities: ["brightness"], state: { on: false },
};
const preview = {
  commandTopic: "workshop/lamp/set", source: "state-topic", qos: 0,
  sharedWithVisibleDevice: false, acknowledgement: null,
  examples: [{ action: "toggle", payload: '{"actionType":"toggle"}' }],
};
const details = (id = light.id) => <DeviceDetail deviceId={id} onClose={vi.fn()} />;

describe("MQTT command preview", () => {
  beforeEach(() => {
    get.mockReset();
    useDeviceStore.setState({ devices: {
      [light.id]: light,
      other: { ...light, id: "other" },
      native: { ...light, id: "native", integration: "hue" },
    } });
  });

  it("reads one encoded route on open and shows the payload without publishing", async () => {
    get.mockResolvedValueOnce(Response.json(preview));
    render(details());
    expect(await screen.findByText(preview.commandTopic)).toBeVisible();
    expect(get).toHaveBeenCalledWith(
      expect.stringMatching(/\/api\/devices\/light%2Fa%3Fb\/mqtt-command-preview$/),
      expect.objectContaining({ cache: "no-store" }),
    );
    expect(get.mock.calls[0][1]?.method ?? "GET").toBe("GET");
    expect(screen.getByText(preview.examples[0].payload)).not.toBeVisible();
    fireEvent.click(screen.getByText("Routing and example payloads"));
    expect(screen.getByText(preview.examples[0].payload)).toBeVisible();
    expect(screen.getByText(/Derived from the state topic/)).toHaveTextContent("QoS 0");
    expect(screen.getByText(/No acknowledgement requested/)).toBeVisible();
    expect(get).toHaveBeenCalledTimes(1);
  });

  it("previews and toggles the same switch when two IDs differ by a literal percent escape", async () => {
    const id = "switch-shop-fan%20one-state";
    const sibling = "switch-shop-fan one-state";
    useDeviceStore.setState({ devices: {
      [id]: { ...light, id, type: "switch" },
      [sibling]: { ...light, id: sibling, type: "switch" },
    } });
    const topic = "switch/shop/fan%20one/set";
    get.mockResolvedValueOnce(Response.json({ ...preview, commandTopic: topic }))
      .mockResolvedValueOnce(Response.json({ success: true }));
    render(details(id));
    await screen.findByText(topic);
    const toggle = screen.getByRole("button", { name: "Turn On" });
    fireEvent.click(toggle);
    expect(toggle).toBeDisabled();
    await waitFor(() => expect(toggle).toBeEnabled());
    expect(screen.queryByText(/Could not confirm toggle/)).not.toBeInTheDocument();

    expect(get.mock.calls.map(([url]) => new URL(String(url)).pathname)).toEqual([
      "/api/devices/switch-shop-fan%2520one-state/mqtt-command-preview",
      "/api/devices/switch-shop-fan%2520one-state/action",
    ]);
    expect(get.mock.calls[1][1]?.method).toBe("POST");
  });

  it("keeps shared topics and unrouteable replies visible with details collapsed", async () => {
    const payload = '{"actionType":"brightness","brightness":50,"correlationId":"<generated>","responseTopic":"workshop/ack"}';
    get.mockResolvedValueOnce(Response.json({
      ...preview, source: "telemetry", qos: 1, sharedWithVisibleDevice: true,
      examples: [{ action: "brightness", payload }],
      acknowledgement: { responseTopic: "workshop/ack", filter: "aeolus/acks/#", matchesFilter: false },
    }));
    render(details());
    expect(await screen.findByText(/Another visible device/)).toBeVisible();
    expect(screen.getByText(/outside the acknowledgement filter/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Turn On" })).toBeEnabled();
    fireEvent.click(screen.getByText("Routing and example payloads"));
    expect(screen.getByText(/From device telemetry/)).toHaveTextContent("QoS 1");
    expect(screen.getByText("workshop/ack")).toBeVisible();
    expect(screen.getByText("aeolus/acks/#")).toBeVisible();
    expect(screen.getByText("Brightness 50%")).toBeVisible();
    expect(screen.getByText(payload)).toBeVisible();
  });

  it("clears the previous route on refresh and handles a withdrawn permission without exposing details", async () => {
    get.mockResolvedValueOnce(Response.json(preview))
      .mockResolvedValueOnce(Response.json({ error: "hidden details" }, { status: 403 }))
      .mockResolvedValueOnce(Response.json({ ...preview, commandTopic: "updated/set" }));
    render(details());
    await screen.findByText(preview.commandTopic);
    const refresh = screen.getByRole("button", { name: "Refresh MQTT preview" });
    fireEvent.click(refresh);
    expect(screen.queryByText(preview.commandTopic)).toBeNull();
    expect(await screen.findByText(/Preview unavailable/)).toBeVisible();
    expect(screen.queryByText("hidden details")).toBeNull();
    expect(screen.queryByText(preview.commandTopic)).toBeNull();
    fireEvent.click(refresh);
    expect(await screen.findByText("updated/set")).toBeVisible();
    expect(get).toHaveBeenCalledTimes(3);
  });

  it("discards a late response when the selected MQTT device changes", async () => {
    let resolve!: (value: Response) => void;
    const slow = new Promise<Response>((done) => { resolve = done; });
    get.mockReturnValueOnce(slow).mockResolvedValueOnce(Response.json({
      ...preview, commandTopic: "other/set",
      acknowledgement: { responseTopic: "aeolus/acks/other", filter: "aeolus/acks/#", matchesFilter: true },
    }));
    const view = render(details());
    view.rerender(details("other"));
    expect(get.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await screen.findByText("other/set");
    await act(async () => resolve(Response.json(preview)));
    expect(screen.queryByText(preview.commandTopic)).toBeNull();
    expect(screen.getByText("other/set")).toBeVisible();
    expect(screen.queryByText(/outside the acknowledgement filter/)).toBeNull();
    get.mockResolvedValueOnce(Response.json(preview));
    view.rerender(details());
    expect(screen.queryByText("other/set")).toBeNull();
    expect(await screen.findByText(preview.commandTopic)).toBeVisible();
  });

  it("shows an empty explicit destination instead of inventing a fallback", async () => {
    get.mockResolvedValueOnce(Response.json({ ...preview, commandTopic: "", source: "telemetry" }));
    render(details());
    expect(await screen.findByText("The command topic is empty.")).toBeVisible();
  });

  it("leaves native device controls alone", () => {
    render(details("native"));
    expect(screen.queryByText("MQTT command preview")).toBeNull();
    expect(screen.getByRole("button", { name: "Turn On" })).toBeEnabled();
    expect(get).not.toHaveBeenCalled();
  });
});
