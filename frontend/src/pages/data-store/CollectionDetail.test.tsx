// frontend/src/pages/data-store/CollectionDetail.test.tsx — detail view: header actions, edit, delete

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { CollectionDetail } from "./CollectionDetail";
import { CHART_MAX_POINTS, useDataStoreStore } from "../../store/data-store-store";

const mockAuthFetch = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-fetch", () => ({ authFetch: mockAuthFetch }));

const state = useDataStoreStore.getState;
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const change = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
const writes = () => mockAuthFetch.mock.calls.filter(([, init]) => init?.method);
const success = () => Response.json({ success: true });

function holdWrite() {
  let finish!: (result: Response) => void;
  mockAuthFetch.mockReturnValueOnce(new Promise<Response>(resolve => { finish = resolve; }));
  return async (result: Response) => act(async () => finish(result));
}

// jsdom lacks ResizeObserver, which TimeSeriesChart relies on.
class ResizeObserverStub {
  observe() {}
  unobserve() {}
  disconnect() {}
}

function makeCollection(overrides: Record<string, unknown> = {}) {
  return {
    name: "energy-daily",
    description: "Daily energy usage",
    retentionDays: 30,
    recordCount: 1200,
    oldestRecord: null,
    newestRecord: Date.now(),
    createdAt: 100,
    updatedAt: Date.now(),
    ...overrides,
  };
}

function record(id: number, payload: Record<string, unknown>, timestamp = id) {
  return { id, collection: "energy-daily", payload, tags: {}, timestamp };
}

describe("CollectionDetail", () => {
  beforeEach(() => {
    vi.stubGlobal("ResizeObserver", ResizeObserverStub);
    useDataStoreStore.setState({
      ...useDataStoreStore.getInitialState(),
      selectedCollection: "energy-daily",
      collections: [makeCollection()],
      fetchRecords: vi.fn().mockResolvedValue(undefined),
      fetchChartRecords: vi.fn().mockResolvedValue(undefined),
    }, true);
    mockAuthFetch.mockReset();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it.each(["save", "delete"])("never silently retargets an open %s to a new revision", async action => {
    useDataStoreStore.setState({ collections: [makeCollection({ revision: 6 })] });
    render(<CollectionDetail />);
    click("Edit");
    change(screen.getByRole("textbox"), "Draft");
    if (action === "delete") click("Delete");
    mockAuthFetch.mockResolvedValueOnce(Response.json([makeCollection({ revision: 7, description: "New" })]));
    await act(() => state().fetchCollections());
    expect(screen.getByRole("alert")).toHaveTextContent(/This collection changed/);
    expect(screen.queryByText("Delete Forever")).toBeNull();
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(screen.getByRole("textbox")).toHaveValue("Draft");
    expect(writes()).toHaveLength(0);
    click("Keep edits for review");
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    expect(writes()).toHaveLength(0);
  });

  it.each(["save", "delete"])("refreshes after a %s conflict without repeating the conditional write", async action => {
    useDataStoreStore.setState({ collections: [makeCollection({ revision: 6 })] });
    mockAuthFetch.mockResolvedValueOnce(new Response(null, { status: 409 }))
      .mockResolvedValueOnce(Response.json([makeCollection({ revision: 7, description: "New" })]));
    render(<CollectionDetail />);
    if (action === "save") {
      click("Edit");
      change(screen.getByRole("textbox"), "Draft");
      click("Save");
    } else {
      click("Delete");
      click("Delete Forever");
    }
    await screen.findByText("New");
    expect(screen.getByRole("alert")).toHaveTextContent(/This collection changed/);
    expect(writes()).toHaveLength(1);
    expect(new Headers(writes()[0][1].headers).get("If-Match")).toBe('"6"');
    expect(screen.queryByText("Delete Forever")).toBeNull();
  });

  it.each(["conflict", "late receipt", "unselected"])("retires same-time replacement data after a %s", async scenario => {
    const old = record(1, { old: true }, 100);
    const replacement = makeCollection({ generation: 7, revision: 7, recordCount: 0, newestRecord: null });
    useDataStoreStore.setState({
      collections: [makeCollection({ generation: 4, revision: 6 })],
      records: [old], recordsTotal: 1, chartRecords: [old], chartTotal: 1,
      latestRecordByCollection: { "energy-daily": old },
    });
    if (scenario === "unselected") {
      state().selectCollection(null);
      mockAuthFetch.mockResolvedValueOnce(Response.json([replacement]));
      await act(() => state().fetchCollections());
    } else {
      render(<CollectionDetail />);
      const finish = holdWrite();
      click("Delete");
      click("Delete Forever");
      mockAuthFetch.mockResolvedValueOnce(Response.json([replacement]));
      if (scenario === "late receipt") await act(() => state().fetchCollections());
      await finish(scenario === "late receipt" ? success() : new Response(null, { status: 409 }));
    }
    await waitFor(() => expect(state().collections).toEqual([replacement]));
    expect(state().selectedCollection).toBeNull();
    expect(state().records).toEqual([]);
    expect(state().chartRecords).toEqual([]);
    expect(state().latestRecordByCollection["energy-daily"]).toBeUndefined();
    expect(state().paneInvalidation).toEqual({ type: "deleted", collection: "energy-daily" });
    if (scenario === "conflict") expect(state().replacedCollection).toBe("energy-daily");
  });

  it("renders nothing when no collection is selected", () => {
    state().selectCollection(null);
    const { container } = render(<CollectionDetail />);
    expect(container).toBeEmptyDOMElement();
  });

  it("renders the collection name, description, and fetches records", () => {
    render(<CollectionDetail />);
    expect(screen.getByText("energy-daily")).toBeInTheDocument();
    expect(screen.getByText("Daily energy usage")).toBeInTheDocument();
    expect(state().fetchRecords).toHaveBeenCalledWith("energy-daily", {
      from: "24h",
      limit: 50,
      offset: 0,
    });
  });

  it("queries the chart over the whole range, not the table's page", () => {
    render(<CollectionDetail />);
    expect(state().fetchChartRecords).toHaveBeenCalledWith("energy-daily", {
      from: "24h",
      maxPoints: CHART_MAX_POINTS,
    });
    // An offset would tie the graph to a table page — the bug this separation fixes.
    expect(vi.mocked(state().fetchChartRecords).mock.calls[0][1]).not.toHaveProperty("offset");
    // A limit would cluster the points at the newest edge of the range instead of
    // spreading them across it.
    expect(vi.mocked(state().fetchChartRecords).mock.calls[0][1]).not.toHaveProperty("limit");
  });

  it("does not re-query the chart when the table changes page", () => {
    render(<CollectionDetail />);
    expect(state().fetchChartRecords).toHaveBeenCalledTimes(1);
    expect(state().fetchRecords).toHaveBeenCalledTimes(1);

    act(() => state().setRecordsPage(2));

    // The table advances to the next window; the graph's dataset is untouched.
    expect(state().fetchRecords).toHaveBeenCalledTimes(2);
    expect(state().fetchRecords).toHaveBeenLastCalledWith("energy-daily", {
      from: "24h",
      limit: 50,
      offset: 100,
    });
    expect(state().fetchChartRecords).toHaveBeenCalledTimes(1);
  });

  it("re-queries both datasets when the time range changes", () => {
    render(<CollectionDetail />);
    act(() => state().setTimeRange("30d"));

    expect(state().fetchChartRecords).toHaveBeenLastCalledWith("energy-daily", {
      from: "30d",
      maxPoints: CHART_MAX_POINTS,
    });
    expect(state().fetchRecords).toHaveBeenLastCalledWith("energy-daily", {
      from: "30d",
      limit: 50,
      offset: 0,
    });
  });

  it("charts the chart dataset rather than the table page", () => {
    // Distinct datasets: only the chart's records may reach the graph.
    useDataStoreStore.setState({
      records: [record(1, { fromTable: 5 })],
      chartRecords: [record(2, { fromChart: 10 }), record(3, { fromChart: 12 })],
      chartTotal: 8421,
    });

    render(<CollectionDetail />);

    expect(screen.getByRole("button", { name: /fromChart/i })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /fromTable/i })).not.toBeInTheDocument();
  });

  it("states how much of the range the chart is drawing", () => {
    useDataStoreStore.setState({
      chartRecords: [record(2, { header: 10 }), record(3, { header: 12 })],
      chartTotal: 8421,
    });
    render(<CollectionDetail />);
    expect(
      screen.getByText("Showing 2 of 8,421 observations over 24 hours"),
    ).toBeInTheDocument();
  });

  // "Showing 1,000 of 8,640 observations over 30 days" read as though the 1,000 points
  // represented the 30 days, when they were the most recent 1,000 of them. A sampled
  // series has to say that it is sampled, and at what spacing.
  it("says a sampled series is sampled, and at what spacing", () => {
    useDataStoreStore.setState({
      chartRecords: [record(2, { header: 10 }), record(3, { header: 12 })],
      chartTotal: 8640,
      timeRange: "30d",
      chartSampling: { bucketMs: 2_592_000, from: 1, to: 2 },
    });
    render(<CollectionDetail />);
    expect(
      screen.getByText(
        "Showing 2 points sampled across 30 days · one per 43.2 min of 8,640 observations",
      ),
    ).toBeInTheDocument();
  });

  it("navigates back via a labelled control that clears the selected collection", () => {
    render(<CollectionDetail />);
    fireEvent.click(screen.getByRole("button", { name: /All collections/i }));
    expect(state().selectedCollection).toBeNull();
  });

  it("opens a new tab for CSV export", () => {
    const openSpy = vi.spyOn(window, "open").mockImplementation(() => null);
    render(<CollectionDetail />);
    fireEvent.click(screen.getByRole("button", { name: /Export CSV/i }));
    expect(openSpy).toHaveBeenCalledTimes(1);
    expect(String(openSpy.mock.calls[0][0])).toMatch(
      /\/api\/data-store\/collections\/energy-daily\/export$/,
    );
  });

  it("toggles the edit panel and saves changes via PATCH", async () => {
    mockAuthFetch.mockResolvedValueOnce(success());
    render(<CollectionDetail />);
    fireEvent.click(screen.getByRole("button", { name: /^Edit$/i }));
    expect(screen.getByText("Edit Collection")).toBeInTheDocument();

    change(screen.getByRole("textbox"), "  ");
    change(screen.getByRole("spinbutton"), "");
    mockAuthFetch.mockResolvedValueOnce(Response.json([makeCollection({ description: "", retentionDays: null })]));
    click("Save");
    await waitFor(() => expect(writes()).toHaveLength(1));
    const [url, options] = writes()[0];
    expect(String(url)).toMatch(/\/api\/data-store\/collections\/energy-daily$/);
    expect(options.method).toBe("PATCH");
    expect(JSON.parse(options.body)).toEqual({ description: "", retentionDays: null });
    await waitFor(() => expect(state().collections[0].description).toBe(""));
    expect(mockAuthFetch.mock.calls[1][0]).toMatch(/collections$/);
    expect(screen.queryByText("Edit Collection")).not.toBeInTheDocument();
  });

  it("confirms and deletes the collection via DELETE", async () => {
    mockAuthFetch.mockResolvedValueOnce(success());
    render(<CollectionDetail />);
    fireEvent.click(screen.getByRole("button", { name: /^Delete$/i }));
    expect(
      screen.getByText(/Are you sure you want to delete/i),
    ).toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: /Delete Forever/i }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    const [url, options] = writes()[0];
    expect(String(url)).toMatch(/\/api\/data-store\/collections\/energy-daily$/);
    expect(options.method).toBe("DELETE");
    await waitFor(() => expect(state().selectedCollection).toBeNull());
    expect(state().collections).toEqual([]);
  });

  it("dismisses the delete confirmation on Cancel", () => {
    render(<CollectionDetail />);
    fireEvent.click(screen.getByRole("button", { name: /^Delete$/i }));
    fireEvent.click(screen.getByRole("button", { name: /^Cancel$/i }));
    expect(
      screen.queryByText(/Are you sure you want to delete/i),
    ).not.toBeInTheDocument();
  });

  it("keeps both edited fields through live records and a refreshed collection list", async () => {
    render(<CollectionDetail />);
    click("Edit");
    change(screen.getByRole("textbox"), "Draft");
    change(screen.getByRole("spinbutton"), "7");
    act(() => state().addRealtimeRecord("energy-daily", record(7, { kWh: 10 })));
    expect(screen.getByRole("textbox")).toHaveValue("Draft");
    mockAuthFetch.mockResolvedValueOnce(Response.json([makeCollection({ recordCount: 1201 })]));
    await act(() => state().fetchCollections());
    expect(screen.getByRole("textbox")).toHaveValue("Draft");
    expect(screen.getByRole("spinbutton")).toHaveValue(7);
  });

  it("sends only an edited description when retention changes during editing", async () => {
    render(<CollectionDetail />);
    click("Edit");
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    change(screen.getByRole("textbox"), "New description");
    mockAuthFetch.mockResolvedValueOnce(Response.json([makeCollection({ retentionDays: 365 })]));
    await act(() => state().fetchCollections());
    expect(screen.getByRole("spinbutton")).toHaveValue(365);
    mockAuthFetch.mockResolvedValueOnce(success())
      .mockResolvedValueOnce(Response.json([makeCollection({ description: "New description", retentionDays: 365 })]));
    click("Save");
    await screen.findByText("New description");
    expect(JSON.parse(writes()[0][1].body)).toEqual({ description: "New description" });
  });

  it("clears retention without resending a reverted description", async () => {
    render(<CollectionDetail />);
    click("Edit");
    change(screen.getByRole("textbox"), "Scratch");
    change(screen.getByRole("textbox"), "Daily energy usage");
    change(screen.getByRole("spinbutton"), "");
    mockAuthFetch.mockResolvedValueOnce(Response.json([makeCollection({ description: "Updated elsewhere" })]));
    await act(() => state().fetchCollections());
    expect(screen.getByRole("textbox")).toHaveValue("Updated elsewhere");
    mockAuthFetch.mockResolvedValueOnce(success())
      .mockResolvedValueOnce(Response.json([makeCollection({ description: "Updated elsewhere", retentionDays: null })]));
    click("Save");
    await waitFor(() => expect(state().collections[0].retentionDays).toBeNull());
    expect(JSON.parse(writes()[0][1].body)).toEqual({ retentionDays: null });
  });

  it.each(["save", "delete"])("shows a refused %s without leaking response text", async action => {
    mockAuthFetch.mockResolvedValueOnce(Response.json({ error: "raw detail" }, { status: 403 }));
    render(<CollectionDetail />);
    click("Edit");
    change(screen.getByRole("textbox"), "Draft");
    if (action === "delete") click("Delete");
    click(action === "save" ? "Save" : "Delete Forever");
    expect(await screen.findByRole("alert")).toHaveTextContent(/permission/i);
    expect(screen.queryByText(/raw detail/)).not.toBeInTheDocument();
    expect(screen.getByRole("textbox")).toHaveValue("Draft");
    expect(screen.queryByText("Delete Forever")).not.toBeInTheDocument();
    expect(writes()).toHaveLength(1);
  });

  it("rejects nested saves and conflicting deletes, including on re-entry", async () => {
    render(<CollectionDetail />);
    click("Edit");
    change(screen.getByRole("textbox"), "Draft");
    const save = screen.getByRole("button", { name: "Save" });
    mockAuthFetch.mockImplementationOnce(() => {
      fireEvent.click(save);
      return Response.json({ error: "Refused" }, { status: 400 });
    });
    click("Save");
    expect(await screen.findByRole("alert")).toHaveTextContent(/save/i);
    expect(writes()).toHaveLength(1);

    const finish = holdWrite();
    click("Save");
    expect(screen.getByRole("textbox")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled();
    click("All collections");
    act(() => state().selectCollection("energy-daily"));
    expect(screen.getByRole("button", { name: "Edit" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled();
    await finish(Response.json({}, { status: 403 }));
    expect(screen.getByRole("button", { name: "Edit" })).toBeEnabled();
    expect(writes()).toHaveLength(2);
  });

  it.each(["save", "delete"])("isolates a delayed %s from the next collection's draft", async action => {
    const water = makeCollection({ name: "water", description: "Rainfall" });
    useDataStoreStore.setState({ collections: [makeCollection(), water] });
    const finish = holdWrite();
    render(<CollectionDetail />);
    click(action === "save" ? "Edit" : "Delete");
    if (action === "save") change(screen.getByRole("textbox"), "Daily consumption");
    click(action === "save" ? "Save" : "Delete Forever");
    act(() => state().selectCollection("water"));
    expect(screen.queryByText("Delete Forever")).not.toBeInTheDocument();
    expect(screen.queryByText("Edit Collection")).not.toBeInTheDocument();
    click("Edit");
    change(screen.getByRole("textbox"), "New draft");
    mockAuthFetch.mockResolvedValueOnce(Response.json(action === "save" ? [makeCollection(), water] : [water]));
    await finish(success());
    expect(state().selectedCollection).toBe("water");
    expect(screen.getByRole("textbox")).toHaveValue("New draft");
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(writes()).toHaveLength(1);
  });

  it("ignores an old delete receipt after a socket removal and same-name replacement", async () => {
    const finish = holdWrite();
    render(<CollectionDetail />);
    click("Delete");
    click("Delete Forever");
    act(() => {
      state().removeCollection("energy-daily");
      useDataStoreStore.setState({ collections: [makeCollection({ createdAt: 200, description: "Replacement" })] });
      state().selectCollection("energy-daily");
    });
    await finish(success());
    expect(screen.getByText("Replacement")).toBeInTheDocument();
    expect(state().selectedCollection).toBe("energy-daily");
    expect(mockAuthFetch).toHaveBeenCalledTimes(1);
  });

  it.each(["lost", "malformed", "server error"])("preserves an unconfirmed edit on %s and recovers with GET only", async outcome => {
    if (outcome === "lost") mockAuthFetch.mockRejectedValueOnce(new Error("raw transport"));
    else mockAuthFetch.mockResolvedValueOnce(Response.json({}, { status: outcome === "malformed" ? 200 : 503 }));
    mockAuthFetch.mockResolvedValueOnce(Response.json({}, { status: 503 }));
    render(<CollectionDetail />);
    click("Edit");
    change(screen.getByRole("textbox"), "My draft");
    click("Save");
    const refresh = await screen.findByRole("button", { name: "Refresh collections" });
    expect(screen.getByRole("alert")).toHaveTextContent(/could not confirm.*save/i);
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    expect(screen.getByRole("textbox")).toHaveValue("My draft");
    expect(screen.queryByText(/raw transport/)).not.toBeInTheDocument();
    mockAuthFetch.mockResolvedValueOnce(Response.json([makeCollection({ description: "Stored", retentionDays: 9 })]));
    fireEvent.click(refresh);
    await waitFor(() => expect(screen.getByRole("button", { name: "Save" })).toBeEnabled());
    expect(screen.getByRole("alert")).toHaveTextContent(/could not confirm.*save/i);
    expect(screen.getByRole("alert")).toHaveTextContent(/Stored.*9 days/);
    expect(screen.getByRole("spinbutton")).toHaveValue(9);
    expect(screen.getByRole("textbox")).toHaveValue("My draft");
    expect(mockAuthFetch.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["PATCH", "GET", "GET"]);
  });

  it("keeps Save disabled when a lost reply is followed by matching metadata", async () => {
    mockAuthFetch.mockRejectedValueOnce(new Error("offline"))
      .mockResolvedValueOnce(Response.json([makeCollection({ description: "Current" })]));
    render(<CollectionDetail />);
    click("Edit");
    change(screen.getByRole("textbox"), "Current");
    click("Save");
    await screen.findByText(/Last server values.*Current/);
    expect(screen.getByRole("button", { name: "Save" })).toBeDisabled();
    change(screen.getByRole("spinbutton"), "14");
    expect(screen.getByRole("button", { name: "Save" })).toBeEnabled();
    expect(writes()).toHaveLength(1);
  });

  it("distinguishes a confirmed save from an unusable refresh", async () => {
    mockAuthFetch.mockResolvedValueOnce(success()).mockResolvedValueOnce(Response.json([null]));
    render(<CollectionDetail />);
    click("Edit");
    change(screen.getByRole("textbox"), "Saved name");
    click("Save");
    const refresh = await screen.findByRole("button", { name: "Refresh collections" });
    expect(screen.getByRole("alert")).toHaveTextContent(/saved.*refresh/i);
    expect(screen.getByRole("button", { name: "Edit" })).toBeDisabled();
    mockAuthFetch.mockResolvedValueOnce(Response.json([makeCollection({ description: "Saved name" })]));
    fireEvent.click(refresh);
    await screen.findByText("Saved name");
    expect(screen.getByRole("button", { name: "Edit" })).toBeEnabled();
    expect(writes()).toHaveLength(1);
  });

  it.each([true, false])("checks for the collection once after a lost delete (still listed: %s)", async listed => {
    mockAuthFetch.mockRejectedValueOnce(new Error("offline")).mockResolvedValueOnce(Response.json(listed ? [makeCollection()] : []));
    state().addRealtimeRecord("energy-daily", record(1, {}));
    render(<CollectionDetail />);
    click("Delete");
    click("Delete Forever");
    if (listed) {
      expect(await screen.findByRole("alert")).toHaveTextContent(/could not confirm.*delet/i);
      expect(screen.queryByText("Delete Forever")).not.toBeInTheDocument();
    } else {
      await waitFor(() => expect(state().selectedCollection).toBeNull());
      expect(state().collections).toEqual([]);
      expect(state().latestRecordByCollection["energy-daily"]).toBeUndefined();
    }
    expect(mockAuthFetch.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["DELETE", "GET"]);
  });
});
