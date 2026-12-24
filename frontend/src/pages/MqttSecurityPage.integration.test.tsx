import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { authFetch } from "../lib/auth-fetch";
import { useMqttProvisioningStore as store } from "../store/mqtt-provisioning-store";
import MqttSecurityPage from "./MqttSecurityPage";

const session = vi.hoisted(() => ({ id: "first", readOnly: false }));
vi.mock("../lib/auth-fetch", () => ({ authFetch: vi.fn() }));
vi.mock("../lib/env", () => ({ API_URL: "" }));
vi.mock("../hooks/useReadOnlyDemo", () => ({ useReadOnlyDemo: () => session.readOnly }));
vi.mock("../store/auth-store", () => ({
  useAuthStore: (select: (state: { user: typeof session }) => unknown) => select({ user: session }),
}));

const api = vi.mocked(authFetch);
const methods = () => api.mock.calls.map(([, init]) => init?.method ?? "GET");
const reply = (value: unknown, status = 200) => new Response(JSON.stringify(value), { status });
const shared = (password: string) => ({
  level: "shared_password", brokerManagementAvailable: true, backendConnected: true,
  sharedCredential: { username: "fixture", password },
});
const open = { level: "open", brokerManagementAvailable: true, backendConnected: true, sharedCredential: null };

function hold() {
  let resolve!: (response: Response) => void;
  const promise = new Promise<Response>(done => { resolve = done; });
  return { promise, release: (response: Response) => act(async () => { resolve(response); }) };
}

async function mountShared() {
  api.mockResolvedValueOnce(reply(shared("fixture-old")));
  const view = render(<MqttSecurityPage />);
  await screen.findByText("fixture-old");
  return view;
}

beforeEach(() => {
  store.setState(store.getInitialState(), true);
  api.mockReset();
  vi.spyOn(window, "confirm").mockReturnValue(true);
  session.id = "first";
  session.readOnly = false;
});

afterEach(() => { vi.restoreAllMocks(); });

it.each(["password", "level"])("requires a fresh status after a lost %s acknowledgement without replaying the change", async operation => {
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  await mountShared();
  api.mockResolvedValueOnce(reply({ error: "fixture-private" }, 503));
  fireEvent.click(screen.getByText(operation === "password" ? "Regenerate Password" : "Open"));
  expect(await screen.findByRole("alert")).toHaveTextContent(/could not confirm/i);
  expect(document.body).not.toHaveTextContent(/fixture-(private|old)/);
  expect(warn).not.toHaveBeenCalled();
  expect(store.getState().sharedCredential).toBeNull();
  expect(screen.queryByText("Regenerate Password")).toBeNull();
  expect(screen.queryByText("Open")).toBeNull();
  api.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(reply(shared("fixture-new")));
  fireEvent.click(screen.getByRole("button", { name: /refresh status/i }));
  expect(await screen.findByRole("alert")).toHaveTextContent(/could not confirm/i);
  fireEvent.click(screen.getByRole("button", { name: /refresh status/i }));
  await screen.findByText("fixture-new");
  expect(screen.getByRole("status")).toHaveTextContent(/saved settings/i);
  expect(methods()).toEqual(["GET", operation === "password" ? "POST" : "PUT", "GET", "GET"]);
});

it.each([
  ["Regenerate Password", { password: "fixture-private" }],
  ["Open", shared("fixture-private")],
  ["Per-Device", { ...open, level: "per_device", backendConnected: "yes" }],
] as const)("rejects an invalid %s acknowledgement", async (action, body) => {
  await mountShared();
  api.mockResolvedValueOnce(reply(body));
  fireEvent.click(screen.getByText(action));
  expect(await screen.findByRole("alert")).toHaveTextContent(/could not confirm/i);
  expect(document.body).not.toHaveTextContent(/fixture-(private|old)/);
});

it("cannot restore an older panel's credential after a new status arrives", async () => {
  const stale = hold();
  api.mockReturnValueOnce(stale.promise).mockResolvedValueOnce(reply(open));
  const view = render(<MqttSecurityPage />);
  await waitFor(() => expect(api).toHaveBeenCalledTimes(1));
  view.unmount();
  render(<MqttSecurityPage />);
  await screen.findByText("Open");
  await stale.release(reply(shared("fixture-old")));
  expect(store.getState().sharedCredential).toBeNull();
  expect(screen.queryByText("fixture-old")).toBeNull();
});

it.each(["unmount", "change user", "read-only"])("hides existing credentials on %s even if the new read fails", async transition => {
  const view = await mountShared();
  api.mockResolvedValueOnce(reply({}, 503));
  if (transition === "unmount") {
    view.unmount();
    render(<MqttSecurityPage />);
  } else {
    if (transition === "read-only") session.readOnly = true;
    else session.id = "second";
    view.rerender(<MqttSecurityPage />);
  }
  expect(screen.queryByText("fixture-old")).toBeNull();
  expect(await screen.findByRole("alert")).toHaveTextContent(/status/i);
  expect(store.getState().sharedCredential).toBeNull();
  expect(screen.queryByText("Open")).toBeNull();
});

it("waits for an in-flight regeneration when returning, then reads the saved state", async () => {
  const view = await mountShared();
  const write = hold();
  api.mockReturnValueOnce(write.promise).mockResolvedValueOnce(reply(open));
  fireEvent.click(screen.getByText("Regenerate Password"));
  await waitFor(() => expect(methods()).toEqual(["GET", "POST"]));
  view.unmount();
  render(<MqttSecurityPage />);
  expect(screen.queryByText("fixture-old")).toBeNull();
  await write.release(reply({ username: "fixture", password: "fixture-retired" }));
  await screen.findByText("Open");
  expect(store.getState().sharedCredential).toBeNull();
  expect(methods()).toEqual(["GET", "POST", "GET"]);
});

it("keeps writes and copy controls unavailable during a security change", async () => {
  await mountShared();
  const pending = hold();
  api.mockReturnValueOnce(pending.promise);
  fireEvent.click(screen.getByText("Open"));
  expect(screen.queryByText("fixture-old")).toBeNull();
  expect(screen.queryByRole("button", { name: /copy password/i })).toBeNull();
  await pending.release(reply({ level: "open", sharedCredential: null, backendConnected: true }));
  expect(await screen.findByText("Shared Password")).toBeInTheDocument();
  expect(store.getState().brokerManagementAvailable).toBe(true);
  expect(methods()).toEqual(["GET", "PUT"]);
});

it("never mounts device credentials or regeneration controls in a read-only preview", async () => {
  session.readOnly = true;
  api.mockResolvedValueOnce(reply({ ...open, level: "per_device" }));
  render(<MqttSecurityPage />);
  fireEvent.click(await screen.findByText("Shared Password"));
  expect(await screen.findByText(/Demo preview/)).toBeInTheDocument();
  expect(screen.queryByText("Device Credentials")).toBeNull();
  expect(methods()).toEqual(["GET"]);
});

it("drops old device metadata when leaving per-device mode", async () => {
  api.mockResolvedValueOnce(reply({ ...open, level: "per_device" }))
    .mockResolvedValueOnce(reply([{ deviceName: "Sensor", id: "a", username: "device-fixture", createdAt: 30 }]))
    .mockResolvedValueOnce(reply({ level: "open", backendConnected: true, sharedCredential: null }));
  render(<MqttSecurityPage />);
  await screen.findByText("device-fixture");
  fireEvent.click(screen.getByText("Open"));
  await waitFor(() => expect(store.getState().level).toBe("open"));
  expect(store.getState().credentials).toEqual([]);
  expect(store.getState().credentialListStatus).toBe("idle");
});

it("never delivers a prior session's one-time receipt or requests its metadata on return", async () => {
  const creating = hold();
  api.mockResolvedValueOnce(reply({ ...open, level: "per_device" }))
    .mockResolvedValueOnce(reply([])).mockReturnValueOnce(creating.promise).mockResolvedValueOnce(reply(open));
  const view = render(<MqttSecurityPage />);
  await screen.findByText("No device credentials yet");
  fireEvent.change(screen.getByPlaceholderText("Device name"), { target: { value: "Sensor" } });
  fireEvent.click(screen.getByText("Create"));
  expect(methods()).toEqual(["GET", "GET", "POST"]);
  session.id = "second";
  view.rerender(<MqttSecurityPage />);
  await creating.release(reply({ id: "one", deviceName: "Sensor", username: "fixture", password: "secret-once" }));
  await screen.findByText("Open");
  expect(document.body).not.toHaveTextContent("secret-once");
  expect(methods()).toEqual(["GET", "GET", "POST", "GET"]);
  expect(api.mock.calls.at(-1)?.[0]).toBe("/api/mqtt/provisioning/status");
});
