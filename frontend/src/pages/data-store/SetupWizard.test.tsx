// Exercise the wizard through the same store and tab switch as the Data page.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, fireEvent } from "@testing-library/react";
import { DataExplorer } from "./DataExplorer";
import { useDataStoreStore } from "../../store/data-store-store";
import { useAuthStore } from "../../store/auth-store";

const demo = vi.hoisted(() => ({ readOnly: false }));
vi.mock("../../hooks/useReadOnlyDemo", () => ({ useReadOnlyDemo: () => demo.readOnly }));

const defaults = { enabled: true, maxStorageMb: 500, maxRecordsPerCollection: 100000, maxCollections: 50 };
const enable = vi.fn<() => Promise<Response>>();
const read = vi.fn<() => Promise<Response>>();
const http = vi.fn<typeof fetch>();
const state = useDataStoreStore.getState;
const button = (name: string) => screen.getByRole("button", { name });
const click = (name: string) => fireEvent.click(button(name));
const submit = "Enable historical Collections";
const change = (from: string, to: string) => fireEvent.change(screen.getByDisplayValue(from), { target: { value: to } });
const requests = () => http.mock.calls.filter(([url]) => /\/(config|enable)$/.test(String(url)));
const methods = () => requests().map(([, init]) => init?.method ?? "GET");

async function open() {
  const page = render(<DataExplorer />);
  click("Storage Settings");
  await screen.findByRole("button", { name: submit });
  return page;
}

function deferred() {
  let finish!: (reply: Response) => void;
  const promise = new Promise<Response>(resolve => { finish = resolve; });
  return { promise, respond: async (reply: Response) => act(async () => finish(reply)) };
}

describe("SetupWizard", () => {
  beforeEach(() => {
    demo.readOnly = false;
    useAuthStore.setState(useAuthStore.getInitialState(), true);
    useDataStoreStore.setState({ ...useDataStoreStore.getInitialState(), config: { ...defaults, enabled: false } }, true);
    enable.mockReset().mockImplementation(async () => Response.json({ success: true }));
    read.mockReset().mockImplementation(async () => Response.json(defaults));
    http.mockReset().mockImplementation(async url => {
      if (String(url).endsWith("/enable")) return enable();
      if (String(url).endsWith("/config")) return read();
      if (String(url).endsWith("/stats")) return Response.json({ estimatedStorageMb: 23 });
      return Response.json([]);
    });
    vi.stubGlobal("fetch", http);
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each(["conflict", "refresh"])("shows the retained limits when disabled setup changes during a %s", async scenario => {
    useDataStoreStore.setState({ config: { ...defaults, enabled: false, revision: 2, maxRecordsPerCollection: 140000 } });
    read.mockResolvedValueOnce(Response.json({ ...defaults, enabled: false, revision: 3, maxRecordsPerCollection: 170000 }));
    await open();
    change("140000", "1000");
    if (scenario === "conflict") {
      enable.mockResolvedValueOnce(new Response(null, { status: 409 }));
      click(submit);
      expect(await screen.findByRole("alert")).toHaveTextContent(/Storage settings changed.*1000/);
    } else {
      await act(() => state().fetchConfig());
    }
    await screen.findByDisplayValue("170000");
    expect(methods()).toEqual(scenario === "conflict" ? ["POST", "GET"] : ["GET"]);
  });

  it("keeps the other admin's limits when setup loses a race", async () => {
    useDataStoreStore.setState({ config: { ...defaults, enabled: false, revision: 2 } });
    enable.mockResolvedValueOnce(new Response(null, { status: 409 }));
    read.mockResolvedValueOnce(Response.json({ ...defaults, maxCollections: 70, revision: 3 }));
    await open();
    click(submit);
    expect(await screen.findByRole("alert")).toHaveTextContent(/Storage settings changed/);
    expect(screen.getByDisplayValue("70")).toBeInTheDocument();
    expect(methods()).toEqual(["POST", "GET"]);
    expect(new Headers(requests()[0][1]?.headers).get("If-Match")).toBe('"2"');
  });

  it("shows the history estimate and defaults without claiming to measure hardware or database size", async () => {
    await open();
    expect(screen.getByRole("heading", { name: "Record historical observations" })).toBeInTheDocument();
    expect(screen.getByText("What this enables")).toBeInTheDocument();
    expect(screen.queryByText(/disk available|total ram|current db|detected tier|GB free|23 MB/i)).toBeNull();
    expect(http.mock.calls.filter(([url]) => String(url).endsWith("/stats"))).toHaveLength(1);
    expect(screen.getByLabelText("Estimated history budget (MB)")).toHaveAccessibleDescription(/200 bytes per record.*disk use can be higher/i);
    expect(screen.getByLabelText("Estimated history budget (MB)")).toHaveValue(500);
    expect(screen.getByText(/Shared Automation State is already available/i)).toBeInTheDocument();
    expect(screen.queryByText(/two storage modes/i)).toBeNull();
  });

  it("resets all three limits to the standard defaults", async () => {
    await open();
    change("500", "123");
    change("100000", "1200");
    change("50", "25");
    expect(screen.getByDisplayValue("123")).toBeInTheDocument();
    click("Reset to defaults");
    expect(screen.getByDisplayValue("500")).toBeInTheDocument();
    expect(screen.getByDisplayValue("100000")).toBeInTheDocument();
    expect(screen.getByDisplayValue("50")).toBeInTheDocument();
  });

  it("sends all limits even when unchanged, then switches to the verified settings", async () => {
    await open();
    click(submit);
    await screen.findByRole("button", { name: "Save Changes" });
    expect(methods()).toEqual(["POST", "GET"]);
    expect(String(requests()[0][0])).toMatch(/\/api\/data-store\/enable$/);
    expect(JSON.parse(requests()[0][1]!.body as string)).toEqual(defaults);
    expect(screen.queryByText(submit)).toBeNull();
  });

  it("preserves newer limits set by another admin after enable succeeds and the config read fails", async () => {
    read.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    await open();
    change("100000", "1000");
    click(submit);
    await screen.findByRole("button", { name: "Refresh configuration" });
    expect(screen.getByRole("alert")).toHaveTextContent(/enabled.*could not refresh/i);
    expect(JSON.parse(requests()[0][1]!.body as string).maxRecordsPerCollection).toBe(1000);
    expect(button(submit)).toBeDisabled();
    click("Collections");
    click("Storage Settings");
    expect(button(submit)).toBeDisabled();
    expect(screen.getByLabelText("Max Records Per Collection")).toHaveValue(1000);
    click("Refresh configuration");
    await screen.findByRole("button", { name: "Save Changes" });
    expect(screen.getByLabelText("Max Records Per Collection")).toHaveValue(100000);
    expect(methods()).toEqual(["POST", "GET", "GET"]);
  });

  it.each(["lost", "malformed", "server failure"])("only re-reads configuration after an uncertain enable (%s)", async failure => {
    if (failure === "lost") enable.mockRejectedValueOnce(new Error("raw transport detail"));
    else enable.mockResolvedValueOnce(Response.json({ error: "raw server detail" }, { status: failure === "malformed" ? 200 : 500 }));
    read.mockResolvedValueOnce(Response.json({ enabled: true }));
    await open();
    click(submit);
    await screen.findByRole("button", { name: "Refresh configuration" });
    expect(screen.getByRole("alert")).toHaveTextContent(/could not confirm/i);
    expect(screen.queryByText(/raw.*detail/)).toBeNull();
    expect(button(submit)).toBeDisabled();
    click("Refresh configuration");
    await screen.findByRole("button", { name: "Save Changes" });
    expect(screen.getByRole("alert")).toHaveTextContent(/could not confirm/i);
    expect(screen.queryByText("Configuration updated successfully")).toBeNull();
    expect(methods()).toEqual(["POST", "GET", "GET"]);
  });

  it("keeps both parts of enable locked across tab changes and nested clicks", async () => {
    const receipt = deferred();
    const config = deferred();
    enable.mockReturnValueOnce(receipt.promise);
    read.mockReturnValueOnce(config.promise);
    await open();
    const submitButton = button(submit);
    act(() => { submitButton.click(); submitButton.click(); });
    expect(methods()).toEqual(["POST"]);
    click("Collections");
    click("Storage Settings");
    expect(button("Reset to defaults")).toBeDisabled();
    expect(screen.getByDisplayValue("500")).toBeDisabled();
    await receipt.respond(Response.json({ success: true }));
    expect(button(submit)).toBeDisabled();
    await config.respond(Response.json(defaults));
    expect(button("Save Changes")).toBeDisabled();
    expect(methods()).toEqual(["POST", "GET"]);
  });

  it("does not assume success or automatically enable again when a fresh read still says disabled", async () => {
    enable.mockRejectedValueOnce(new Error("lost reply"));
    read.mockResolvedValueOnce(Response.json({ ...defaults, enabled: false }));
    await open();
    click(submit);
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not confirm.*disabled/i);
    expect(button(submit)).toBeEnabled();
    expect(methods()).toEqual(["POST", "GET"]);
    click(submit);
    await screen.findByRole("button", { name: "Save Changes" });
    expect(methods()).toEqual(["POST", "GET", "POST", "GET"]);
  });

  it("reports a refusal without copying the raw server error into the wizard", async () => {
    enable.mockResolvedValueOnce(Response.json({ error: "raw detail" }, { status: 403 }));
    await open();
    click(submit);
    expect(await screen.findByRole("alert")).toHaveTextContent(/permission/i);
    expect(screen.queryByText("raw detail")).toBeNull();
    expect(button(submit)).toBeEnabled();
    expect(methods()).toEqual(["POST"]);
  });

  it("never preloads a refused setup draft into settings enabled elsewhere", async () => {
    enable.mockResolvedValueOnce(Response.json({}, { status: 400 }));
    await open();
    change("100000", "1000");
    click(submit);
    expect(await screen.findByRole("alert")).toHaveTextContent(/refused/i);
    await act(() => state().fetchConfig());
    expect(screen.getByLabelText("Max Records Per Collection")).toHaveValue(100000);
    expect(button("Save Changes")).toBeDisabled();
    expect(methods()).toEqual(["POST", "GET"]);
  });

  it("rejects a stale setup action when the current store is already enabled", async () => {
    await open();
    const old = state().config!;
    await act(() => state().fetchConfig());
    await act(() => state().saveConfig(old, { ...defaults, maxRecordsPerCollection: 1000 }, "enable"));
    await act(() => state().saveConfig(state().config!, { ...defaults, maxRecordsPerCollection: 1000 }, "enable"));
    expect(methods()).toEqual(["GET"]);
    expect(state().config).toEqual(defaults);
  });

  it("does not submit invalid limits or enable a read-only demo", async () => {
    demo.readOnly = true;
    const page = await open();
    change("500", "700");
    expect(screen.getByDisplayValue("700")).toBeInTheDocument();
    expect(button(submit)).toBeDisabled();
    page.unmount();
    demo.readOnly = false;
    await open();
    change("50", "1.25");
    expect(button(submit)).toBeDisabled();
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(requests()).toEqual([]);
  });

  it("retires an enable receipt after an account change", async () => {
    const reply = deferred();
    enable.mockReturnValueOnce(reply.promise);
    const page = await open();
    click(submit);
    page.unmount();
    useAuthStore.setState({ user: { id: "new", username: "new", role: "admin", groupId: null }, isAuthenticated: true });
    await reply.respond(Response.json({ success: true }));
    expect(methods()).toEqual(["POST"]);
    expect(state().config).toBeNull();
    expect(requests()[0][1]?.signal?.aborted).toBe(true);
  });
});
