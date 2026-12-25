// Drive connector setup through the page and hold individual API responses.
// Only an active session should trigger a follow-up connector list refresh.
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
  api.fetchAvailableConnectors.mockReset();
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
  api.fetchEnabledConnectors.mockClear();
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
  expect(api.fetchEnabledConnectors).toHaveBeenCalledTimes(1);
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
  const [type] = await api.fetchAvailableConnectors();
  const other = { ...type, metadata: { ...type.metadata, id: "other" } };
  api.fetchAvailableConnectors.mockResolvedValueOnce([type, other]).mockResolvedValueOnce([type, other]);
  api.enableConnector.mockResolvedValueOnce({ success: true, id: "old" });
  api.executeConnectorSetupStep.mockResolvedValueOnce(old.promise).mockResolvedValueOnce(next.promise);
  api.fetchSetupSteps.mockResolvedValue([button]);
  await act(async () => { render(<ConnectorsPage />); });
  await act(async () => { fireEvent.click(screen.getAllByRole("button", { name: "Enable" })[1]); });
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

it("refreshes health after a rejected wizard save and explains how to disable a paused connector", async () => {
  api.patchConnectorConfig.mockImplementationOnce(async () => {
    api.fetchEnabledConnectors.mockClear().mockResolvedValueOnce([{
      ...bridge, health: { status: "disconnected", errorMessage: "Connector paused." },
    }]);
    throw new Error("rejected credential " + paired.data.apiKey);
  });
  await open();
  expect(api.fetchEnabledConnectors).toHaveBeenCalledTimes(1);
  expect(screen.getByRole("alert")).toHaveTextContent(/paused.*Cancel to disable/i);
  expect(document.body).not.toHaveTextContent(paired.data.apiKey);
  expect(api.disableConnector).not.toHaveBeenCalled();
  await click("Cancel");
  expect(api.disableConnector).toHaveBeenCalledExactlyOnceWith("bridge");
  expect(api.patchConnectorConfig).toHaveBeenCalledTimes(1);
  expect(api.retryConnector).not.toHaveBeenCalled();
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

it("submits only one enable before the server returns an instance", async () => {
  const pending = hold();
  api.enableConnector.mockReturnValueOnce(pending.promise as ReturnType<typeof api.enableConnector>);
  api.executeConnectorSetupStep.mockResolvedValue(waiting);
  await open();
  const trigger = screen.queryByRole("button", { name: "Enable" });
  if (trigger) fireEvent.click(trigger);
  await pending.resolve({ success: true, id: "bridge" });
  expect(api.enableConnector).toHaveBeenCalledTimes(1);
  expect(api.fetchSetupSteps).toHaveBeenCalledExactlyOnceWith("bridge");
  expect(screen.getByText("Setup Required")).toBeInTheDocument();
  expect(screen.queryByRole("button", { name: "Enable" })).toBeNull();
});

it.each([true, false])("cannot reopen an already saved bridge from its stale card (connected %s)", async connected => {
  const held = hold();
  const unsaved = { ...bridge, health: { status: "disconnected", lastSeen: 0 }, deviceCount: 0 };
  api.fetchEnabledConnectors
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([unsaved])
    .mockResolvedValueOnce([connected ? bridge : unsaved])
    .mockReturnValueOnce(held.promise);
  await open([discover, button]);
  expect(screen.queryByRole("button", { name: "Setup" })).toBeNull();
  api.executeConnectorSetupStep.mockResolvedValueOnce({ success: true, complete: false });
  await click("Continue");
  expect(api.patchConnectorConfig).toHaveBeenCalledTimes(1);
  expect(screen.queryByRole("button", { name: "Setup" })).toBeNull();
  if (!connected) await click("Close");
  expect(screen.queryByText("Setup Required")).toBeNull();
  expect(screen.queryByRole("button", { name: "Setup" })).toBeNull();
  if (connected) expect(screen.getByText("connected")).toBeInTheDocument();
  if (!connected) await held.resolve([unsaved]);
  expect(screen.queryByRole("button", { name: "Setup" })).toBeNull();
  expect(api.disableConnector).not.toHaveBeenCalled();
});

it("releases the enable action after a rejected request", async () => {
  api.enableConnector.mockRejectedValueOnce(new Error("busy"));
  api.executeConnectorSetupStep.mockResolvedValue(waiting);
  await open();
  expect(screen.queryByText("Setup Required")).toBeNull();
  await click("Enable");
  expect(api.enableConnector).toHaveBeenCalledTimes(2);
  expect(api.fetchSetupSteps).toHaveBeenCalledExactlyOnceWith("bridge");
  expect(screen.getByText("Setup Required")).toBeInTheDocument();
});

it("does not offer another setup while an existing instance is being resumed", async () => {
  const pending = hold();
  api.fetchEnabledConnectors.mockResolvedValue([{ ...bridge, health: { status: "disconnected" }, deviceCount: 0 }]);
  api.fetchSetupSteps.mockReturnValueOnce(pending.promise);
  await act(async () => { render(<ConnectorsPage />); });
  await click("Setup");
  expect(screen.queryByRole("button", { name: "Setup" })).toBeNull();
  await pending.resolve([discover]);
  expect(screen.getByText("Setup Required")).toBeInTheDocument();
  expect(api.fetchSetupSteps).toHaveBeenCalledExactlyOnceWith("bridge");
  expect(api.enableConnector).not.toHaveBeenCalled();
});

it.each([true, false])("a confirmation cannot outrank a newer refresh (refresh settled %s)", async settled => {
  const check = hold();
  const newer = hold();
  const disconnected = { ...bridge, health: { status: "disconnected" }, deviceCount: 0 };
  api.retryConnector.mockImplementationOnce(async () => {
    api.fetchEnabledConnectors.mockReturnValueOnce(check.promise).mockReturnValueOnce(newer.promise);
    return { success: true };
  });
  await open();
  await act(async () => { fireEvent.click(screen.getByTitle("Refresh")); });
  if (settled) await newer.resolve([disconnected]);
  await check.resolve([bridge]);
  if (!settled) await newer.resolve([disconnected]);
  expect(screen.getByRole("button", { name: "Retry connection" })).toBeInTheDocument();
  expect(screen.queryByText("connected")).toBeNull();
  expect(api.patchConnectorConfig).toHaveBeenCalledTimes(1);
  expect(api.retryConnector).toHaveBeenCalledTimes(1);
  await click("Retry connection");
  expect(screen.queryByText("Setup Required")).toBeNull();
  expect(screen.getByText("connected")).toBeInTheDocument();
  expect(api.patchConnectorConfig).toHaveBeenCalledTimes(1);
});

it("does not refresh after leaving the page during cancellation", async () => {
  const pending = hold();
  api.disableConnector.mockReturnValueOnce(pending.promise as ReturnType<typeof api.disableConnector>);
  api.executeConnectorSetupStep.mockResolvedValueOnce(waiting);
  await open();
  await click("Cancel");
  cleanup();
  api.fetchEnabledConnectors.mockClear();
  api.fetchAvailableConnectors.mockClear();
  await pending.resolve({ success: true });
  expect(api.fetchEnabledConnectors).not.toHaveBeenCalled();
  expect(api.fetchAvailableConnectors).not.toHaveBeenCalled();
});

it("a late cancellation cannot invalidate the next connector's health check", async () => {
  const pending = hold();
  const check = hold();
  const [type] = await api.fetchAvailableConnectors();
  const other = { ...type, metadata: { ...type.metadata, id: "other" } };
  api.fetchAvailableConnectors.mockResolvedValue([type, other]);
  api.enableConnector.mockResolvedValueOnce({ success: true, id: "old" });
  api.executeConnectorSetupStep.mockResolvedValueOnce(waiting);
  api.fetchSetupSteps.mockResolvedValue([button]);
  api.disableConnector.mockReturnValueOnce(pending.promise as ReturnType<typeof api.disableConnector>);
  api.retryConnector.mockImplementationOnce(async () => {
    api.fetchEnabledConnectors.mockReturnValueOnce(check.promise);
    return { success: true };
  });
  await act(async () => { render(<ConnectorsPage />); });
  await act(async () => { fireEvent.click(screen.getAllByRole("button", { name: "Enable" })[1]); });
  await click("Cancel");
  expect(api.disableConnector).toHaveBeenCalledExactlyOnceWith("old");
  await click("Enable");
  expect(api.retryConnector).toHaveBeenCalledExactlyOnceWith("bridge");
  await pending.resolve({ success: true });
  await check.resolve([bridge]);
  expect(screen.queryByText("Setup Required")).toBeNull();
  expect(screen.getByText("connected")).toBeInTheDocument();
});

it.each(["failed", "superseded"])("protects a saved instance while the Close refresh is %s", async mode => {
  const first = hold();
  const retry = hold();
  const close = hold();
  const latest = hold();
  api.fetchEnabledConnectors.mockResolvedValueOnce([]).mockReturnValueOnce(first.promise);
  api.retryConnector.mockReturnValueOnce(retry.promise);
  await open([discover, button]);
  api.executeConnectorSetupStep.mockResolvedValueOnce({ success: true, complete: false });
  await click("Continue");
  expect(api.patchConnectorConfig).toHaveBeenCalledTimes(1);
  if (mode === "failed") api.fetchEnabledConnectors.mockRejectedValueOnce(new Error("offline"));
  else api.fetchEnabledConnectors.mockReturnValueOnce(close.promise);
  api.fetchEnabledConnectors.mockReturnValueOnce(latest.promise);
  await click("Close");
  const refresh = () => act(async () => { fireEvent.click(screen.getByTitle("Refresh")); });
  if (mode === "superseded") await refresh();
  await retry.resolve({ success: true });
  await first.resolve([bridge]);
  await close.resolve([bridge]);
  expect(screen.queryByRole("button", { name: "Enable" })).toBeNull();
  expect(screen.getByText("Refresh to check")).toBeInTheDocument();
  if (mode === "failed") await refresh();
  await latest.resolve([bridge]);
  expect(screen.getByText("connected")).toBeInTheDocument();
  expect(screen.queryByText("Refresh to check")).toBeNull();
  expect(api.enableConnector).toHaveBeenCalledTimes(1);
  api.fetchEnabledConnectors.mockResolvedValueOnce([]);
  await refresh();
  expect(screen.getByRole("button", { name: "Enable" })).toBeInTheDocument();
});

it("keeps a pending enable owned across a replacement and an older list", async () => {
  const pending = hold();
  const [type] = await api.fetchAvailableConnectors();
  const other = { ...type, metadata: { ...type.metadata, id: "other" } };
  api.fetchAvailableConnectors.mockResolvedValue([type, other]);
  api.enableConnector.mockReturnValueOnce(pending.promise as ReturnType<typeof api.enableConnector>);
  api.executeConnectorSetupStep.mockResolvedValueOnce(waiting);
  api.fetchSetupSteps.mockResolvedValue([button]);
  await act(async () => { render(<ConnectorsPage />); });
  await act(async () => { fireEvent.click(screen.getAllByRole("button", { name: "Enable" })[1]); });
  await click("Enable");
  expect(screen.queryByRole("button", { name: "Enable" })).toBeNull();
  await pending.resolve({ success: true, id: "old" });
  expect(screen.queryByRole("button", { name: "Enable" })).toBeNull();
  expect(api.fetchSetupSteps).toHaveBeenCalledExactlyOnceWith("bridge");
  await act(async () => { fireEvent.click(screen.getByTitle("Refresh")); });
  expect(screen.getByRole("button", { name: "Enable" })).toBeInTheDocument();
});

it("accepts one Continue even when another click arrives before render", async () => {
  await open([discover]);
  api.executeConnectorSetupStep.mockImplementationOnce(async () => {
    fireEvent.click(screen.getByText("Continue"));
    return paired;
  });
  await click("Continue");
  expect(api.executeConnectorSetupStep).toHaveBeenCalledTimes(1);
  expect(api.patchConnectorConfig).toHaveBeenCalledTimes(1);
  expect(api.retryConnector).toHaveBeenCalledTimes(1);
});

it.each(["Retry save", "Retry connection"])("blocks reentrant %s without repeating pairing", async label => {
  const request = label === "Retry save" ? api.patchConnectorConfig : api.retryConnector;
  request.mockResolvedValueOnce({ success: false }).mockImplementationOnce(async () => {
    fireEvent.click(screen.getByText(label));
    return { success: true };
  });
  await open();
  await click(label);
  expect(api.executeConnectorSetupStep).toHaveBeenCalledTimes(1);
  expect(request).toHaveBeenCalledTimes(2);
  expect(screen.queryByText("Setup Required")).not.toBeInTheDocument();
});

it.each([{ fields: {} }, { fields: [null] }])("rejects malformed fields in a later setup step ($fields)", async ({ fields }) => {
  api.fetchSetupSteps.mockResolvedValueOnce([discover, { id: "login", title: "Login", description: "Sign in", fields }]);
  await open([discover]);
  expect(screen.getByRole("alert")).toHaveTextContent(/could not load setup/i);
  expect(screen.queryByText("Setup Required")).toBeNull();
  expect(api.executeConnectorSetupStep).not.toHaveBeenCalled();
});

it("reports setup discovery failure and resumes a created connector without another POST", async () => {
  api.fetchEnabledConnectors.mockResolvedValueOnce([]).mockResolvedValue([{ ...bridge, health: { status: "disconnected" }, deviceCount: 0 }]);
  api.fetchSetupSteps.mockRejectedValueOnce(new Error("offline"));
  await open([discover]);
  expect(screen.getByRole("alert")).toHaveTextContent(/could not load setup/i);
  await click("Setup");
  expect(screen.getByText("Setup Required")).toBeInTheDocument();
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(api.enableConnector).toHaveBeenCalledTimes(1);
});

it("reports unconfirmed setup cancellation and never retries the disable", async () => {
  api.disableConnector.mockRejectedValueOnce(new Error("private detail"));
  await open([discover]);
  await click("Cancel");
  expect(screen.getByRole("alert")).toHaveTextContent(/could not confirm.*disabl/i);
  expect(screen.queryByText(/private detail/)).not.toBeInTheDocument();
  expect(api.disableConnector).toHaveBeenCalledTimes(1);
});

it("keeps manual Disable reachable if an unfinished connector could not be removed", async () => {
  const failed = { ...bridge, deviceCount: 0, health: {
    status: "disconnected", lastSeen: 0, errorMessage: "Disable did not finish. Select Disable to retry.",
  } };
  api.disableConnector.mockRejectedValueOnce(new Error("store unavailable"));
  await open([discover]);
  api.fetchEnabledConnectors.mockResolvedValueOnce([failed]);
  await click("Cancel");
  expect(screen.getByText(failed.health.errorMessage)).toBeInTheDocument();
  expect(api.disableConnector).toHaveBeenCalledTimes(1);
  await click("Disable");
  expect(api.disableConnector).toHaveBeenNthCalledWith(2, bridge.id);
  expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  expect(screen.getByRole("button", { name: "Enable" })).toBeInTheDocument();
});
