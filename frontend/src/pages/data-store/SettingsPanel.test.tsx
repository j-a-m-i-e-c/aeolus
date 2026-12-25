// Use the real store. A pending write and its confirmation read must survive
// leaving Storage Settings even though the form itself unmounts.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { useDataStoreStore, type DataStoreConfig } from "../../store/data-store-store";
import { useAuthStore } from "../../store/auth-store";
import { SettingsPanel } from "./SettingsPanel";
import { DataExplorer } from "./DataExplorer";

const demoState = vi.hoisted(() => ({ readOnly: false }));
vi.mock("../../hooks/useReadOnlyDemo", () => ({ useReadOnlyDemo: () => demoState.readOnly }));

const original = { enabled: true, maxStorageMb: 500, maxRecordsPerCollection: 100000, maxCollections: 50 };
const state = useDataStoreStore.getState;
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const change = (from: string, to: string) => fireEvent.change(screen.getByDisplayValue(from), { target: { value: to } });
const http = vi.fn<typeof fetch>();
const writes = () => http.mock.calls.filter(([, init]) => init?.method === "PUT");
const methods = () => http.mock.calls.map(([, init]) => init?.method ?? "GET");
const success = () => Response.json({ success: true });

function holdReply() {
  let finish!: (reply: Response) => void;
  http.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
  return async (reply: Response) => act(async () => finish(reply));
}

function editStorage() {
  change("500", "800");
  click("Save Changes");
}

describe("SettingsPanel", () => {
  beforeEach(() => {
    demoState.readOnly = false;
    http.mockReset();
    vi.stubGlobal("fetch", http);
    useAuthStore.setState(useAuthStore.getInitialState(), true);
    useDataStoreStore.setState({ ...useDataStoreStore.getInitialState(), config: { ...original }, enabled: true }, true);
  });

  afterEach(() => vi.unstubAllGlobals());

  it("shows current limits and the rejected proposal without replaying a stale save", async () => {
    useDataStoreStore.setState({ config: { ...original, revision: 4 } });
    http.mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockResolvedValueOnce(Response.json({ ...original, maxStorageMb: 650, revision: 5 }));
    render(<SettingsPanel />);
    editStorage();
    click("Apply Changes");
    expect(await screen.findByRole("alert")).toHaveTextContent(/Storage settings changed.*800/);
    expect(screen.getByDisplayValue("650")).toBeInTheDocument();
    expect(methods()).toEqual(["PUT", "GET"]);
    expect(new Headers(writes()[0][1]?.headers).get("If-Match")).toBe('"4"');
    expect(button("Save Changes")).toBeDisabled();
  });

  it("keeps the write locked if a conflict refresh loses its revision", async () => {
    useDataStoreStore.setState({ config: { ...original, revision: 4 } });
    http.mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockResolvedValueOnce(Response.json(original));
    render(<SettingsPanel />);
    editStorage();
    click("Apply Changes");
    await screen.findByRole("button", { name: "Refresh configuration" });
    expect(button("Save Changes")).toBeDisabled();
    expect(methods()).toEqual(["PUT", "GET"]);
  });

  it("initializes the form and keeps Save disabled until a value changes", () => {
    render(<SettingsPanel />);
    expect(screen.getByLabelText("Estimated history budget (MB)")).toHaveAccessibleDescription(/200 bytes per record.*disk use can be higher/i);
    expect(screen.getByDisplayValue("500")).toBeInTheDocument();
    expect(screen.getByDisplayValue("100000")).toBeInTheDocument();
    expect(screen.getByDisplayValue("50")).toBeInTheDocument();
    expect(button("Save Changes")).toBeDisabled();
    change("500", "800");
    expect(button("Save Changes")).toBeEnabled();
  });

  it("keeps configuration fields explorable but unsaveable in the public demo", () => {
    demoState.readOnly = true;
    render(<SettingsPanel />);
    change("500", "800");
    expect(screen.getByDisplayValue("800")).toBeInTheDocument();
    expect(button("Demo preview · not saved")).toBeDisabled();
    expect(http).not.toHaveBeenCalled();
  });

  it("shows a before/after diff, supports Cancel and requires fresh confirmation after further edits", () => {
    render(<SettingsPanel />);
    editStorage();
    expect(screen.getByText("Confirm Configuration Change")).toBeInTheDocument();
    expect(screen.getByText("500 MB")).toBeInTheDocument();
    expect(screen.getByText("800 MB")).toBeInTheDocument();
    click("Cancel");
    expect(screen.queryByText("Confirm Configuration Change")).toBeNull();
    click("Save Changes");
    change("800", "700");
    expect(screen.queryByText("Apply Changes")).toBeNull();
    expect(http).not.toHaveBeenCalled();
  });

  it("submits only the approved reduction, refreshes and shows success", async () => {
    http.mockResolvedValueOnce(success()).mockResolvedValueOnce(Response.json({ ...original, maxRecordsPerCollection: 5000 }));
    render(<SettingsPanel />);
    change("100000", "5000");
    click("Save Changes");
    expect(screen.getByText(/existing collections may trigger FIFO eviction/)).toBeInTheDocument();
    click("Apply Changes");
    await screen.findByText("Configuration updated successfully");
    expect(String(http.mock.calls[0][0])).toMatch(/\/api\/data-store\/config$/);
    expect(methods()).toEqual(["PUT", "GET"]);
    expect(JSON.parse(writes()[0][1]!.body as string)).toEqual({ maxRecordsPerCollection: 5000 });
    expect(button("Save Changes")).toBeDisabled();
  });

  it("cannot silently roll back the record ceiling after a saved change, failed refresh and tab switch", async () => {
    const server: DataStoreConfig = { ...original, maxRecordsPerCollection: 1000 };
    useDataStoreStore.setState({ config: { ...server } });
    let failRead = true;
    http.mockImplementation(async (url, init) => {
      if (String(url).endsWith("/config")) {
        if (init?.method === "PUT") {
          Object.assign(server, JSON.parse(init.body as string));
          return success();
        }
        return failRead ? Response.json({}, { status: 503 }) : Response.json(server);
      }
      return Response.json(String(url).endsWith("/stats") ? { totalRecords: 0, totalCollections: 0, totalBucketEntries: 0 } : []);
    });
    await act(async () => { render(<DataExplorer />); });
    click("Storage Settings");
    change("1000", "100000");
    click("Save Changes");
    click("Apply Changes");
    await screen.findByRole("button", { name: "Refresh configuration" });
    expect(server.maxRecordsPerCollection).toBe(100000);
    click("Collections");
    click("Storage Settings");
    expect(screen.getByRole("alert")).toHaveTextContent(/configuration saved.*could not refresh/i);
    expect(button("Save Changes")).toBeDisabled();
    failRead = false;
    click("Refresh configuration");
    await screen.findByDisplayValue("100000");
    expect(writes()).toHaveLength(1);
    change("50", "60");
    click("Save Changes");
    expect(screen.queryByText(/existing collections may trigger FIFO eviction/)).toBeNull();
    click("Apply Changes");
    await waitFor(() => expect(state().config?.maxCollections).toBe(60));
    expect(JSON.parse(writes()[1][1]!.body as string)).toEqual({ maxCollections: 60 });
    expect(server.maxRecordsPerCollection).toBe(100000);
  });

  it.each(["lost", "malformed", "server error"])("locks an uncertain change across remounts and recovers by GET only (%s)", async failure => {
    if (failure === "lost") http.mockRejectedValueOnce(new Error("raw transport"));
    else http.mockResolvedValueOnce(Response.json({ success: false, error: "raw server" }, { status: failure === "malformed" ? 200 : 503 }));
    http.mockResolvedValueOnce(Response.json({ enabled: true }));
    const { unmount } = render(<SettingsPanel />);
    editStorage();
    click("Apply Changes");
    await screen.findByRole("button", { name: "Refresh configuration" });
    unmount();
    render(<SettingsPanel />);
    expect(screen.getByRole("alert")).toHaveTextContent(/could not confirm/i);
    expect(screen.queryByText(/raw server|raw transport|Configuration updated successfully/)).toBeNull();
    expect(screen.getByDisplayValue("500")).toBeDisabled();
    http.mockResolvedValueOnce(Response.json({ ...original, maxStorageMb: 800 }));
    click("Refresh configuration");
    expect(await screen.findByDisplayValue("800")).toBeEnabled();
    expect(button("Save Changes")).toBeDisabled();
    expect(screen.getByRole("alert")).toHaveTextContent(/could not confirm/i);
    expect(methods()).toEqual(["PUT", "GET", "GET"]);
  });

  it("distinguishes an acknowledged change from a newer server value", async () => {
    http.mockResolvedValueOnce(success()).mockResolvedValueOnce(Response.json({ ...original, maxStorageMb: 900 }));
    render(<SettingsPanel />);
    editStorage();
    click("Apply Changes");
    expect(await screen.findByRole("alert")).toHaveTextContent(/current limits differ/i);
    expect(screen.getByDisplayValue("900")).toBeInTheDocument();
    expect(screen.queryByText("Configuration updated successfully")).toBeNull();
    expect(button("Save Changes")).toBeDisabled();
    expect(methods()).toEqual(["PUT", "GET"]);
  });

  it("cannot unlock a failed refresh with an older response", async () => {
    http.mockResolvedValueOnce(success());
    const old = holdReply();
    render(<SettingsPanel />);
    editStorage();
    click("Apply Changes");
    await waitFor(() => expect(methods()).toEqual(["PUT", "GET"]));
    http.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await act(() => state().fetchConfig());
    await old(Response.json(original));
    expect(screen.getByRole("alert")).toHaveTextContent(/could not refresh/i);
    expect(button("Save Changes")).toBeDisabled();
    expect(screen.getByDisplayValue("500")).toBeDisabled();
    expect(writes()).toHaveLength(1);
  });

  it("keeps a refused draft, hides response details and avoids an unnecessary read", async () => {
    http.mockResolvedValueOnce(Response.json({ error: "raw server detail" }, { status: 403 }));
    render(<SettingsPanel />);
    editStorage();
    click("Apply Changes");
    expect(await screen.findByRole("alert")).toHaveTextContent(/permission/i);
    expect(screen.queryByText(/raw server detail/)).toBeNull();
    expect(screen.getByDisplayValue("800")).toBeEnabled();
    expect(methods()).toEqual(["PUT"]);
  });

  it("blocks nested submissions and keeps a pending change locked across remounts", async () => {
    const acknowledge = holdReply();
    const read = holdReply();
    const { unmount } = render(<SettingsPanel />);
    editStorage();
    const apply = button("Apply Changes");
    act(() => { apply.click(); apply.click(); });
    expect(writes()).toHaveLength(1);
    unmount();
    render(<SettingsPanel />);
    expect(screen.getAllByRole("spinbutton").every(field => field.hasAttribute("disabled"))).toBe(true);
    await acknowledge(success());
    expect(button("Save Changes")).toBeDisabled();
    await read(Response.json({ ...original, maxStorageMb: 800 }));
    expect(screen.getByDisplayValue("800")).toBeEnabled();
    expect(methods()).toEqual(["PUT", "GET"]);
  });

  it("retires a confirmed write on group change before it can start another read", async () => {
    const user = { id: "1", username: "user", role: "admin" as const, groupId: "old" };
    useAuthStore.setState({ user, isAuthenticated: true });
    useDataStoreStore.setState({ config: { ...original }, enabled: true });
    const reply = holdReply();
    const { unmount } = render(<SettingsPanel />);
    editStorage();
    click("Apply Changes");
    unmount();
    useAuthStore.setState({ user: { ...user, groupId: "new" } });
    await reply(success());
    expect(methods()).toEqual(["PUT"]);
    expect(state().config).toBeNull();
    expect(http.mock.calls[0][1]?.signal?.aborted).toBe(true);
  });

  it("retires the old confirmation on a fresh read while keeping the edited field", async () => {
    render(<SettingsPanel />);
    editStorage();
    http.mockResolvedValueOnce(Response.json({ ...original, maxRecordsPerCollection: 250000 }));
    await act(() => state().fetchConfig());
    expect(screen.queryByText("Apply Changes")).toBeNull();
    expect(screen.getByDisplayValue("800")).toBeInTheDocument();
    expect(screen.getByDisplayValue("250000")).toBeInTheDocument();
    click("Save Changes");
    http.mockResolvedValueOnce(success()).mockResolvedValueOnce(Response.json({ ...original, maxStorageMb: 800, maxRecordsPerCollection: 250000 }));
    click("Apply Changes");
    await screen.findByText("Configuration updated successfully");
    expect(JSON.parse(writes()[0][1]!.body as string)).toEqual({ maxStorageMb: 800 });
  });

  it.each([["500", "10001"], ["100000", "3.5"], ["50", "0"]])("blocks an invalid change of %s to %s", (from, value) => {
    render(<SettingsPanel />);
    change(from, value);
    expect(button("Save Changes")).toBeDisabled();
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(http).not.toHaveBeenCalled();
  });
});
