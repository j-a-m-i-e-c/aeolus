// The Data page still serves Shared State when history is disabled (ADR-0016).
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { useDataStoreStore } from "../store/data-store-store";
import { DataStorePage } from "./DataStorePage";

vi.mock("./data-store/DataExplorer", () => ({
  DataExplorer: () => <div>data-explorer-stub</div>,
}));

const http = vi.fn<typeof fetch>();
const enabled = { enabled: true, maxStorageMb: 500, maxRecordsPerCollection: 100000, maxCollections: 50 };
const disabled = { enabled: false, maxStorageMb: 0, maxRecordsPerCollection: 0, maxCollections: 0 };

describe("DataStorePage", () => {
  beforeEach(() => {
    useDataStoreStore.setState(useDataStoreStore.getInitialState(), true);
    vi.stubGlobal("fetch", http.mockReset());
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each([enabled, disabled])("loads the explorer on mount with history enabled=$enabled", async config => {
    http.mockResolvedValueOnce(Response.json(config));
    render(<DataStorePage />);
    expect(screen.getByText("Loading Data…")).toBeInTheDocument();
    await screen.findByText("data-explorer-stub");
    expect(http).toHaveBeenCalledOnce();
    expect(useDataStoreStore.getState().enabled).toBe(config.enabled);
  });

  it.each(["offline", "malformed", "server error"])("recovers a failed first read with GET only (%s)", async failure => {
    if (failure === "offline") http.mockRejectedValueOnce(new Error("offline"));
    else http.mockResolvedValueOnce(Response.json({ enabled: true }, { status: failure === "malformed" ? 200 : 503 }));
    http.mockResolvedValueOnce(Response.json(enabled));
    render(<DataStorePage />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not load/i);
    expect(screen.queryByText("Loading Data…")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Refresh configuration" }));
    await screen.findByText("data-explorer-stub");
    expect(http.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["GET", "GET"]);
    expect(http.mock.calls.every(([url]) => String(url).endsWith("/api/data-store/config"))).toBe(true);
  });
});
