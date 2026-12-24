// Drive connector setup through the page and hold individual API responses.
// Only a successful session should trigger the final connector list refresh.
import { StrictMode } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";
import { ConnectorsPage } from "./ConnectorsPage";

const api = vi.hoisted(() => ({
  fetchAvailableConnectors: vi.fn(async () => [{
    metadata: { id: "hue", displayName: "Test bridge", icon: "lightbulb", description: "", supportedDeviceTypes: [], requiresSetup: true },
    configSchema: [],
  }]),
  fetchEnabledConnectors: vi.fn(),
  enableConnector: vi.fn(async () => ({ success: true, id: "bridge" })),
  disableConnector: vi.fn(async () => ({ success: true })),
  fetchSetupSteps: vi.fn(),
  executeConnectorSetupStep: vi.fn(),
  patchConnectorConfig: vi.fn(),
  retryConnector: vi.fn(),
}));
vi.mock("../lib/api-client", () => api);
vi.mock("../hooks/useReadOnlyDemo", () => ({ useReadOnlyDemo: () => false }));
vi.mock("framer-motion", () => ({
  motion: { div: ({ children }: React.PropsWithChildren) => <div>{children}</div> },
  AnimatePresence: ({ children }: React.PropsWithChildren) => <>{children}</>,
}));

const bridge = {
  id: "bridge", connectorType: "hue", displayName: "Test bridge", icon: "lightbulb", config: {},
  health: { status: "connected", lastSeen: 0 }, deviceCount: 1, enabled: true,
};
const button = { id: "press-button", title: "Press", description: "Press button" };
const discover = { id: "discover", title: "Discover", description: "Choose a bridge" };
const paired = { success: true, complete: true, data: { apiKey: "fixture" } };
const waiting = { success: false, complete: false };

function hold() {
  let release!: (value: unknown) => void;
  const promise = new Promise(resolve => { release = resolve; });
  return { promise, resolve: (value: unknown) => act(async () => { release(value); }) };
}

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

async function click(name: string) {
  await act(async () => { fireEvent.click(screen.getByRole("button", { name })); });
  await advance(0);
}

async function open(steps = [button], strict = false) {
  api.fetchSetupSteps.mockResolvedValue(steps);
  await act(async () => { render(strict ? <StrictMode><ConnectorsPage /></StrictMode> : <ConnectorsPage />); });
  await click("Enable");
}

beforeEach(() => {
  vi.useFakeTimers();
  vi.clearAllMocks();
  api.enableConnector.mockReset();
  api.fetchEnabledConnectors.mockReset().mockImplementation(async () => api.retryConnector.mock.calls.length ? [bridge] : []);
  api.executeConnectorSetupStep.mockReset().mockResolvedValue(paired);
  api.patchConnectorConfig.mockReset().mockResolvedValue({ success: true });
  api.retryConnector.mockReset().mockResolvedValue({ success: true });
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});

it("serializes button checks and finishes just once under StrictMode", async () => {
  const first = hold();
  api.executeConnectorSetupStep.mockResolvedValueOnce(first.promise);
  await open([button], true);
  api.fetchAvailableConnectors.mockClear();
  await advance(6_000);
  expect(api.executeConnectorSetupStep).toHaveBeenCalledTimes(1);
  expect(api.executeConnectorSetupStep.mock.calls[0][3]).toMatchObject({ aborted: false });
  await first.resolve(waiting);
  await advance(2_999);
  expect(api.executeConnectorSetupStep).toHaveBeenCalledTimes(1);
  await advance(1);
  await advance(30_000);
  expect(api.executeConnectorSetupStep).toHaveBeenCalledTimes(2);
  expect(api.patchConnectorConfig).toHaveBeenCalledExactlyOnceWith("bridge", paired.data);
  expect(api.retryConnector).toHaveBeenCalledExactlyOnceWith("bridge");
  expect(screen.queryByText("Setup Required")).not.toBeInTheDocument();
  expect(api.fetchAvailableConnectors).toHaveBeenCalledTimes(1);
});

it("expires a stalled check after 30 seconds and ignores its reply during a new attempt", async () => {
  const old = hold();
  const next = hold();
  api.executeConnectorSetupStep.mockResolvedValue(old.promise);
  await open();
  await advance(29_999);
  expect(screen.queryByRole("button", { name: "Retry" })).not.toBeInTheDocument();
  await advance(1);
  expect(api.executeConnectorSetupStep.mock.calls[0][3]).toMatchObject({ aborted: true });
  api.executeConnectorSetupStep.mockResolvedValue(next.promise);
  await click("Retry");
  expect(api.executeConnectorSetupStep).toHaveBeenCalledTimes(2);
  await old.resolve({ ...paired, data: { apiKey: "stale" } });
  expect(api.patchConnectorConfig).not.toHaveBeenCalled();
  await next.resolve(paired);
  expect(api.patchConnectorConfig).toHaveBeenCalledExactlyOnceWith("bridge", paired.data);
  expect(api.retryConnector).toHaveBeenCalledTimes(1);
});

it.each(["Cancel", "Close setup", "unmount"])("ignores a pairing response after %s", async (exit) => {
  const step = hold();
  api.executeConnectorSetupStep.mockResolvedValue(step.promise);
  await open();
  if (exit !== "unmount") {
    await click(exit);
    expect(api.disableConnector).toHaveBeenCalledExactlyOnceWith("bridge");
  } else cleanup();
  api.fetchEnabledConnectors.mockClear();
  expect(api.executeConnectorSetupStep.mock.calls[0][3]).toMatchObject({ aborted: true });
  await step.resolve(paired);
  await advance(30_000);
  expect(api.executeConnectorSetupStep).toHaveBeenCalledTimes(1);
  expect(api.patchConnectorConfig).not.toHaveBeenCalled();
  expect(api.retryConnector).not.toHaveBeenCalled();
  expect(api.fetchEnabledConnectors).not.toHaveBeenCalled();
});

it("ignores the previous connector's reply when a replacement uses the same step", async () => {
  const old = hold();
  const next = hold();
  api.enableConnector.mockResolvedValueOnce({ success: true, id: "old" });
  api.executeConnectorSetupStep.mockResolvedValueOnce(old.promise).mockResolvedValueOnce(next.promise);
  await open();
  await click("Enable");
  expect(api.executeConnectorSetupStep).toHaveBeenLastCalledWith("bridge", "press-button", {}, expect.any(AbortSignal));
  await old.resolve({ ...paired, data: { apiKey: "stale" } });
  expect(api.patchConnectorConfig).not.toHaveBeenCalled();
  await next.resolve(paired);
  expect(api.patchConnectorConfig).toHaveBeenCalledExactlyOnceWith("bridge", paired.data);
  expect(api.retryConnector).toHaveBeenCalledExactlyOnceWith("bridge");
});

it("discards a manual step reply after navigation", async () => {
  const pending = hold();
  api.executeConnectorSetupStep.mockResolvedValue(pending.promise);
  await open([discover]);
  await click("Continue");
  expect(api.executeConnectorSetupStep).toHaveBeenCalledTimes(1);
  cleanup();
  await pending.resolve(paired);
  expect(api.patchConnectorConfig).not.toHaveBeenCalled();
  expect(api.retryConnector).not.toHaveBeenCalled();
});

it.each(["save", "connect"])("unmount during %s prevents the next effect", async (stage) => {
  const pending = hold();
  const request = stage === "save" ? api.patchConnectorConfig : api.retryConnector;
  request.mockResolvedValue(pending.promise);
  await open();
  expect(request).toHaveBeenCalledTimes(1);
  cleanup();
  api.fetchEnabledConnectors.mockClear();
  await pending.resolve({ success: true });
  if (stage === "save") expect(api.retryConnector).not.toHaveBeenCalled();
  expect(api.fetchEnabledConnectors).not.toHaveBeenCalled();
});

it("ignores a late connected status after closing the page", async () => {
  const pending = hold();
  api.retryConnector.mockImplementationOnce(async () => {
    api.fetchEnabledConnectors.mockResolvedValueOnce(pending.promise);
    return { success: true };
  });
  await open();
  expect(api.retryConnector).toHaveBeenCalledTimes(1);
  expect(screen.getByText("Setup Required")).toBeInTheDocument();
  cleanup();
  api.fetchAvailableConnectors.mockClear();
  await pending.resolve([bridge]);
  expect(api.fetchAvailableConnectors).not.toHaveBeenCalled();
});

it.each(["rejection", "negative response"])("retries a failed save without repeating pairing (%s)", async (failure) => {
  const found = { bridgeIp: "192.0.2.10" };
  api.executeConnectorSetupStep.mockResolvedValueOnce({ success: true, complete: false, data: found });
  if (failure === "rejection") api.patchConnectorConfig.mockRejectedValueOnce(new Error("save failed"));
  else api.patchConnectorConfig.mockResolvedValueOnce({ success: false });
  await open([discover, button]);
  await click("Continue");
  await advance(30_000);
  expect(api.executeConnectorSetupStep).toHaveBeenLastCalledWith("bridge", "press-button", found, expect.any(AbortSignal));
  const config = { ...found, ...paired.data };
  expect(api.patchConnectorConfig).toHaveBeenCalledExactlyOnceWith("bridge", config);
  expect(api.retryConnector).not.toHaveBeenCalled();
  expect(screen.getByText("Setup Required")).toBeInTheDocument();
  expect(document.body).not.toHaveTextContent(paired.data.apiKey);
  await click("Retry save");
  expect(api.executeConnectorSetupStep).toHaveBeenCalledTimes(2);
  expect(api.patchConnectorConfig).toHaveBeenCalledTimes(2);
  expect(api.patchConnectorConfig).toHaveBeenLastCalledWith("bridge", config);
  expect(api.retryConnector).toHaveBeenCalledExactlyOnceWith("bridge");
  expect(screen.queryByText("Setup Required")).not.toBeInTheDocument();
});

it.each(["rejection", "negative response", "still disconnected"])("retries only the connection after saving (%s)", async (failure) => {
  if (failure === "rejection") api.retryConnector.mockRejectedValueOnce(new Error("connect failed"));
  else if (failure === "negative response") api.retryConnector.mockResolvedValueOnce({ success: false });
  else {
    api.retryConnector.mockImplementationOnce(async () => {
      // Retry can report success even if connect() failed. Check this instance.
      api.fetchEnabledConnectors.mockResolvedValueOnce([
        { ...bridge, id: "other" }, { ...bridge, health: { status: "disconnected", lastSeen: 0 } },
      ]);
      return { success: true };
    });
  }
  await open();
  await advance(30_000);
  expect(api.retryConnector).toHaveBeenCalledTimes(1);
  expect(screen.getByText("Setup Required")).toBeInTheDocument();
  await click("Retry connection");
  expect(api.executeConnectorSetupStep).toHaveBeenCalledTimes(1);
  expect(api.patchConnectorConfig).toHaveBeenCalledExactlyOnceWith("bridge", paired.data);
  expect(api.retryConnector).toHaveBeenCalledTimes(2);
  expect(screen.queryByText("Setup Required")).not.toBeInTheDocument();
});

it.each(["Close", "Close setup"])("keeps a saved connector on %s if connection failed", async (exit) => {
  api.retryConnector.mockRejectedValueOnce(new Error("connect failed"));
  await open();
  expect(screen.getByRole("button", { name: "Retry connection" })).toBeInTheDocument();
  await click(exit);
  expect(api.disableConnector).not.toHaveBeenCalled();
  expect(screen.queryByText("Setup Required")).not.toBeInTheDocument();
});
