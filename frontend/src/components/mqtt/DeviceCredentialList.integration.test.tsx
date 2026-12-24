import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { authFetch } from "../../lib/auth-fetch";
import { useMqttProvisioningStore } from "../../store/mqtt-provisioning-store";
import DeviceCredentialList from "./DeviceCredentialList";

vi.mock("../../lib/auth-fetch", () => ({ authFetch: vi.fn() }));
vi.mock("../../lib/env", () => ({ API_URL: "http://test.invalid" }));

const api = vi.mocked(authFetch);
const store = useMqttProvisioningStore;
const created = { id: "new", username: "dev_new", deviceName: "Sensor", password: "dummy-once" };
const listed = { id: "new", username: "dev_new", deviceName: "Sensor", createdAt: 100 };
const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
const methods = () => api.mock.calls.map(([, init]) => init?.method ?? "GET");

function pendingRequest() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  return { promise, resolve };
}

async function mountEmpty() {
  render(<DeviceCredentialList />);
  await waitFor(() => expect(api).toHaveBeenCalledTimes(1));
  await screen.findByText("No device credentials yet");
  const input = screen.getByPlaceholderText("Device name");
  fireEvent.change(input, { target: { value: " Sensor " } });
  return input.closest("form")!;
}

describe("DeviceCredentialList with the provisioning store", () => {
  beforeEach(() => {
    api.mockReset();
    store.setState(store.getInitialState(), true);
  });

  afterEach(() => { vi.restoreAllMocks(); });

  it("shows the one-time password before refresh finishes and retries only the list on failure", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const refresh = pendingRequest();
    api.mockResolvedValueOnce(reply([])).mockResolvedValueOnce(reply(created, 201))
      .mockReturnValueOnce(refresh.promise).mockResolvedValueOnce(reply([listed]));
    const form = await mountEmpty();
    fireEvent.submit(form);
    await waitFor(() => expect(methods()).toEqual(["GET", "POST", "GET"]));
    expect(await screen.findByText(created.password)).toBeInTheDocument();
    expect(screen.queryByText("No device credentials yet")).not.toBeInTheDocument();
    await act(async () => refresh.resolve(reply({ error: created.password }, 503)));
    expect(screen.getByText(created.password)).toBeInTheDocument();
    expect(JSON.stringify(store.getState())).not.toContain(created.password);
    expect(warn).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.queryByText(created.password)).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(/credential list/i);
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    await screen.findByText(listed.username);
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.queryByText(created.password)).not.toBeInTheDocument();
    expect(methods()).toEqual(["GET", "POST", "GET", "GET"]);
  });

  it("blocks duplicate submissions and leaves the name intact if creation cannot be confirmed", async () => {
    const write = pendingRequest();
    api.mockResolvedValueOnce(reply([])).mockReturnValueOnce(write.promise);
    const form = await mountEmpty();
    fireEvent.submit(form);
    fireEvent.submit(form);
    expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
    await act(async () => write.resolve(reply({ error: created.password }, 503)));
    expect(await screen.findByRole("alert")).toHaveTextContent(/creation/i);
    expect(screen.queryByText(created.password)).not.toBeInTheDocument();
    expect(screen.getByPlaceholderText("Device name")).toHaveValue(" Sensor ");
    expect(screen.queryByText("No device credentials yet")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
    expect(methods()).toEqual(["GET", "POST"]);

    // The server may have committed the create before returning the error.
    api.mockResolvedValueOnce(reply([listed]));
    fireEvent.click(screen.getByRole("button", { name: /refresh list/i }));
    await screen.findByText(listed.username);
    expect(screen.queryByText("Credential Created")).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Create" })).toBeEnabled();
    expect(methods()).toEqual(["GET", "POST", "GET"]);
  });

  it("requires a usable create response and valid metadata before permitting another write", async () => {
    api.mockResolvedValueOnce(reply([])).mockResolvedValueOnce(reply({ ...created, password: "" }, 201))
      .mockResolvedValueOnce(reply([{}])).mockResolvedValueOnce(reply([{ ...listed, createdAt: 1e20 }]))
      .mockResolvedValueOnce(reply([listed]));
    fireEvent.submit(await mountEmpty());
    await screen.findByRole("alert");
    expect(screen.queryByText("Credential Created")).not.toBeInTheDocument();
    for (let i = 0; i < 2; i++) {
      await act(async () => { fireEvent.click(screen.getByRole("button", { name: "Refresh list" })); });
      expect(screen.getByRole("alert")).toHaveTextContent(/could not refresh/i);
      expect(screen.getByRole("button", { name: "Create" })).toBeDisabled();
      expect(screen.queryByText("Invalid Date")).not.toBeInTheDocument();
    }
    fireEvent.click(screen.getByRole("button", { name: "Refresh list" }));
    await screen.findByText(listed.username);
    expect(methods()).toEqual(["GET", "POST", "GET", "GET", "GET"]);
  });

  it("does not assume revocation on a negative acknowledgement", async () => {
    vi.spyOn(window, "confirm").mockReturnValue(true);
    api.mockResolvedValueOnce(reply([listed])).mockResolvedValueOnce(reply({ success: false }));
    render(<DeviceCredentialList />);
    fireEvent.click(await screen.findByTitle("Revoke credential for Sensor"));
    expect(await screen.findByRole("alert")).toHaveTextContent(/revocation/i);
    expect(store.getState().credentials).toEqual([listed]);
  });

  it("shows an unconfirmed revocation until a metadata read verifies the current list", async () => {
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    vi.spyOn(window, "confirm").mockReturnValue(true);
    api.mockResolvedValueOnce(reply([listed])).mockResolvedValueOnce(reply({ error: created.password }, 503))
      .mockResolvedValueOnce(reply([]));
    render(<DeviceCredentialList />);
    fireEvent.click(await screen.findByTitle("Revoke credential for Sensor"));
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not confirm credential revocation/i);
    expect(screen.queryByText(created.password)).not.toBeInTheDocument();
    expect(screen.queryByText(listed.username)).not.toBeInTheDocument();
    expect(warn).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: /refresh list/i }));
    await screen.findByText("No device credentials yet");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(methods()).toEqual(["GET", "DELETE", "GET"]);
  });

  it("ignores pre-mutation reads that resolve after an unconfirmed create", async () => {
    const stale = pendingRequest();
    api.mockReturnValueOnce(stale.promise).mockRejectedValueOnce(new Error("response lost"));
    render(<DeviceCredentialList />);
    await waitFor(() => expect(api).toHaveBeenCalledTimes(1));
    fireEvent.change(screen.getByPlaceholderText("Device name"), { target: { value: "Sensor" } });
    fireEvent.click(screen.getByRole("button", { name: "Create" }));
    await screen.findByRole("alert");
    await act(async () => stale.resolve(reply([])));
    expect(screen.queryByText("No device credentials yet")).not.toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(/could not confirm credential creation/i);
    expect(methods()).toEqual(["GET", "POST"]);
  });

  it("stores only documented metadata even if a list response contains extra fields", async () => {
    api.mockResolvedValueOnce(reply([{ ...listed, password: created.password }]));
    await store.getState().fetchCredentials();
    expect(store.getState().credentials).toEqual([listed]);
    expect(JSON.stringify(store.getState())).not.toContain(created.password);
  });

  it.each([200, 503])("ignores an older GET (%i) after creation refreshed the list", async status => {
    const old = pendingRequest();
    api.mockReturnValueOnce(old.promise).mockResolvedValueOnce(reply(created, 201))
      .mockResolvedValueOnce(reply([listed]));
    const initial = store.getState().fetchCredentials();
    await waitFor(() => expect(api).toHaveBeenCalledTimes(1));
    await store.getState().createCredential("Sensor");
    await waitFor(() => expect(store.getState().credentials).toEqual([listed]));
    old.resolve(reply([], status));
    await initial;
    expect(store.getState().credentials).toEqual([listed]);
    expect(store.getState().credentialListStatus).toBe("ready");
  });

  it("prevents a delayed pre-revocation snapshot from restoring a revoked row", async () => {
    const old = pendingRequest();
    store.setState({ credentials: [listed] });
    api.mockReturnValueOnce(old.promise).mockResolvedValueOnce(reply({ success: true }))
      .mockResolvedValueOnce(reply([]));
    const initial = store.getState().fetchCredentials();
    await waitFor(() => expect(api).toHaveBeenCalledTimes(1));
    await store.getState().revokeCredential(listed.id);
    old.resolve(reply([listed]));
    await initial;
    await waitFor(() => expect(store.getState().loading).toBe(false));
    expect(store.getState().credentials).toEqual([]);
  });
});
