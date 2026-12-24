// frontend/src/pages/data-store/CollectionDetail.test.tsx — detail view: header actions, edit, delete

import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, render, screen, fireEvent, waitFor } from "@testing-library/react";
import { useAuthStore } from "../../store/auth-store";
import { CollectionDetail } from "./CollectionDetail";
import { CollectionsTab } from "./CollectionsTab";
import { CHART_MAX_POINTS, useDataStoreStore } from "../../store/data-store-store";

const mockAuthFetch = vi.hoisted(() => vi.fn());
vi.mock("../../lib/auth-fetch", () => ({ authFetch: mockAuthFetch }));

const state = useDataStoreStore.getState;
const click = (name: string) => fireEvent.click(screen.getByRole("button", { name }));
const change = (field: HTMLElement, value: string) => fireEvent.change(field, { target: { value } });
const writes = () => mockAuthFetch.mock.calls.filter(([, init]) => init?.method);
const success = () => Response.json({ success: true });

function holdRequest() {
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
      const finish = holdRequest();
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

  it.each(["energy-daily", "_metrics:live:cpu"])("moves focus on explicit navigation for %s, never on refresh", name => {
    const user = name === "energy-daily";
    const label = user ? /energy-daily/ : /cpu/;
    const collection = makeCollection({ name });
    useDataStoreStore.setState({ enabled: true, selectedCollection: null, collections: [collection] });
    render(<CollectionsTab onConfigure={vi.fn()} />);
    const card = () => screen.getByRole("button", { name: label });
    expect(card()).not.toHaveFocus();
    card().focus();
    fireEvent.click(card());
    expect(screen.getByRole("button", { name: "All collections" })).toHaveFocus();

    const edit = screen.getByRole("button", { name: "Edit" });
    edit.focus();
    // An observability card groups live and history even when history first appears here.
    const updated = [{ ...collection, recordCount: 1210 }];
    if (!user) updated.push(makeCollection({ name: "_metrics:history:cpu" }));
    act(() => useDataStoreStore.setState({ collections: updated }));
    expect(edit).toHaveFocus();
    click("All collections");
    expect(card()).toHaveFocus();

    const create = screen.getByRole("button", { name: "New Collection" });
    create.focus();
    act(() => useDataStoreStore.setState({ collections: [] }));
    act(() => useDataStoreStore.setState({ collections: [collection] }));
    expect(create).toHaveFocus();
  });

  it("navigates back via a labelled control that clears the selected collection", () => {
    render(<CollectionDetail />);
    fireEvent.click(screen.getByRole("button", { name: /All collections/i }));
    expect(state().selectedCollection).toBeNull();
  });

  describe("CSV export", () => {
    const csv = () => new Response("timestamp,energy\n123,45\n", { headers: { "Content-Type": "text/csv; charset=utf-8" } });
    const create = vi.fn(() => "blob:export");
    const revoke = vi.fn();

    beforeEach(() => {
      vi.stubGlobal("URL", class extends URL {
        static createObjectURL = create.mockClear();
        static revokeObjectURL = revoke.mockClear();
      });
    });

    afterEach(() => { vi.useRealTimers(); });

    it("uses the authenticated route once, keeps the server bytes and filename, then releases the URL", async () => {
      const downloaded = vi.fn();
      vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(function (this: HTMLAnchorElement) {
        downloaded(this.href, this.download);
      });
      const finish = holdRequest();
      render(<CollectionDetail />);
      const button = screen.getByRole("button", { name: "Export CSV" });
      fireEvent.click(button);
      expect(button).toBeDisabled();
      fireEvent.click(button);
      expect(mockAuthFetch).toHaveBeenCalledTimes(1);
      expect(mockAuthFetch.mock.calls[0][0]).toMatch(/\/api\/data-store\/collections\/energy-daily\/export$/);
      act(() => useDataStoreStore.setState({ collections: [makeCollection({ recordCount: 1201 })] }));
      const response = csv();
      const blob = await csv().blob();
      vi.spyOn(response, "blob").mockResolvedValueOnce(blob);
      vi.useFakeTimers();
      await finish(response);
      expect(downloaded).toHaveBeenCalledWith("blob:export", "energy-daily.csv");
      expect(create).toHaveBeenCalledWith(blob);
      expect(button).toBeEnabled();
      expect(revoke).not.toHaveBeenCalled();
      vi.runOnlyPendingTimers();
      expect(revoke).toHaveBeenCalledWith("blob:export");
    });

    it.each(["session", "collection"])("ignores a stale click before the next %s render", change => {
      render(<CollectionDetail />);
      const button = screen.getByRole("button", { name: "Export CSV" });
      act(() => {
        if (change === "session") useAuthStore.setState({ session: Symbol() });
        else useDataStoreStore.setState({ collections: [makeCollection({ generation: 7 })] });
        button.click();
      });
      expect(mockAuthFetch).not.toHaveBeenCalled();
    });

    it("announces a busy export without retrying and clears it on a manual attempt", async () => {
      mockAuthFetch.mockResolvedValueOnce(Response.json({ code: "CSV_EXPORT_BUSY" }, { status: 503 }));
      render(<CollectionDetail />);
      click("Export CSV");
      expect(await screen.findByRole("alert")).toHaveTextContent("Another CSV export is in progress.");
      expect(mockAuthFetch).toHaveBeenCalledTimes(1);
      expect(create).not.toHaveBeenCalled();
      mockAuthFetch.mockResolvedValueOnce(Response.json({ error: "Service unavailable" }, { status: 503 }));
      click("Export CSV");
      expect(screen.queryByRole("alert")).toBeNull();
      expect(await screen.findByRole("alert")).toHaveTextContent(/could not export/i);
      expect(mockAuthFetch).toHaveBeenCalledTimes(2);
      expect(create).not.toHaveBeenCalled();
    });

    it.each(["forbidden", "html", "network"])("reports a %s failure and allows another attempt without downloading", async kind => {
      if (kind === "network") mockAuthFetch.mockRejectedValueOnce(new Error("Disconnected"));
      else mockAuthFetch.mockResolvedValueOnce(kind === "forbidden"
        ? new Response("Denied", { status: 403, headers: { "Content-Type": "text/csv" } })
        : new Response("<html>Sign in</html>", { headers: { "Content-Type": "text/html" } }));
      render(<CollectionDetail />);
      click("Export CSV");
      expect(await screen.findByRole("alert")).toHaveTextContent(/could not export/i);
      expect(screen.getByRole("button", { name: "Export CSV" })).toBeEnabled();
      expect(create).not.toHaveBeenCalled();
    });

    it.each(["session", "selection", "replacement", "unmount"])("cancels a download during body transfer on %s change", async change => {
      const response = csv();
      let finish!: (data: Blob) => void;
      const body = vi.spyOn(response, "blob").mockReturnValue(new Promise(resolve => { finish = resolve; }));
      mockAuthFetch.mockResolvedValueOnce(response);
      const view = render(<CollectionDetail />);
      click("Export CSV");
      await waitFor(() => expect(body).toHaveBeenCalled());
      const { signal } = mockAuthFetch.mock.calls[0][1];
      act(() => {
        if (change === "session") useAuthStore.setState({ session: Symbol() });
        if (change === "selection") {
          state().selectCollection(null);
          state().selectCollection("energy-daily");
        }
        if (change === "replacement") useDataStoreStore.setState({ collections: [makeCollection({ generation: 9 })] });
        if (change === "unmount") view.unmount();
      });
      expect(signal.aborted).toBe(true);
      await act(async () => finish(await csv().blob()));
      expect(create).not.toHaveBeenCalled();
      expect(screen.queryByRole("alert")).toBeNull();
    });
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

  it.each(["Cancel", "Escape"])("focuses the safe choice and returns to Delete on %s", action => {
    render(<CollectionDetail />);
    const remove = screen.getByRole("button", { name: "Delete" });
    remove.focus();
    fireEvent.click(remove);
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(cancel).toHaveFocus();
    const warning = /energy-daily.*permanently remove all/i;
    expect(cancel).toHaveAccessibleDescription(warning);
    const confirm = screen.getByRole("button", { name: "Delete Forever" });
    expect(confirm).toHaveAccessibleDescription(warning);
    confirm.focus();
    act(() => state().addRealtimeRecord("energy-daily", record(7, { kWh: 10 })));
    expect(confirm).toHaveFocus();
    if (action === "Escape") fireEvent.keyDown(confirm, { key: "Escape" });
    else fireEvent.click(cancel);
    expect(remove).toHaveFocus();
    expect(writes()).toHaveLength(0);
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

    const finish = holdRequest();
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
    const finish = holdRequest();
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
    const finish = holdRequest();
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
