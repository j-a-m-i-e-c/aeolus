// frontend/src/components/ConnectorsPage.test.tsx — connector management dashboard
//
// Covers the main page (loading, available/active lists, enable/disable/retry,
// refresh), the dynamic ConfigForm field types, and the SetupWizard (multi-step
// advance, completion, cancel, and the button-press auto-poll path). The
// api-client is mocked; framer-motion is stubbed with stable (cached) component
// types so the animated panels don't remount and detach nodes mid-assertion.

import { describe, it, expect, vi, beforeEach } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";

const demoState = vi.hoisted(() => ({ readOnly: false, role: "user" }));
vi.mock("../store/auth-store", () => ({
  useAuthStore: (select: (state: { user: { role: string } }) => unknown) => select({ user: { role: demoState.role } }),
}));
vi.mock("../hooks/useReadOnlyDemo", () => ({
  useReadOnlyDemo: () => demoState.readOnly,
}));

const api = vi.hoisted(() => ({
  fetchAvailableConnectors: vi.fn(),
  fetchEnabledConnectors: vi.fn(),
  enableConnector: vi.fn(),
  disableConnector: vi.fn(),
  retryConnector: vi.fn(),
  executeConnectorSetupStep: vi.fn(),
  fetchSetupSteps: vi.fn(),
  patchConnectorConfig: vi.fn(),
}));
vi.mock("../lib/api-client", () => api);

vi.mock("framer-motion", () => {
  const cache = new Map<string, React.FC<Record<string, unknown> & { children?: React.ReactNode }>>();
  return {
    AnimatePresence: ({ children }: { children: React.ReactNode }) => <>{children}</>,
    m: new Proxy(
      {},
      {
        get: (_t, key: string) => {
          if (!cache.has(key)) {
            cache.set(key, ({ children, ...rest }) => {
              const { initial: _i, animate: _a, exit: _e, transition: _tr, ...dom } = rest;
              return <div {...(dom as Record<string, unknown>)}>{children}</div>;
            });
          }
          return cache.get(key);
        },
      },
    ),
  };
});

import { ConnectorsPage } from "./ConnectorsPage";

const AVAILABLE = [
  {
    metadata: { id: "mqtt", displayName: "MQTT", icon: "radio", description: "MQTT broker", supportedDeviceTypes: ["sensor"], requiresSetup: false },
    configSchema: [
      { id: "host", label: "Host", type: "text", required: true, placeholder: "1.2.3.4" },
      { id: "port", label: "Port", type: "number", required: false, default: 1883 },
      { id: "pass", label: "Password", type: "password", required: false },
      { id: "tls", label: "TLS", type: "boolean", required: false, helpText: "use TLS" },
      { id: "mode", label: "Mode", type: "select", required: false, options: [{ label: "A", value: "a" }, { label: "B", value: "b" }] },
      { id: "ca", label: "Trusted certificate", type: "text", multiline: true, required: false, placeholder: "-----BEGIN CERTIFICATE-----" },
    ],
  },
  {
    metadata: { id: "hue", displayName: "Hue", icon: "lightbulb", description: "Philips Hue", supportedDeviceTypes: ["light"], requiresSetup: true },
    configSchema: [],
  },
];

const ENABLED = [
  { id: "c-kasa", connectorType: "kasa", displayName: "Kasa", icon: "plug", config: { host: "1.2.3.4" }, health: { status: "connected", lastSeen: 1_000_000 }, deviceCount: 2, enabled: true },
  { id: "c-dead", connectorType: "zwave", displayName: "ZWave", icon: "radio", config: { port: "/dev/x" }, health: { status: "disconnected", lastSeen: 0, errorMessage: "boom" }, deviceCount: 0, enabled: true },
];

const STEP_DESC = "**Prerequisites:**\n\n• Have your account ready\n• Be on the same network\n\nEnter your credentials below.";

beforeEach(() => {
  vi.clearAllMocks();
  demoState.readOnly = false;
  demoState.role = "user";
  api.fetchAvailableConnectors.mockResolvedValue(AVAILABLE);
  api.fetchEnabledConnectors.mockResolvedValue(ENABLED);
  api.enableConnector.mockResolvedValue({ success: true, id: "new-1" });
  api.disableConnector.mockResolvedValue({ success: true });
  api.retryConnector.mockResolvedValue({ success: true });
  api.patchConnectorConfig.mockResolvedValue({ success: true });
  api.fetchSetupSteps.mockResolvedValue([]);
  api.executeConnectorSetupStep.mockResolvedValue({ success: true, complete: true, message: "ok", data: {} });
});

describe("ConnectorsPage — main", () => {
  it("shows a loading state, then the connector lists", async () => {
    render(<ConnectorsPage />);
    expect(screen.getByText("Loading connectors...")).toBeInTheDocument();
    expect(await screen.findByText("Connectors")).toBeInTheDocument();
    expect(screen.getByText("MQTT")).toBeInTheDocument();
    expect(screen.getByText("Hue")).toBeInTheDocument();
    // Active connectors section + a disconnected one showing its error.
    expect(screen.getByText("Kasa")).toBeInTheDocument();
    expect(screen.getByText("boom")).toBeInTheDocument();
  });

  it("offers Hue search to admins before the first light and drops it on access change", async () => {
    api.fetchEnabledConnectors.mockResolvedValue([{
      ...ENABLED[0], id: "bridge", connectorType: "hue", displayName: "Hue bridge", deviceCount: 0,
      health: { status: "connected", lastSeen: 0, updatesAvailable: true, updateType: "bridge" },
    }]);
    demoState.role = "admin";
    const view = render(<ConnectorsPage />);
    expect(await screen.findByRole("button", { name: "Search for new lights" })).toBeEnabled();
    expect(screen.getByText(/Bridge firmware update available/)).toBeInTheDocument();
    expect(api.fetchEnabledConnectors).toHaveBeenCalledTimes(1);
    demoState.role = "user";
    view.rerender(<ConnectorsPage />);
    expect(screen.queryByRole("region", { name: "Hue bridge lights" })).toBeNull();
    expect(screen.getByText("Hue bridge")).toBeInTheDocument();
  });

  it("labels the hosted public demo as read-only", async () => {
    demoState.readOnly = true;
    render(<ConnectorsPage />);
    await screen.findByText("Connectors");
    expect(screen.getByText(/Public demo · read only/i)).toBeInTheDocument();
    expect(screen.getByText(/never saves credentials or changes connector state/i)).toBeInTheDocument();
  });

  it("lets demo visitors explore connector config without calling the mutation API", async () => {
    demoState.readOnly = true;
    render(<ConnectorsPage />);
    await screen.findByText("Connectors");

    fireEvent.click(screen.getByRole("button", { name: "Explore config" }));
    expect(screen.getByPlaceholderText("1.2.3.4")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Demo preview · not saved/i })).toBeDisabled();
    expect(api.enableConnector).not.toHaveBeenCalled();
  });

  it("lets demo visitors mimic a physical setup step without creating a connector", async () => {
    demoState.readOnly = true;
    render(<ConnectorsPage />);
    await screen.findByText("Connectors");

    fireEvent.click(screen.getByRole("button", { name: "Explore setup" }));
    fireEvent.click(screen.getByRole("button", { name: /Simulate physical bridge button/i }));
    expect(screen.getByText(/Bridge authorised/i)).toBeInTheDocument();
    expect(api.enableConnector).not.toHaveBeenCalled();
  });

  it("refreshes on demand", async () => {
    render(<ConnectorsPage />);
    await screen.findByText("Connectors");
    expect(api.fetchAvailableConnectors).toHaveBeenCalledTimes(1);
    fireEvent.click(screen.getByTitle("Refresh"));
    await waitFor(() => expect(api.fetchAvailableConnectors).toHaveBeenCalledTimes(2));
  });

  it("disables an active connector", async () => {
    render(<ConnectorsPage />);
    await screen.findByText("Connectors");
    fireEvent.click(screen.getAllByRole("button", { name: "Disable" })[0]);
    await waitFor(() => expect(api.disableConnector).toHaveBeenCalledWith("c-kasa"));
  });

  it("retries a disconnected connector", async () => {
    render(<ConnectorsPage />);
    await screen.findByText("Connectors");
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    await waitFor(() => expect(api.retryConnector).toHaveBeenCalledWith("c-dead"));
  });

  it("offers a read-only refresh after retry succeeds but the following list read fails", async () => {
    render(<ConnectorsPage />);
    const retry = await screen.findByRole("button", { name: "Retry" });
    api.fetchEnabledConnectors.mockRejectedValueOnce(new Error("list unavailable"));
    fireEvent.click(retry);
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not reload settings/i);
    expect(retry).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Refresh settings" }));
    await waitFor(() => expect(retry).toBeEnabled());
    expect(api.retryConnector).toHaveBeenCalledTimes(1);
  });

  it("shows the empty state when no connector types are discovered", async () => {
    api.fetchAvailableConnectors.mockResolvedValue([]);
    api.fetchEnabledConnectors.mockResolvedValue([]);
    render(<ConnectorsPage />);
    expect(await screen.findByText("No connector types discovered")).toBeInTheDocument();
  });
});

describe("ConnectorsPage — enable flow + ConfigForm", () => {
  it.each(["success", "refusal"])("keeps another connector's draft after an earlier enable %s", async outcome => {
    const second = { ...AVAILABLE[0], metadata: { ...AVAILABLE[0].metadata, id: "other", displayName: "Other" } };
    api.fetchAvailableConnectors.mockResolvedValue([AVAILABLE[0], second]);
    let settle!: () => void;
    api.enableConnector.mockReturnValueOnce(new Promise((resolve, reject) => {
      settle = () => outcome === "success" ? resolve({ success: true, id: "new" }) : reject(new Error("Previous enable failed"));
    }));
    render(<ConnectorsPage />);
    const [firstButton, secondButton] = await screen.findAllByText("Enable");
    fireEvent.click(firstButton);
    fireEvent.click(screen.getByText("Enable Connector"));
    fireEvent.click(secondButton);
    fireEvent.change(screen.getByLabelText(/Host/), { target: { value: "next.invalid" } });
    await act(async () => settle());
    expect(screen.getByLabelText(/Host/)).toHaveValue("next.invalid");
    expect(screen.queryByText("Previous enable failed")).not.toBeInTheDocument();
    expect(api.enableConnector).toHaveBeenCalledTimes(1);
  });

  it.each(["offline", "malformed"])("waits for a fresh list before offering to enable again (%s)", async failure => {
    api.fetchAvailableConnectors.mockResolvedValue([AVAILABLE[0]]);
    render(<ConnectorsPage />);
    fireEvent.click(await screen.findByText("Enable"));
    if (failure === "offline") api.fetchEnabledConnectors.mockRejectedValueOnce(new Error("offline"));
    else api.fetchEnabledConnectors.mockResolvedValueOnce([null]);
    await act(async () => { fireEvent.click(screen.getByText("Enable Connector")); });
    expect(screen.queryByText("Enable")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(/could not refresh/i);
    api.fetchEnabledConnectors.mockResolvedValueOnce([{ ...ENABLED[0], id: "new-1", connectorType: "mqtt" }]);
    fireEvent.click(screen.getByTitle("Refresh"));
    await screen.findByText("Active");
    expect(api.enableConnector).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("locks a direct enable before a nested click reaches the API", async () => {
    render(<ConnectorsPage />);
    fireEvent.click((await screen.findAllByText("Enable"))[0]);
    const submit = screen.getByText("Enable Connector");
    api.enableConnector.mockImplementationOnce(async () => {
      fireEvent.click(submit);
      return { success: true, id: "new" };
    });
    await act(async () => { fireEvent.click(submit); });
    expect(api.enableConnector).toHaveBeenCalledTimes(1);
  });

  it("does not issue follow-up reads on a late enable after leaving the page", async () => {
    let finish!: () => void;
    api.enableConnector.mockReturnValueOnce(new Promise(resolve => {
      finish = () => resolve({ success: true, id: "new-1" });
    }));
    const view = render(<ConnectorsPage />);
    fireEvent.click((await screen.findAllByText("Enable"))[0]);
    fireEvent.click(screen.getByText("Enable Connector"));
    expect(screen.getByLabelText(/Host/)).toBeDisabled();
    view.unmount();
    await act(async () => finish());
    expect(api.fetchEnabledConnectors).toHaveBeenCalledTimes(1);
    expect(api.fetchAvailableConnectors).toHaveBeenCalledTimes(1);
  });

  it.each(["enable", "edit"])("keeps a submitted password out of a rejected %s alert", async action => {
    const edit = action === "edit";
    const request = edit ? api.patchConnectorConfig : api.enableConnector;
    if (edit) api.fetchEnabledConnectors.mockResolvedValue([{ ...ENABLED[0], connectorType: "mqtt" }]);
    request.mockRejectedValueOnce(new Error("Credentials refused for synthetic-password"));
    render(<ConnectorsPage />);
    fireEvent.click((await screen.findAllByText(edit ? "Edit configuration" : "Enable"))[0]);
    fireEvent.change(screen.getByLabelText(/Password/), { target: { value: "synthetic-password" } });
    fireEvent.click(screen.getByText(edit ? "Save configuration" : "Enable Connector"));
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not confirm/i);
    expect(document.body).not.toHaveTextContent("synthetic-password");
    expect(screen.getByLabelText(/Password/)).toHaveValue("synthetic-password");
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("reports an unconfirmed enable and keeps the configuration available", async () => {
    api.enableConnector.mockResolvedValueOnce({ success: false });
    render(<ConnectorsPage />);
    fireEvent.click((await screen.findAllByText("Enable"))[0]);
    fireEvent.change(screen.getByLabelText(/Host/), { target: { value: "test.invalid" } });
    await act(async () => { fireEvent.click(screen.getByText("Enable Connector")); });
    expect(screen.getByRole("alert")).toHaveTextContent(/could not confirm/i);
    expect(screen.getByLabelText(/Host/)).toHaveValue("test.invalid");
    expect(api.enableConnector).toHaveBeenCalledTimes(1);
  });

  it("opens the config form, edits every field type, and enables the connector", async () => {
    render(<ConnectorsPage />);
    await screen.findByText("Connectors");

    // mqtt is the first available card → its Enable button is index 0.
    fireEvent.click(screen.getAllByRole("button", { name: "Enable" })[0]);

    // ConfigForm renders all field types.
    fireEvent.change(screen.getByPlaceholderText("1.2.3.4"), { target: { value: "broker.local" } });
    fireEvent.click(screen.getByRole("button", { name: "TLS" })); // boolean toggle → Enabled
    expect(screen.getByRole("button", { name: "TLS", pressed: true })).toBeInTheDocument();
    fireEvent.change(screen.getByRole("combobox"), { target: { value: "b" } }); // select
    // A multiline text field is a text area that keeps line breaks (a pasted PEM).
    const area = screen.getByLabelText("Trusted certificate");
    expect(area.tagName).toBe("TEXTAREA");
    fireEvent.change(area, { target: { value: "line one\nline two" } });

    fireEvent.click(screen.getByRole("button", { name: "Enable Connector" }));
    await waitFor(() => expect(api.enableConnector).toHaveBeenCalled());
    const [type, cfg] = api.enableConnector.mock.calls[0];
    expect(type).toBe("mqtt");
    expect(cfg).toMatchObject({ host: "broker.local", port: 1883, tls: true, mode: "b", ca: "line one\nline two" });
  });

  it("launches the setup wizard for a connector that requires setup", async () => {
    api.fetchSetupSteps.mockResolvedValue([{ id: "credentials", title: "Credentials", description: STEP_DESC, fields: [{ id: "user", label: "User", type: "text", required: true }] }]);
    render(<ConnectorsPage />);
    await screen.findByText("Connectors");

    // hue requires setup → clicking Enable enables immediately then opens the wizard.
    fireEvent.click(screen.getAllByRole("button", { name: "Enable" })[1]);

    await waitFor(() => expect(api.enableConnector).toHaveBeenCalledWith("hue", {}));
    expect(await screen.findByText("Setup Required")).toBeInTheDocument();
    // Rich description rendering: bold heading + bullet list + paragraph.
    expect(screen.getByText("Prerequisites:")).toBeInTheDocument();
    expect(screen.getByText("Have your account ready")).toBeInTheDocument();
    expect(screen.getByText("Enter your credentials below.")).toBeInTheDocument();
  });
});

describe("ConnectorsPage — SetupWizard", () => {
  async function openWizard(steps: unknown[]) {
    api.fetchSetupSteps.mockResolvedValue(steps);
    api.fetchEnabledConnectors.mockImplementation(async () => api.retryConnector.mock.calls.length
      ? [...ENABLED, { ...ENABLED[0], connectorType: "hue", id: "new-1" }]
      : ENABLED);
    const view = render(<ConnectorsPage />);
    await screen.findByText("Connectors");
    fireEvent.click(screen.getAllByRole("button", { name: "Enable" })[1]); // hue
    await screen.findByText("Setup Required");
    return view;
  }

  it.each(["rejection", "response"])("keeps setup credentials out of a step %s", async failure => {
    const message = "Error for synthetic-password";
    if (failure === "rejection") api.executeConnectorSetupStep.mockRejectedValueOnce(new Error(message));
    else api.executeConnectorSetupStep.mockResolvedValueOnce({ success: false, message });
    await openWizard([{ id: "credentials", title: "Credentials", description: "Sign in",
      fields: [{ id: "pass", label: "Password", type: "password" }] }]);
    fireEvent.change(screen.getByLabelText(/Password/), { target: { value: "synthetic-password" } });
    fireEvent.click(screen.getByText("Continue"));
    expect(await screen.findByRole("alert")).toHaveTextContent(/step failed/i);
    expect(document.body).not.toHaveTextContent("synthetic-password");
    expect(api.patchConnectorConfig).not.toHaveBeenCalled();
  });

  it.each(["idle", "checking", "saving"])("drops setup when switching to read-only during %s without disabling the connector", async phase => {
    let finish!: () => void;
    const pending = new Promise(resolve => { finish = () => resolve({ success: true, complete: true, data: {} }); });
    if (phase === "checking") api.executeConnectorSetupStep.mockReturnValueOnce(pending);
    if (phase === "saving") api.patchConnectorConfig.mockReturnValueOnce(pending);
    const view = await openWizard([{ id: "discover", title: "Discover", description: "Find bridge" }]);
    if (phase !== "idle") await act(async () => { fireEvent.click(screen.getByText("Continue")); });
    demoState.readOnly = true;
    view.rerender(<ConnectorsPage />);
    await act(async () => finish());
    expect(screen.getByText(/Public demo · read only/)).toBeInTheDocument();
    expect(screen.queryByText("Setup Required")).toBeNull();
    expect(screen.queryByText("Continue")).toBeNull();
    expect(api.executeConnectorSetupStep).toHaveBeenCalledTimes(phase === "idle" ? 0 : 1);
    expect(api.patchConnectorConfig).toHaveBeenCalledTimes(phase === "saving" ? 1 : 0);
    expect(api.retryConnector).not.toHaveBeenCalled();
    expect(api.disableConnector).not.toHaveBeenCalled();
  });

  it("keeps the connected instance when the list requested before pairing arrives last", async () => {
    let release!: (instances: unknown[]) => void;
    const pending = new Promise<unknown[]>(resolve => { release = resolve; });
    api.fetchEnabledConnectors.mockResolvedValueOnce(ENABLED).mockReturnValueOnce(pending);
    api.fetchSetupSteps.mockResolvedValue([{ id: "press-button", title: "Press", description: "Press button" }]);
    api.retryConnector.mockImplementationOnce(async () => {
      api.fetchEnabledConnectors.mockResolvedValue([{ ...ENABLED[0], id: "new-1", connectorType: "hue", displayName: "Paired bridge" }]);
      return { success: true };
    });
    render(<ConnectorsPage />);
    await screen.findByText("Connectors");
    fireEvent.click(screen.getAllByRole("button", { name: "Enable" })[1]);
    expect(await screen.findByText("Paired bridge")).toBeInTheDocument();
    await act(async () => { release(ENABLED); });
    expect(screen.getByText("Paired bridge")).toBeInTheDocument();
  });

  it("advances a multi-step wizard and completes on the final step", async () => {
    api.executeConnectorSetupStep
      .mockResolvedValueOnce({ success: true, complete: false, message: "step 1 ok", data: { token: "t" } })
      .mockResolvedValueOnce({ success: true, complete: true, message: "done", data: { token: "t" } });

    await openWizard([
      { id: "credentials", title: "Credentials", description: "Enter creds", fields: [{ id: "user", label: "User", type: "text", required: true }] },
      { id: "confirm", title: "Confirm", description: "Confirm it" },
    ]);

    // Step 1 → Continue advances to step 2.
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(screen.getByText("Confirm it")).toBeInTheDocument());

    // Step 2 → Continue completes: patch config + auto-connect.
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    await waitFor(() => expect(api.patchConnectorConfig).toHaveBeenCalledWith("new-1", expect.objectContaining({ token: "t" })));
    expect(api.retryConnector).toHaveBeenCalledWith("new-1");
    await waitFor(() => expect(screen.queryByText("Setup Required")).not.toBeInTheDocument());
  });

  it("lets a user override a value prefilled by an earlier discovery step", async () => {
    api.executeConnectorSetupStep
      .mockResolvedValueOnce({ success: true, complete: false, message: "found", data: { bridgeIp: "192.168.1.10", token: "t" } })
      .mockResolvedValueOnce({ success: true, complete: true, message: "done", data: {} });

    await openWizard([
      { id: "discover", title: "Discover", description: "Find bridge", fields: [] },
      { id: "choose", title: "Choose", description: "Choose bridge", fields: [{ id: "bridgeIp", label: "Bridge IP", type: "text", required: true }] },
    ]);

    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    // The visible label carries a trailing required marker, hence the regex.
    const input = await screen.findByLabelText(/Bridge IP/);
    expect(input).toHaveValue("192.168.1.10");
    fireEvent.change(input, { target: { value: "192.168.1.20" } });
    fireEvent.click(screen.getByRole("button", { name: "Continue" }));

    await waitFor(() => expect(api.executeConnectorSetupStep).toHaveBeenLastCalledWith(
      "new-1",
      "choose",
      expect.objectContaining({ bridgeIp: "192.168.1.20", token: "t" }),
    ));
  });

  it("surfaces an error message when a step fails", async () => {
    api.executeConnectorSetupStep.mockRejectedValueOnce(new Error("bad creds"));
    await openWizard([{ id: "credentials", title: "Credentials", description: "Enter creds", fields: [] }]);

    fireEvent.click(screen.getByRole("button", { name: "Continue" }));
    expect(await screen.findByText("bad creds")).toBeInTheDocument();
  });

  it("disables the connector when setup is cancelled", async () => {
    await openWizard([{ id: "credentials", title: "Credentials", description: "Enter creds", fields: [] }]);
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(api.disableConnector).toHaveBeenCalledWith("new-1"));
  });

  it("auto-polls a button-press step and completes when the button is detected", async () => {
    api.executeConnectorSetupStep.mockResolvedValue({ complete: true, data: { username: "u" } });
    await openWizard([{ id: "press-button", title: "Press", description: "Press the bridge button" }]);

    // The effect fires an immediate poll; a completing result finishes the wizard.
    await waitFor(() => expect(api.patchConnectorConfig).toHaveBeenCalledWith("new-1", expect.objectContaining({ username: "u" })));
    expect(api.retryConnector).toHaveBeenCalledWith("new-1");
    await waitFor(() => expect(screen.queryByText("Setup Required")).not.toBeInTheDocument());
  });
});

describe("ConnectorsPage — editing, warnings and multiple instances", () => {
  const REMOTE_TYPE = {
    metadata: { id: "aeolus-remote", displayName: "Aeolus Remote", icon: "network", description: "Remote installation", supportedDeviceTypes: ["sensor"], requiresSetup: false, multiInstance: true },
    configSchema: [
      { id: "baseUrl", label: "Remote installation URL", type: "text", required: true },
      { id: "apiKey", label: "API key", type: "password", required: true },
      { id: "pollIntervalSeconds", label: "Poll interval (seconds)", type: "number", required: false, default: 60 },
    ],
  };
  const REMOTE = {
    id: "c-remote", connectorType: "aeolus-remote", displayName: "Aeolus Remote", icon: "network",
    config: { baseUrl: "http://192.168.1.20:3001", apiKey: "********", pollIntervalSeconds: 60 },
    health: { status: "connected", lastSeen: 1_000_000, warnings: ["Plain HTTP: the API key crosses the network unencrypted."] },
    deviceCount: 1, enabled: true,
  };

  beforeEach(() => {
    api.fetchAvailableConnectors.mockResolvedValue([...AVAILABLE, REMOTE_TYPE]);
    api.fetchEnabledConnectors.mockResolvedValue([REMOTE]);
  });

  it("shows a standing warning on the card", async () => {
    render(<ConnectorsPage />);
    expect(await screen.findByText(/crosses the network unencrypted/)).toBeInTheDocument();
  });

  it("edits a configuration and posts an untouched secret back as the mask", async () => {
    render(<ConnectorsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit configuration" }));
    expect(screen.getByText(/A secret is stored and is never shown/)).toBeInTheDocument();
    fireEvent.change(screen.getByLabelText(/Poll interval/), { target: { value: "30" } });
    fireEvent.click(screen.getByRole("button", { name: "Save configuration" }));
    await waitFor(() => expect(api.patchConnectorConfig).toHaveBeenCalledWith("c-remote", { baseUrl: "http://192.168.1.20:3001", apiKey: "********", pollIntervalSeconds: 30 }));
    await waitFor(() => expect(screen.queryByRole("button", { name: "Save configuration" })).not.toBeInTheDocument());
  });

  const other = { ...REMOTE, id: "other", displayName: "Other remote" };

  function deferredAction() {
    let resolve!: () => void;
    let reject!: (error: Error) => void;
    const promise = new Promise<{ success: true }>((ok, fail) => { resolve = () => ok({ success: true }); reject = fail; });
    return { promise, resolve, reject };
  }

  it.each([
    ["another connector", "success"],
    ["another connector", "failure"],
    ["the same connector reopened", "success"],
    ["the same connector reopened", "failure"],
  ])("preserves a draft for %s after an earlier save returns %s", async (target, outcome) => {
    const first = deferredAction();
    api.patchConnectorConfig.mockReturnValueOnce(first.promise);
    api.fetchEnabledConnectors.mockResolvedValue([REMOTE, other]);
    render(<ConnectorsPage />);
    fireEvent.click((await screen.findAllByText("Edit configuration"))[0]);
    fireEvent.click(screen.getByText("Save configuration"));
    expect(api.patchConnectorConfig).toHaveBeenCalledWith(REMOTE.id, REMOTE.config);

    const switching = target === "another connector";
    if (!switching) fireEvent.click(screen.getByText("Cancel"));
    fireEvent.click(screen.getAllByText("Edit configuration")[0]);
    fireEvent.change(screen.getByLabelText(/Poll interval/), { target: { value: "17" } });
    await act(async () => {
      if (outcome === "success") first.resolve();
      else first.reject(new Error("Previous save failed"));
    });

    expect(screen.queryByText("Previous save failed")).not.toBeInTheDocument();
    expect(screen.getByLabelText(/Poll interval/)).toHaveValue(17);
    await act(async () => { fireEvent.click(screen.getByText("Save configuration")); });
    expect(api.patchConnectorConfig).toHaveBeenLastCalledWith(switching ? other.id : REMOTE.id,
      { ...REMOTE.config, pollIntervalSeconds: 17 });
    expect(api.patchConnectorConfig).toHaveBeenCalledTimes(2);
  });

  it("retains edits made while the submitted version is saving", async () => {
    const first = deferredAction();
    api.patchConnectorConfig.mockReturnValueOnce(first.promise);
    render(<ConnectorsPage />);
    fireEvent.click(await screen.findByText("Edit configuration"));
    fireEvent.click(screen.getByText("Save configuration"));
    fireEvent.change(screen.getByLabelText(/Poll interval/), { target: { value: "42" } });
    await act(async () => first.resolve());
    expect(screen.getByLabelText(/Poll interval/)).toHaveValue(42);
    expect(screen.getByText("Save configuration")).toBeEnabled();
    expect(api.patchConnectorConfig).toHaveBeenCalledExactlyOnceWith(REMOTE.id, REMOTE.config);
  });

  it.each(["save", "disable"])("keeps the outstanding %s locked when another connector finishes", async (pending) => {
    const save = deferredAction();
    const disable = deferredAction();
    api.patchConnectorConfig.mockReturnValueOnce(save.promise);
    api.disableConnector.mockReturnValueOnce(disable.promise);
    api.fetchEnabledConnectors.mockResolvedValue([REMOTE, other]);
    render(<ConnectorsPage />);
    fireEvent.click((await screen.findAllByText("Edit configuration"))[0]);
    fireEvent.click(screen.getByText("Save configuration"));
    const [disableFirst, disableOther] = screen.getAllByRole("button", { name: "Disable" });
    fireEvent.click(disableOther);
    expect(api.disableConnector).toHaveBeenCalledWith(other.id);

    if (pending === "save") {
      await act(async () => disable.resolve());
      expect(screen.getByText("Save configuration")).toBeDisabled();
      expect(disableFirst).toBeDisabled();
      fireEvent.click(screen.getByText("Save configuration"));
      fireEvent.click(disableFirst);
      await act(async () => save.resolve());
    } else {
      await act(async () => save.resolve());
      expect(disableOther).toBeDisabled();
      fireEvent.click(disableOther);
      await act(async () => disable.resolve());
    }
    expect(api.patchConnectorConfig).toHaveBeenCalledTimes(1);
    expect(api.disableConnector).toHaveBeenCalledTimes(1);
  });

  it.each(["Save configuration", "Disable"])("locks %s before a second click can reach the API", async label => {
    render(<ConnectorsPage />);
    fireEvent.click(await screen.findByText("Edit configuration"));
    const button = screen.getByRole("button", { name: label });
    const request = label === "Disable" ? api.disableConnector : api.patchConnectorConfig;
    // Deliver a second click before the first handler can render its disabled state.
    request.mockImplementationOnce(async () => {
      fireEvent.click(button);
      return { success: true };
    });
    await act(async () => { fireEvent.click(button); });
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("retires the disabled instance's controls even when refreshing the list fails", async () => {
    render(<ConnectorsPage />);
    fireEvent.click(await screen.findByText("Edit configuration"));
    api.fetchEnabledConnectors.mockRejectedValueOnce(new Error("refresh unavailable"));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Disable" })); });
    expect(api.disableConnector).toHaveBeenCalledExactlyOnceWith(REMOTE.id);
    expect(screen.queryByRole("button", { name: "Disable" })).not.toBeInTheDocument();
    expect(screen.queryByText("Save configuration")).not.toBeInTheDocument();
  });

  it.each(["slow", "failed"])("locks saved settings until a fresh list replaces a %s read", async outcome => {
    const fresh = { ...REMOTE, config: { ...REMOTE.config, pollIntervalSeconds: 17 } };
    render(<ConnectorsPage />);
    fireEvent.click(await screen.findByText("Edit configuration"));
    fireEvent.change(screen.getByLabelText(/Poll interval/), { target: { value: "17" } });
    fireEvent.change(screen.getByLabelText(/API key/), { target: { value: "fixture-secret" } });
    const list = deferredAction();
    api.fetchEnabledConnectors.mockReturnValueOnce(list.promise.then(() => [fresh]));
    await act(async () => { fireEvent.click(screen.getByText("Save configuration")); });
    expect(screen.getByText("Edit configuration")).toBeDisabled();
    expect(screen.getByText(/configuration saved/i)).toBeInTheDocument();
    if (outcome === "failed") {
      await act(async () => list.reject(new Error("fixture-secret")));
      expect(screen.getByRole("alert")).toHaveTextContent(/configuration saved/i);
      expect(screen.queryByText(/fixture-secret/)).not.toBeInTheDocument();
      expect(screen.getByText("Edit configuration")).toBeDisabled();
      api.fetchEnabledConnectors.mockResolvedValueOnce([fresh]);
      await act(async () => { fireEvent.click(screen.getByText("Refresh settings")); });
    } else {
      await act(async () => list.resolve());
    }
    fireEvent.click(screen.getByText("Edit configuration"));
    expect(screen.getByLabelText(/Poll interval/)).toHaveValue(17);
    expect(screen.getByLabelText(/API key/)).toHaveValue("********");
    expect(api.patchConnectorConfig).toHaveBeenCalledTimes(1);
  });

  it("merges a reopened draft with the saved settings without resending the former value", async () => {
    const first = deferredAction();
    api.patchConnectorConfig.mockReturnValueOnce(first.promise);
    render(<ConnectorsPage />);
    fireEvent.click(await screen.findByText("Edit configuration"));
    fireEvent.change(screen.getByLabelText(/Poll interval/), { target: { value: "17" } });
    fireEvent.click(screen.getByText("Save configuration"));
    fireEvent.click(screen.getByText("Cancel"));
    fireEvent.click(screen.getByText("Edit configuration"));
    fireEvent.change(screen.getByLabelText(/Remote installation URL/), { target: { value: "https://example.invalid" } });
    api.fetchEnabledConnectors.mockResolvedValueOnce([{ ...REMOTE, config: { ...REMOTE.config, pollIntervalSeconds: 17 } }]);
    await act(async () => first.resolve());
    expect(screen.getByLabelText(/Poll interval/)).toHaveValue(17);
    expect(screen.getByLabelText(/Remote installation URL/)).toHaveValue("https://example.invalid");
    await act(async () => { fireEvent.click(screen.getByText("Save configuration")); });
    expect(api.patchConnectorConfig).toHaveBeenLastCalledWith(REMOTE.id,
      { ...REMOTE.config, baseUrl: "https://example.invalid", pollIntervalSeconds: 17 });
  });

  it.each(["Disable", "Retry"])("reports a refused %s only on the affected instance", async action => {
    api.fetchEnabledConnectors.mockResolvedValue([REMOTE, { ...other, health: { status: "disconnected", lastSeen: 0 } }]);
    const request = action === "Disable" ? api.disableConnector : api.retryConnector;
    request.mockRejectedValueOnce(new Error("private error detail"));
    render(<ConnectorsPage />);
    const button = (await screen.findAllByRole("button", { name: action })).at(-1)!;
    await act(async () => { fireEvent.click(button); });
    expect(screen.getByRole("alert")).toHaveTextContent(/Other remote/);
    expect(screen.queryByText(/private error detail/)).not.toBeInTheDocument();
    expect(button).toBeEnabled();
    await act(async () => { fireEvent.click(button); });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it.each(["Disable", "Retry", "Save configuration"])("keeps the controls after an unconfirmed %s", async action => {
    api.fetchEnabledConnectors.mockResolvedValue([{ ...REMOTE, health: { status: "disconnected", lastSeen: 0 } }]);
    const request = action === "Disable" ? api.disableConnector : action === "Retry" ? api.retryConnector : api.patchConnectorConfig;
    request.mockResolvedValueOnce({ success: false });
    render(<ConnectorsPage />);
    if (action === "Save configuration") fireEvent.click(await screen.findByText("Edit configuration"));
    const button = await screen.findByRole("button", { name: action });
    await act(async () => { fireEvent.click(button); });
    expect(screen.getByRole("alert")).toHaveTextContent(/could not/i);
    expect(screen.getByRole("button", { name: action })).toBeEnabled();
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("refreshes paused health after a failed save without replaying a secret or replacing a newer draft", async () => {
    const save = deferredAction();
    api.patchConnectorConfig.mockReturnValueOnce(save.promise);
    render(<ConnectorsPage />);
    fireEvent.click(await screen.findByText("Edit configuration"));
    fireEvent.change(screen.getByLabelText(/API key/), { target: { value: "fixture-secret" } });
    fireEvent.click(screen.getByText("Save configuration"));
    fireEvent.change(screen.getByLabelText(/Poll interval/), { target: { value: "17" } });
    api.fetchEnabledConnectors.mockResolvedValueOnce([{
      ...REMOTE, health: { status: "disconnected", lastSeen: 0, errorMessage: "Connector paused. Check settings." },
    }]);
    await act(async () => save.reject(new Error("private response fixture-secret")));
    expect(await screen.findByText(/Connector paused/)).toBeVisible();
    expect(screen.getByLabelText(/Poll interval/)).toHaveValue(17);
    expect(screen.queryByText(/fixture-secret/)).not.toBeInTheDocument();
    expect(api.patchConnectorConfig).toHaveBeenCalledTimes(1);
    expect(api.retryConnector).not.toHaveBeenCalled();
  });

  it("shows why an edit was refused and keeps the form open", async () => {
    api.patchConnectorConfig.mockRejectedValueOnce(new Error("staleAfterSeconds must be at least pollIntervalSeconds"));
    render(<ConnectorsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit configuration" }));
    fireEvent.click(screen.getByRole("button", { name: "Save configuration" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("staleAfterSeconds must be at least pollIntervalSeconds");
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("button", { name: "Save configuration" })).not.toBeInTheDocument();
  });

  it("lets another instance of a multi-instance type be enabled, and reports a refused enable", async () => {
    api.enableConnector.mockRejectedValueOnce(new Error("baseUrl must use https or http"));
    render(<ConnectorsPage />);
    expect(await screen.findByText("1 active")).toBeInTheDocument();
    const enableButtons = screen.getAllByRole("button", { name: /^Enable$/ });
    fireEvent.click(enableButtons[enableButtons.length - 1]!);
    fireEvent.click(screen.getByRole("button", { name: "Enable Connector" }));
    expect(await screen.findByRole("alert")).toHaveTextContent("baseUrl must use https or http");
  });
});
describe("guided remote connection", () => {
  const path = "/api/exposed/v1/farm/tank";
  const config = { baseUrl: "https://north.lan", endpointPath: path, apiKey: "********", displayName: "North tank" };
  const remote = {
    metadata: { id: "aeolus-remote", displayName: "Aeolus Remote", icon: "network", description: "Remote", supportedDeviceTypes: ["sensor"], requiresSetup: false, multiInstance: true },
    configSchema: [
      { id: "baseUrl", label: "Site", type: "text", required: true },
      { id: "endpointPath", label: "Route", type: "text", required: true },
      { id: "displayName", label: "Name", type: "text" },
      { id: "apiKey", label: "API key", type: "password", required: true },
      { id: "displayFields", label: "Dashboard fields", type: "text", multiline: true },
      { id: "requireSourceTime", label: "Require sample time", type: "boolean", default: false },
      { id: "maxResponseKiB", label: "Response limit", type: "number", default: 64 },
    ],
  };

  beforeEach(() => {
    api.fetchAvailableConnectors.mockResolvedValue([remote]);
    api.fetchEnabledConnectors.mockResolvedValue([{
      ...ENABLED[0], id: "north", connectorType: "aeolus-remote", displayName: "Aeolus Remote", config,
    }]);
  });

  it("splits a published URL locally, warns about duplicates and submits only schema fields", async () => {
    render(<ConnectorsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Enable" }));
    const input = screen.getByLabelText("Published GET URL");
    const apply = screen.getByRole("button", { name: "Use URL" });
    for (const url of ["https://user:pass@north.lan" + path, "https://north.lan" + path + "?secret=abc",
      "https://north.lan" + path + "#bad", "https://north.lan" + path + "/../bad", "https://north.lan/other"]) {
      fireEvent.change(input, { target: { value: url } });
      expect(apply).toBeDisabled();
      expect(screen.getByRole("button", { name: "Enable Connector" })).toBeDisabled();
    }
    fireEvent.change(input, { target: { value: "https://NORTH.lan:443" + path } });
    fireEvent.click(apply);
    expect(screen.getByText(/already connected/)).toBeInTheDocument();
    expect(screen.getByLabelText(/Site/)).toHaveValue(config.baseUrl);
    expect(screen.getByLabelText(/Route/)).toHaveValue(path);
    expect(api.enableConnector).not.toHaveBeenCalled();
    fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Mirror" } });
    fireEvent.change(screen.getByLabelText(/API key/), { target: { value: "fixture-key" } });
    expect(screen.queryByText(/fixture-key/)).not.toBeInTheDocument();
    const displayFields = "tank.level | Tank | %\npump.running";
    fireEvent.change(screen.getByLabelText("Dashboard fields"), { target: { value: displayFields } });
    fireEvent.click(screen.getByRole("button", { name: "Enable Connector" }));
    await waitFor(() => expect(api.enableConnector).toHaveBeenCalledWith("aeolus-remote", {
      ...config, displayFields, displayName: "Mirror", apiKey: "fixture-key", requireSourceTime: false, maxResponseKiB: 64,
    }));
  });

  it("shows the plaintext warning and transport options before enabling HTTP", async () => {
    render(<ConnectorsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Enable" }));
    const options = screen.getByText(/Certificates, HTTP/).closest("details");
    expect(options).not.toHaveAttribute("open");
    fireEvent.change(screen.getByLabelText(/Site/), { target: { value: "http://north.lan" } });
    expect(options).toHaveAttribute("open");
    expect(screen.getByText(/key and readings unencrypted/)).toBeInTheDocument();
  });

  it("binds confirmation to the edited target and keeps the masked key", async () => {
    render(<ConnectorsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Edit configuration" }));
    const save = screen.getByRole("button", { name: "Save configuration" });
    expect(save).toBeEnabled();
    fireEvent.change(screen.getByLabelText(/Site/), { target: { value: "https://south.lan" } });
    expect(save).toBeDisabled();
    fireEvent.click(screen.getByRole("checkbox"));
    expect(save).toBeEnabled();
    fireEvent.change(screen.getByLabelText(/Route/), { target: { value: path + "/new" } });
    expect(save).toBeDisabled();
    expect(api.patchConnectorConfig).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("checkbox"));
    fireEvent.click(save);
    await waitFor(() => expect(api.patchConnectorConfig).toHaveBeenCalledWith("north", {
      ...config, baseUrl: "https://south.lan", endpointPath: path + "/new",
    }));
  });

  it("keeps the preview local and hides active origins in the read-only demo", async () => {
    demoState.readOnly = true;
    render(<ConnectorsPage />);
    fireEvent.click(await screen.findByRole("button", { name: "Explore config" }));
    expect(screen.queryByText(/north.lan/)).toBeNull();
    expect(screen.getByRole("button", { name: /Demo preview/ })).toBeDisabled();
    expect(api.enableConnector).not.toHaveBeenCalled();
  });
});
