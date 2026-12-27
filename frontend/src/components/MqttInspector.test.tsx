// frontend/src/components/MqttInspector.test.tsx — live feed rendering, filter, publish, clear

import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, fireEvent, waitFor, act } from "@testing-library/react";
import type { MqttMessage } from "../store/device-store";
import type { AuthUser } from "../store/auth-store";

const {
  deviceState,
  authState,
  mockPublishMqtt,
  mockFetchPrivateTopics,
  mockAddPrivateTopic,
  mockRemovePrivateTopic,
} = vi.hoisted(() => ({
  deviceState: { mqttMessages: [] as MqttMessage[], clearMqttMessages: vi.fn() },
  authState: { user: null as null | Pick<AuthUser, "role"> },
  mockPublishMqtt: vi.fn(),
  mockFetchPrivateTopics: vi.fn(),
  mockAddPrivateTopic: vi.fn(),
  mockRemovePrivateTopic: vi.fn(),
}));

vi.mock("../store/device-store", () => ({
  useDeviceStore: (selector: (s: typeof deviceState) => unknown) => selector(deviceState),
}));

vi.mock("../store/auth-store", () => ({
  useAuthStore: (selector: (s: typeof authState) => unknown) => selector(authState),
}));

vi.mock("../lib/api-client", () => ({
  publishMqtt: mockPublishMqtt,
  fetchPrivateTopics: mockFetchPrivateTopics,
  addPrivateTopic: mockAddPrivateTopic,
  removePrivateTopic: mockRemovePrivateTopic,
}));

import { MqttInspector } from "./MqttInspector";

function msg(overrides: Partial<MqttMessage> = {}): MqttMessage {
  return { topic: "sensor/kitchen/temp", payload: "22.5", timestamp: 1_700_000_000_000, ...overrides };
}

// Mounting the inspector also loads the mocked private-topic filters.
async function renderWithFilters() {
  await act(async () => { render(<MqttInspector />); });
}

describe("MqttInspector", () => {
  beforeEach(() => {
    deviceState.mqttMessages = [];
    deviceState.clearMqttMessages.mockClear();
    authState.user = null;
    mockPublishMqtt.mockReset();
    mockFetchPrivateTopics.mockReset().mockResolvedValue([]);
    mockAddPrivateTopic.mockReset();
    mockRemovePrivateTopic.mockReset();
  });

  it("limits the pane feed to the saved topic pattern and leaves all broker actions in System", () => {
    deviceState.mqttMessages = [msg(), msg({ topic: "lights/office/state" })];
    render(<MqttInspector embedded topicPattern="sensor/+/temp" />);
    expect(screen.getByText("sensor/kitchen/temp")).toBeInTheDocument();
    expect(screen.queryByText("lights/office/state")).not.toBeInTheDocument();
    expect(screen.queryByLabelText("MQTT topic")).not.toBeInTheDocument();
    expect(screen.queryByTitle("Manage private topics")).not.toBeInTheDocument();
    expect(screen.queryByTitle(/Make this topic private/)).not.toBeInTheDocument();
    expect(screen.queryByTitle("Clear messages")).not.toBeInTheDocument();
    expect(mockFetchPrivateTopics).not.toHaveBeenCalled();
  });

  it("shows the waiting placeholder when there are no messages", async () => {
    await renderWithFilters();
    expect(screen.getByText("Waiting for MQTT messages...")).toBeInTheDocument();
  });

  it("renders a row per message with topic and payload, plus the count badge", async () => {
    deviceState.mqttMessages = [
      msg({ topic: "sensor/kitchen/temp", payload: "22.5" }),
      msg({ topic: "sensor/hall/humidity", payload: "40", timestamp: 1_700_000_001_000 }),
    ];
    await renderWithFilters();
    expect(screen.getByText("sensor/kitchen/temp")).toBeInTheDocument();
    expect(screen.getByText("sensor/hall/humidity")).toBeInTheDocument();
    expect(screen.getByText("2")).toBeInTheDocument();
  });

  it("filters messages by topic substring", async () => {
    deviceState.mqttMessages = [
      msg({ topic: "sensor/kitchen/temp" }),
      msg({ topic: "light/hall/state", payload: "on", timestamp: 1_700_000_001_000 }),
    ];
    await renderWithFilters();
    fireEvent.change(screen.getByPlaceholderText("Filter topics..."), {
      target: { value: "light" },
    });
    expect(screen.getByText("light/hall/state")).toBeInTheDocument();
    expect(screen.queryByText("sensor/kitchen/temp")).not.toBeInTheDocument();
  });

  it("shows a no-match message when the filter excludes everything", async () => {
    deviceState.mqttMessages = [msg({ topic: "sensor/kitchen/temp" })];
    await renderWithFilters();
    fireEvent.change(screen.getByPlaceholderText("Filter topics..."), {
      target: { value: "zzz" },
    });
    expect(screen.getByText("No messages match filter")).toBeInTheDocument();
  });

  it("clears messages via the clear button", async () => {
    await renderWithFilters();
    fireEvent.click(screen.getByTitle("Clear messages"));
    expect(deviceState.clearMqttMessages).toHaveBeenCalled();
  });

  it("publishes topic + payload and clears the payload on success", async () => {
    mockPublishMqtt.mockResolvedValueOnce({ success: true, topic: "cmd/light" });
    render(<MqttInspector />);
    const payload = screen.getByPlaceholderText("Payload (e.g. 22.5)");
    fireEvent.change(screen.getByPlaceholderText("Topic (e.g. sensor/kitchen/temp)"), {
      target: { value: "cmd/light" },
    });
    fireEvent.change(payload, { target: { value: "on" } });
    fireEvent.click(screen.getByRole("button", { name: /Publish/i }));
    await waitFor(() => expect(mockPublishMqtt).toHaveBeenCalledWith("cmd/light", "on"));
    await waitFor(() => expect((payload as HTMLInputElement).value).toBe(""));
  });

  it("accepts one publish across Enter, key repeats and clicks and preserves the next draft", async () => {
    let finish!: () => void;
    mockPublishMqtt.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({ success: true, topic: "one/light" }); }));
    render(<MqttInspector />);
    const payload = screen.getByPlaceholderText(/Payload /);
    const topic = screen.getByPlaceholderText(/Topic /);
    fireEvent.change(topic, { target: { value: "one/light" } });
    fireEvent.change(payload, { target: { value: "on" } });
    fireEvent.click(screen.getByRole("button", { name: "Publish" }));
    fireEvent.keyDown(payload, { key: "Enter", repeat: true });
    fireEvent.keyDown(payload, { key: "Enter" });
    fireEvent.change(topic, { target: { value: "two/light" } });
    fireEvent.change(payload, { target: { value: "off" } });
    await act(async () => finish());
    expect(mockPublishMqtt).toHaveBeenCalledTimes(1);
    expect(payload).toHaveValue("off");
  });

  it("keeps an edited payload even when it returns to the same text before confirmation", async () => {
    let finish!: () => void;
    mockPublishMqtt.mockReturnValueOnce(new Promise(resolve => { finish = () => resolve({ success: true, topic: "one/light" }); }));
    render(<MqttInspector />);
    const payload = screen.getByPlaceholderText(/Payload /);
    fireEvent.change(screen.getByPlaceholderText(/Topic /), { target: { value: "one/light" } });
    fireEvent.change(payload, { target: { value: "on" } });
    fireEvent.keyDown(payload, { key: "Enter" });
    fireEvent.change(payload, { target: { value: "off" } });
    fireEvent.change(payload, { target: { value: "on" } });
    await act(async () => finish());
    expect(payload).toHaveValue("on");
  });

  it.each(["offline", "invalid", "wrong topic"])("keeps the payload and reports unconfirmed delivery on %s", async failure => {
    if (failure === "offline") mockPublishMqtt.mockRejectedValueOnce(new Error("private"));
    else mockPublishMqtt.mockResolvedValueOnce({ success: failure !== "invalid", topic: failure === "invalid" ? "cmd" : "other" });
    render(<MqttInspector />);
    const payload = screen.getByPlaceholderText(/Payload /);
    fireEvent.change(screen.getByPlaceholderText(/Topic /), { target: { value: "cmd" } });
    fireEvent.change(payload, { target: { value: "private" } });
    fireEvent.keyDown(payload, { key: "Enter" });
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/could not confirm/i);
    expect(alert).not.toHaveTextContent("private");
    expect(payload).toHaveValue("private");
    expect(mockPublishMqtt).toHaveBeenCalledTimes(1);
  });

  it("does not send a keyboard repeat or a composition confirmation", async () => {
    await renderWithFilters();
    fireEvent.change(screen.getByPlaceholderText(/Topic /), { target: { value: "cmd" } });
    const payload = screen.getByPlaceholderText(/Payload /);
    fireEvent.keyDown(payload, { key: "Enter", repeat: true });
    fireEvent.keyDown(payload, { key: "Enter", isComposing: true });
    expect(mockPublishMqtt).not.toHaveBeenCalled();
  });

  it.each([true, false])("ignores the second click of one gesture after a fast reply (%s)", async success => {
    mockPublishMqtt.mockResolvedValue({ success, topic: "one/light" });
    render(<MqttInspector />);
    fireEvent.change(screen.getByLabelText("MQTT topic"), { target: { value: "one/light" } });
    fireEvent.change(screen.getByLabelText("MQTT payload"), { target: { value: "on" } });
    const button = screen.getByRole("button", { name: "Publish" });
    fireEvent.click(button, { detail: 1 });
    await waitFor(() => expect(button).toBeEnabled());
    fireEvent.click(button, { detail: 2 });
    expect(mockPublishMqtt).toHaveBeenCalledTimes(1);
    fireEvent.click(button, { detail: 1 });
    expect(mockPublishMqtt).toHaveBeenLastCalledWith("one/light", success ? "" : "on");
    expect(mockPublishMqtt).toHaveBeenCalledTimes(2);
    await waitFor(() => expect(button).toBeEnabled());
  });

  it("does not publish when the topic is empty", async () => {
    await renderWithFilters();
    fireEvent.click(screen.getByRole("button", { name: /Publish/i }));
    expect(mockPublishMqtt).not.toHaveBeenCalled();
  });

  it("publishes on Enter in the payload field", async () => {
    mockPublishMqtt.mockResolvedValueOnce({ success: true, topic: "cmd/fan" });
    render(<MqttInspector />);
    fireEvent.change(screen.getByPlaceholderText("Topic (e.g. sensor/kitchen/temp)"), {
      target: { value: "cmd/fan" },
    });
    fireEvent.keyDown(screen.getByPlaceholderText("Payload (e.g. 22.5)"), { key: "Enter" });
    await waitFor(() => expect(mockPublishMqtt).toHaveBeenCalledWith("cmd/fan", ""));
  });

  it("collapses the feed when the header toggle is clicked", async () => {
    deviceState.mqttMessages = [msg({ topic: "sensor/kitchen/temp" })];
    await renderWithFilters();
    fireEvent.click(screen.getByRole("button", { name: /MQTT Inspector/i }));
    expect(screen.queryByPlaceholderText("Filter topics...")).not.toBeInTheDocument();
    expect(screen.queryByText("sensor/kitchen/temp")).not.toBeInTheDocument();
  });

  describe("private topics", () => {
    it("loads filters for every user, including non-admins", async () => {
      authState.user = { role: "user" };
      render(<MqttInspector />);
      await waitFor(() => expect(mockFetchPrivateTopics).toHaveBeenCalled());
      expect(screen.getByTitle("Manage private topics")).toBeInTheDocument();
    });

    it("lets an admin open the privacy panel and see filters", async () => {
      authState.user = { role: "admin" };
      mockFetchPrivateTopics.mockResolvedValue([
        { id: "p1", pattern: "home/locks/#", createdAt: 1 },
      ]);
      render(<MqttInspector />);
      await waitFor(() => expect(mockFetchPrivateTopics).toHaveBeenCalled());

      fireEvent.click(screen.getByTitle("Manage private topics"));
      expect(screen.getByText("Private topics")).toBeInTheDocument();
      expect(screen.getByText("home/locks/#")).toBeInTheDocument();
    });

    it("adds a filter through the panel input", async () => {
      authState.user = { role: "admin" };
      mockFetchPrivateTopics.mockResolvedValue([]);
      mockAddPrivateTopic.mockResolvedValue({ id: "p2", pattern: "presence/#", createdAt: 2 });
      render(<MqttInspector />);
      await waitFor(() => expect(mockFetchPrivateTopics).toHaveBeenCalled());

      fireEvent.click(screen.getByTitle("Manage private topics"));
      fireEvent.change(screen.getByPlaceholderText("Topic filter (e.g. home/locks/#)"), {
        target: { value: "presence/#" },
      });
      fireEvent.click(screen.getByRole("button", { name: /^Add$/i }));
      await waitFor(() => expect(mockAddPrivateTopic).toHaveBeenCalledWith("presence/#"));
      await waitFor(() => expect(screen.getByText("presence/#")).toBeInTheDocument());
    });

    it("a non-admin can add but sees no remove control", async () => {
      authState.user = { role: "user" };
      mockFetchPrivateTopics.mockResolvedValue([
        { id: "p1", pattern: "home/locks/#", createdAt: 1 },
      ]);
      render(<MqttInspector />);
      await waitFor(() => expect(mockFetchPrivateTopics).toHaveBeenCalled());

      fireEvent.click(screen.getByTitle("Manage private topics"));
      // The add input is present for non-admins...
      expect(screen.getByPlaceholderText("Topic filter (e.g. home/locks/#)")).toBeInTheDocument();
      // ...but no remove (unlock) button is rendered.
      expect(screen.queryByTitle("Remove filter (re-expose topic)")).not.toBeInTheDocument();
      expect(screen.getByText("Only an admin can remove a filter.")).toBeInTheDocument();
    });

    it("disables Add and warns on a malformed filter", async () => {
      authState.user = { role: "admin" };
      render(<MqttInspector />);
      await waitFor(() => expect(mockFetchPrivateTopics).toHaveBeenCalled());

      fireEvent.click(screen.getByTitle("Manage private topics"));
      fireEvent.change(screen.getByPlaceholderText("Topic filter (e.g. home/locks/#)"), {
        target: { value: "a/#/b" },
      });
      expect(screen.getByRole("button", { name: /^Add$/i })).toBeDisabled();
      expect(screen.getByText(/Invalid filter/i)).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button", { name: /^Add$/i }));
      expect(mockAddPrivateTopic).not.toHaveBeenCalled();
    });

    it("marks a matching message row as private", async () => {
      authState.user = { role: "admin" };
      mockFetchPrivateTopics.mockResolvedValue([
        { id: "p1", pattern: "home/locks/#", createdAt: 1 },
      ]);
      deviceState.mqttMessages = [msg({ topic: "home/locks/front", payload: "1234" })];
      render(<MqttInspector />);
      await waitFor(() => expect(mockFetchPrivateTopics).toHaveBeenCalled());
      expect(screen.getByTitle("Hidden from non-admins")).toBeInTheDocument();
    });

    it("an admin removes a filter via the unlock control", async () => {
      authState.user = { role: "admin" };
      mockFetchPrivateTopics.mockResolvedValue([
        { id: "p1", pattern: "home/locks/#", createdAt: 1 },
      ]);
      mockRemovePrivateTopic.mockResolvedValue({ success: true });
      render(<MqttInspector />);
      await waitFor(() => expect(mockFetchPrivateTopics).toHaveBeenCalled());

      fireEvent.click(screen.getByTitle("Manage private topics"));
      fireEvent.click(screen.getByTitle("Remove filter (re-expose topic)"));
      await waitFor(() => expect(mockRemovePrivateTopic).toHaveBeenCalledWith("p1"));
      await waitFor(() => expect(screen.queryByText("home/locks/#")).not.toBeInTheDocument());
    });

    it("marks a topic private directly from a message row", async () => {
      authState.user = { role: "admin" };
      mockFetchPrivateTopics.mockResolvedValue([]);
      mockAddPrivateTopic.mockResolvedValue({ id: "p9", pattern: "home/office/temp", createdAt: 9 });
      deviceState.mqttMessages = [msg({ topic: "home/office/temp", payload: "21" })];
      render(<MqttInspector />);
      await waitFor(() => expect(mockFetchPrivateTopics).toHaveBeenCalled());

      fireEvent.click(screen.getByTitle("Make this topic private (hide from non-admins)"));
      await waitFor(() => expect(mockAddPrivateTopic).toHaveBeenCalledWith("home/office/temp"));
    });

    it("keeps working when loading the filters fails", async () => {
      authState.user = { role: "admin" };
      mockFetchPrivateTopics.mockRejectedValue(new Error("offline"));
      render(<MqttInspector />);
      await waitFor(() => expect(mockFetchPrivateTopics).toHaveBeenCalled());
      // The feed still renders; no filters are shown.
      expect(screen.getByText("Waiting for MQTT messages...")).toBeInTheDocument();
    });
  });
});
