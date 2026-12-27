import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, screen, act, fireEvent } from "@testing-library/react";
import { useConfigurationInvalidationStore } from "../../store/configuration-invalidation-store";
import { useDataStoreStore, type DataRecord } from "../../store/data-store-store";
import { useAuthStore } from "../../store/auth-store";
import { authFetch } from "../../lib/auth-fetch";
import { TabViewContext } from "../tabs/tab-view";
import { DataCollectionPane } from "./DataCollectionPane";

vi.mock("../../lib/auth-fetch", () => ({ authFetch: vi.fn() }));

const request = vi.mocked(authFetch);
const store = useDataStoreStore.getState;
const pane = (collection = "temps") => <DataCollectionPane config={{ collection }} />;

function snapshot(records: DataRecord[]) {
  return Response.json({ records, total: records.length });
}

function record(id: number, collection = "temps", timestamp = 1_700_000_000_000 + id * 10): DataRecord {
  return { id, collection, payload: { temp: id }, tags: {}, timestamp };
}

function hold() {
  let resolve!: (response: Response) => void;
  request.mockReturnValueOnce(new Promise<Response>(finish => { resolve = finish; }));
  return async (response: Response) => { await act(async () => { resolve(response); }); };
}

function live(row: DataRecord) {
  store().addRealtimeRecord(row.collection, row);
}

function values() {
  return screen.queryAllByRole("row").map(row => JSON.parse(row.lastElementChild!.textContent!).temp);
}

describe("DataCollectionPane", () => {
  beforeEach(() => {
    request.mockReset();
    useDataStoreStore.setState(useDataStoreStore.getInitialState(), true);
  });

  it("only opens a linked generation and never shows replacement rows while checking it", async () => {
    const scoped = (generation?: number) => <TabViewContext.Provider value={{ tabId: "water", name: "Water", resources: {
      deviceIds: [], projectIds: [], homeProjectIds: [], warnings: [],
      collections: generation ? [{ name: "temps", generation }] : [],
    } }}>{pane()}</TabViewContext.Provider>;
    const { rerender } = render(scoped());
    expect(screen.getByText(/unavailable here/)).toBeInTheDocument();
    expect(request).not.toHaveBeenCalled();
    const reject = hold();
    rerender(scoped(3));
    expect(request).toHaveBeenCalledWith(expect.stringContaining("&tabGeneration=3"), expect.anything());
    act(() => live(record(42)));
    expect(values()).toEqual([]);
    await reject(new Response(null, { status: 409 }));
    expect(screen.getByRole("alert")).toHaveTextContent("Tab resources");
    act(() => live(record(43)));
    expect(values()).toEqual([]);
    request.mockResolvedValueOnce(snapshot([record(44)]));
    rerender(scoped(4));
    expect(await screen.findByText(/"temp":44/)).toBeInTheDocument();
    expect(values()).toEqual([44]);
    const replace = hold();
    act(() => useConfigurationInvalidationStore.getState().noteReconcile());
    act(() => live(record(45)));
    expect(values()).toEqual([]);
    await replace(new Response(null, { status: 409 }));
    expect(screen.getByRole("alert")).toHaveTextContent("Tab resources");
  });

  it("shows a prompt when no collection is configured", () => {
    render(<DataCollectionPane config={{}} />);
    expect(screen.getByText(/Configure a collection/i)).toBeInTheDocument();
    expect(request).not.toHaveBeenCalled();
  });

  it("renders recent records and appends only matching live records", async () => {
    request.mockResolvedValueOnce(snapshot([record(22), record(21)]));
    render(pane());
    expect(await screen.findByText(/"temp":21/)).toBeInTheDocument();
    expect(screen.getByText(/"temp":22/)).toBeInTheDocument();
    expect(request).toHaveBeenCalledWith(
      expect.stringContaining("/api/data-store/collections/temps/records?limit=25"),
      expect.objectContaining({ signal: expect.any(AbortSignal) }),
    );
    act(() => { live(record(23)); live(record(24, "other")); });
    expect(values()).toEqual([23, 22, 21]);
  });

  it("uses an empty snapshot instead of a cached record from before this view opened", async () => {
    live(record(8));
    const finish = hold();
    await act(async () => { render(pane()); });
    expect(values()).toEqual([]);
    await finish(snapshot([]));
    expect(screen.getByText("No records yet.")).toBeInTheDocument();
  });

  it("never shows the old rows under another heading and cancels superseded or unmounted reads", async () => {
    request.mockResolvedValueOnce(snapshot([record(1)]));
    const late = hold();
    const current = hold();
    const view = render(pane());
    await screen.findByText(/"temp":1/);
    view.rerender(pane("rain/room"));
    expect(screen.getByText("rain/room")).toBeInTheDocument();
    expect(values()).toEqual([]);
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    expect(request.mock.calls[1][0]).toContain("rain%2Froom/records");
    view.rerender(pane());
    expect(request.mock.calls[1][1]?.signal?.aborted).toBe(true);
    await current(snapshot([record(3)]));
    await late(snapshot([record(2, "rain/room")]));
    expect(values()).toEqual([3]);
    view.unmount();
    expect(request.mock.calls[2][1]?.signal?.aborted).toBe(true);
  });

  it("merges every batched arrival, backfill and overlap while the initial read is pending", async () => {
    const finish = hold();
    await act(async () => { render(pane()); });
    act(() => {
      live(record(4)); live(record(6, "temps", record(2).timestamp + 5)); live(record(5));
      live(record(8, "other")); live(record(4));
    });
    expect(values()).toEqual([5, 4, 6]);
    await finish(snapshot([record(4), record(3), record(2)]));
    expect(values()).toEqual([5, 4, 3, 6, 2]);
    act(() => { live(record(5)); live(record(7, "temps", record(1).timestamp)); });
    expect(values()).toEqual([5, 4, 3, 6, 2, 7]);
    expect(request).toHaveBeenCalledTimes(1);
  });

  it("caps the merged and live head at 25 unique rows in descending timestamp order", async () => {
    const finish = hold();
    await act(async () => { render(pane()); });
    act(() => { for (let id = 2; id <= 40; id++) live(record(id)); });
    await finish(snapshot([record(3), record(3), record(1)]));
    act(() => { live(record(41, "temps", 1)); live(record(39)); });
    expect(values()).toEqual(Array.from({ length: 25 }, (_, index) => 40 - index));
    expect(screen.getByText("25 recent")).toBeInTheDocument();
  });

  it.each([
    ["wrong collection", { records: [record(1, "private")], total: 1 }],
    ["missing records", {}],
    ["contradictory total", { records: [record(1)], total: 0 }],
    ["missing first page", { records: [], total: 2 }],
    ["short first page", { records: [record(1)], total: 2 }],
    ["invalid date", { records: [record(2, "temps", 9e15)], total: 1 }],
    ["malformed payload", { records: [{ ...record(1), payload: null }], total: 1 }],
    ["bad id", { records: [{ ...record(1), id: "1" }], total: 1 }],
    ["incomplete list", { records: [record(1), null], total: 2 }],
  ])("warns about %s without rendering a partial or false empty state", async (_, body) => {
    request.mockResolvedValueOnce(Response.json(body));
    await act(async () => { render(pane()); });
    expect(screen.getByRole("alert")).toHaveTextContent(/unable to load/i);
    expect(values()).toEqual([]);
    expect(screen.queryByText("No records yet.")).not.toBeInTheDocument();
    expect(screen.queryByText("0 recent")).not.toBeInTheDocument();
  });

  it.each(["offline", "503"])("preserves only new live records after %s and permits a fresh read", async failure => {
    live(record(1));
    if (failure === "offline") request.mockRejectedValueOnce(new Error("fixture-private"));
    else request.mockResolvedValueOnce(Response.json({ records: [record(2)], total: 1 }, { status: 503 }));
    await act(async () => { render(pane()); });
    act(() => { live(record(3)); });
    expect(values()).toEqual([3]);
    expect(screen.getByRole("alert")).not.toHaveTextContent("fixture-private");
    request.mockResolvedValueOnce(snapshot([record(4)]));
    await act(async () => { fireEvent.click(screen.getByRole("button", { name: /retry/i })); });
    expect(values()).toEqual([4]);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("clears a refused read and does not replay cached or late records", async () => {
    const finish = hold();
    await act(async () => { render(pane()); });
    act(() => { live(record(1)); });
    await finish(Response.json({ records: [record(2)], total: 1 }, { status: 403 }));
    act(() => { live(record(3)); });
    expect(screen.getByRole("alert")).toBeInTheDocument();
    expect(values()).toEqual([]);

    const retry = hold();
    fireEvent.click(screen.getByRole("button", { name: /retry/i }));
    act(() => { live(record(5)); });
    expect(values()).toEqual([]);
    await retry(snapshot([record(4)]));
    expect(values()).toEqual([5, 4]);
  });

  it("retires rows across a grant change even if only the pane has loaded data", async () => {
    const user = { id: "u", username: "user", role: "user" as const, groupId: "a" };
    useAuthStore.setState({ user, isAuthenticated: true });
    try {
      request.mockResolvedValueOnce(snapshot([record(2)]));
      await act(async () => { render(pane()); });
      act(() => useAuthStore.setState({ user: { ...user }, accessToken: "renewed" }));
      expect(values()).toEqual([2]);
      act(() => useAuthStore.setState({ user: { ...user, groupId: "b" } }));
      act(() => { live(record(3)); });
      expect(values()).toEqual([]);
    } finally {
      act(() => useAuthStore.setState(useAuthStore.getInitialState(), true));
    }
  });

  it.each(["delete", "reset"])("clears activity and retires a pending read on %s", async reason => {
    const finish = hold();
    await act(async () => { render(pane()); });
    act(() => { live(record(3)); });
    act(() => {
      if (reason === "delete") store().removeCollection("temps");
      else useAuthStore.setState({ isAuthenticated: true });
    });
    await finish(snapshot([record(1)]));
    expect(values()).toEqual([]);
    expect(request.mock.calls[0][1]?.signal?.aborted).toBe(true);
    if (reason === "delete") {
      act(() => { live(record(4)); });
      expect(values()).toEqual([4]);
    } else {
      act(() => useAuthStore.setState(useAuthStore.getInitialState(), true));
    }
  });

  it("ignores unrelated deletions even when neither collection has been indexed by the store", async () => {
    const late = hold();
    await act(async () => { render(pane()); });
    act(() => { store().removeCollection("other"); });
    expect(screen.getByText("Loading…")).toBeInTheDocument();
    act(() => { store().removeCollection("temps"); });
    await late(snapshot([record(5)]));
    expect(values()).toEqual([]);
    expect(request).toHaveBeenCalledTimes(1);
    expect(screen.getByText("No records yet.")).toBeInTheDocument();
  });

  it("clears a loaded snapshot even on repeated removal and ignores invalid live data", async () => {
    store().removeCollection("temps");
    request.mockResolvedValueOnce(snapshot([record(2)]));
    render(pane());
    await screen.findByText(/"temp":2/);
    act(() => {
      live(record(3, "temps", 9e15));
      store().addRealtimeRecord("temps", record(4, "wrong"));
      store().removeCollection("other");
    });
    expect(values()).toEqual([2]);
    act(() => { store().removeCollection("temps"); });
    expect(values()).toEqual([]);
  });

  it("deduplicates a snapshot and drops older arrivals already evicted by a newer snapshot", async () => {
    const finish = hold();
    await act(async () => { render(pane()); });
    act(() => { live(record(1)); });
    await finish(snapshot([record(3), record(3), record(2)]));
    expect(values()).toEqual([3, 2]);
  });

  it("accepts a full first page of a larger collection", async () => {
    const records = Array.from({ length: 25 }, (_, index) => record(100 - index));
    request.mockResolvedValueOnce(Response.json({ records, total: 100 }));
    await act(async () => { render(pane()); });
    expect(values()).toEqual(records.map(row => row.id));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("renders an empty snapshot as empty", async () => {
    request.mockResolvedValueOnce(snapshot([]));
    render(pane());
    expect(await screen.findByText("No records yet.")).toBeInTheDocument();
  });
});
