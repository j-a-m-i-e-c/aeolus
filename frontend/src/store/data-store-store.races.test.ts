import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAuthStore } from "./auth-store";
import { useDataStoreStore, type DataRecord } from "./data-store-store";

vi.mock("../lib/env", () => ({ API_URL: "http://fixture.invalid" }));

const state = useDataStoreStore.getState;
const row = (collection: string, id: number): DataRecord => ({
  collection, id, timestamp: id, payload: { id }, tags: {},
});
const entry = (key: string, value: number) => ({ key, value, updatedAt: value });

// Request and response order can be varied independently without clocks or sleeps.
function deferredResponse() {
  let send!: (response: Response) => void;
  const promise = new Promise<Response>((resolve) => { send = resolve; });
  vi.mocked(fetch).mockReturnValueOnce(promise);
  return (data: unknown, status = 200) => send(new Response(JSON.stringify(data), { status }));
}

beforeEach(() => {
  vi.stubGlobal("fetch", vi.fn());
  useAuthStore.setState(useAuthStore.getInitialState(), true);
  useDataStoreStore.setState(useDataStoreStore.getInitialState(), true);
});

afterEach(() => vi.unstubAllGlobals());

it("only a current successful collection read can clear a failed verification", async () => {
  const old = deferredResponse();
  const latest = deferredResponse();
  const one = state().fetchCollections();
  const two = state().fetchCollections();
  expect(state().collectionsRead).toBe("loading");
  latest({ error: "unavailable" }, 503);
  await two;
  expect(state().collectionsRead).toBe("failed");
  old([]);
  await one;
  expect(state().collectionsRead).toBe("failed");

  const retry = deferredResponse();
  const pending = state().fetchCollections();
  expect(state().collectionsRead).toBe("loading");
  retry([]);
  await pending;
  expect(state().collectionsRead).toBe("ready");
  expect(vi.mocked(fetch).mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["GET", "GET", "GET"]);
});

describe.each([
  ["fetchRecords", "records", "recordsTotal", "recordsLoading"],
  ["fetchChartRecords", "chartRecords", "chartTotal", "chartLoading"],
] as const)("%s response ownership", (read, rows, total, loading) => {
  it("keeps the second selection even if the first response arrives last", async () => {
    const a = deferredResponse();
    const b = deferredResponse();
    state().selectCollection("a");
    const first = state()[read]("a");
    state().selectCollection("b");
    const second = state()[read]("b");
    b({ records: [row("b", 2)], total: 2 });
    await second;
    a({ records: [row("a", 1)], total: 8 });
    await first;
    state().addRealtimeRecord("b", row("b", 3));
    expect(state()[rows]).toEqual([row("b", 3), row("b", 2)]);
    expect(state()[total]).toBe(3);
    expect(state()[loading]).toBe(false);
  });

  it("invalidates A → B → A before a replacement effect runs", async () => {
    const old = deferredResponse();
    state().selectCollection("a");
    const pending = state()[read]("a");
    state().selectCollection("b");
    state().selectCollection("a");
    const afterSelection = state();
    old({ records: [row("a", 1)], total: 8 });
    await pending;
    expect(afterSelection[loading]).toBe(false);
    expect(state()[rows]).toEqual([]);
    expect(state()[total]).toBe(0);
  });

  it("keeps the latest query's loading state and ignores stale errors and successes", async () => {
    const older = deferredResponse();
    const failed = deferredResponse();
    const latest = deferredResponse();
    state().selectCollection("a");
    const first = state()[read]("a", { from: 1 });
    const second = state()[read]("a", { tags: { kind: "old" } });
    const third = state()[read]("a", { tags: { kind: "new" } });
    older({ records: [row("a", 1)], total: 9 });
    await first;
    const afterFirst = state();
    latest({ records: [row("a", 3)], total: 3 });
    await third;
    failed({ error: "superseded" }, 500);
    await second;
    expect(afterFirst[loading]).toBe(true);
    expect(afterFirst[rows]).toEqual([]);
    expect(state()[rows]).toEqual([row("a", 3)]);
    expect(state()[total]).toBe(3);
    expect(state()[loading]).toBe(false);
  });

  it("does not repopulate a deleted collection", async () => {
    const respond = deferredResponse();
    state().selectCollection("a");
    const pending = state()[read]("a");
    state().addRealtimeRecord("a", row("a", 2));
    state().removeCollection("a");
    const afterDelete = state();
    respond({ records: [row("a", 1)], total: 1 });
    await pending;
    expect(afterDelete[loading]).toBe(false);
    expect(state().selectedCollection).toBeNull();
    expect(state().latestRecordByCollection.a).toBeUndefined();
    expect(state()[rows]).toEqual([]);
    expect(state()[total]).toBe(0);
  });

  it("merges new rows received while loading without counting overlapping IDs twice", async () => {
    const respond = deferredResponse();
    state().selectCollection("a");
    const pending = state()[read]("a");
    state().addRealtimeRecord("a", row("a", 2));
    state().addRealtimeRecord("a", row("a", 3));
    respond({ records: [row("a", 2), row("a", 1)], total: 2 });
    await pending;
    expect(state()[rows]).toEqual([row("a", 3), row("a", 2), row("a", 1)]);
    expect(state()[total]).toBe(3);
  });
});

it("invalidates only the table on paging, then both views on range change", async () => {
  const page = deferredResponse();
  const chart = deferredResponse();
  const laterPage = deferredResponse();
  state().selectCollection("a");
  const tableRead = state().fetchRecords("a");
  const chartRead = state().fetchChartRecords("a");
  state().setRecordsPage(1);
  const afterPaging = state();
  const next = state().fetchRecords("a", { offset: 50 });
  page({ records: [row("a", 3)], total: 1 });
  chart({ records: [row("a", 4)], total: 82, sampling: { bucketMs: 1, from: 2, to: 4 } });
  await Promise.all([tableRead, chartRead]);
  const afterPageAndChart = state();
  state().setTimeRange("7d");
  laterPage({ records: [row("a", 1)], total: 80 });
  await next;
  expect(afterPaging.recordsLoading).toBe(false);
  expect(afterPaging.chartLoading).toBe(true);
  expect(afterPageAndChart.chartTotal).toBe(82);
  expect(afterPageAndChart.recordsLoading).toBe(true);
  expect(state()).toMatchObject({
    records: [], recordsLoading: false, recordsPage: 0, recordsTotal: 0,
    chartRecords: [], chartLoading: false, chartTotal: 0, chartSampling: null,
  });
});

it("retains one live point beyond the sampled range while preserving its buckets", async () => {
  const respond = deferredResponse();
  state().selectCollection("a");
  const pending = state().fetchChartRecords("a");
  for (const id of [2, 3, 4]) state().addRealtimeRecord("a", row("a", id));
  respond({ records: [row("a", 2), row("a", 1)], total: 100, sampling: { from: 0, to: 2, bucketMs: 1 } });
  await pending;
  expect(state().chartRecords.map((r) => r.id)).toEqual([4, 2, 1]);
  expect(state().chartTotal).toBe(102);
});

it("ignores an earlier bucket's late response and a collapsed bucket's late failure", async () => {
  const a = deferredResponse();
  const b = deferredResponse();
  const failed = deferredResponse();
  state().selectSharedStateBucket("a");
  const first = state().fetchSharedStateEntries("a");
  state().selectSharedStateBucket("b");
  const second = state().fetchSharedStateEntries("b");
  b([entry("val", 2)]);
  await second;
  a([entry("val", 1)]);
  await first;
  expect(state().sharedStateEntries).toEqual([entry("val", 2)]);
  const third = state().fetchSharedStateEntries("b");
  state().selectSharedStateBucket(null);
  state().selectSharedStateBucket("b");
  state().applySharedStateChange({ bucket: "b", key: "val", deleted: false, timestamp: 3, value: 3 });
  failed({ error: "superseded" }, 500);
  await third;
  expect(state().sharedStateEntries).toEqual([entry("val", 3)]);
});

it("preserves live bucket edits and deletes that overlap its initial snapshot", async () => {
  const respond = deferredResponse();
  state().selectSharedStateBucket("b");
  const pending = state().fetchSharedStateEntries("b");
  state().applySharedStateChange({ bucket: "b", key: "edited", value: 3, timestamp: 3, deleted: false });
  state().applySharedStateChange({ bucket: "b", key: "removed", timestamp: 4, deleted: true });
  respond([entry("edited", 1), entry("removed", 2), entry("other", 1)]);
  await pending;
  expect(state().sharedStateEntries).toEqual([entry("edited", 3), entry("other", 1)]);
});

it("drops pending reads and live data on sign-out even when the same user returns", async () => {
  const signedIn = { isAuthenticated: true, user: { id: "1", username: "user", role: "user" as const, groupId: null } };
  useAuthStore.setState(signedIn);
  state().selectCollection("a");
  const respond = deferredResponse();
  const list = deferredResponse();
  const requests = [state().fetchRecords("a"), state().fetchCollections()];
  state().addRealtimeRecord("a", row("a", 2));
  useAuthStore.setState({ accessToken: "refreshed", user: { ...signedIn.user } });
  const afterRenewal = state();
  useAuthStore.setState({ user: null, isAuthenticated: false });
  useAuthStore.setState(signedIn);
  state().selectCollection("a");
  respond({ records: [row("a", 1)], total: 1 });
  list([{ name: "a" }]);
  await Promise.all(requests);
  expect(afterRenewal.recordsLoading).toBe(true);
  expect(state()).toMatchObject({ records: [], recordsTotal: 0, recordsLoading: false, collections: [] });
  expect(state().latestRecordByCollection.a).toBeUndefined();
});

it("keeps only matching arrivals when replacing a query with a narrower filter", async () => {
  state().selectCollection("a");
  state().addRealtimeRecord("a", row("a", 1));
  const respond = deferredResponse();
  const pending = state().fetchRecords("a", { tags: { zone: "west" }, from: 3, to: 6, limit: 2 });
  const west = (id: number) => ({ ...row("a", id), tags: { zone: "west" } });
  for (const item of [west(2), row("a", 3), west(5), west(7)]) state().addRealtimeRecord("a", item);
  respond({ records: [west(4), west(3)], total: 2 });
  await pending;
  expect(state().records).toEqual([west(5), west(4)]);
  expect(state().recordsTotal).toBe(3);
  expect(state().latestRecordByCollection.a).toEqual(west(7));
});

it("does not use an old sampled series as the live tail of the next chart", async () => {
  state().selectCollection("a");
  useDataStoreStore.setState({
    chartSampling: { from: 1, to: 4, bucketMs: 1 },
    chartRecords: [row("a", 4)], chartTotal: 50,
  });
  const respond = deferredResponse();
  const pending = state().fetchChartRecords("a", { from: 5 });
  state().addRealtimeRecord("a", row("a", 6));
  state().addRealtimeRecord("a", row("a", 7));
  respond({ records: [row("a", 5)], total: 1 });
  await pending;
  expect(state().chartRecords.map((record) => record.id)).toEqual([7, 6, 5]);
  expect(state().chartTotal).toBe(3);
  expect(state().chartSampling).toBeNull();
});

it("keeps a historical page and the server's count when live samples arrive while it loads", async () => {
  state().selectCollection("a");
  state().setRecordsPage(1);
  const respond = deferredResponse();
  const pending = state().fetchRecords("a", { offset: 50 });
  state().addRealtimeRecord("a", row("a", 51));
  respond({ records: [row("a", 1)], total: 51 });
  await pending;
  expect(state().records).toEqual([row("a", 1)]);
  expect(state().recordsTotal).toBe(51);
});

it("filters backfills against a relative range and orders the rows by timestamp", async () => {
  const now = 9_000_000;
  vi.spyOn(Date, "now").mockReturnValue(now);
  try {
    const at = (id: number, age: number) => ({ ...row("a", id), timestamp: now - age });
    const table = deferredResponse();
    const chart = deferredResponse();
    state().selectCollection("a");
    const pending = [
      state().fetchRecords("a", { from: "1h" }),
      state().fetchChartRecords("a", { from: "1h" }),
    ];
    state().addRealtimeRecord("a", at(3, 3_600_001));
    state().addRealtimeRecord("a", at(4, 120_000));
    const response = { records: [at(2, 60_000), at(1, 240_000)], total: 2 };
    table(response);
    chart(response);
    await Promise.all(pending);
    state().addRealtimeRecord("a", at(5, 3_600_000));
    state().addRealtimeRecord("a", at(6, 3_600_001));
    const expected = [at(2, 60_000), at(4, 120_000), at(1, 240_000), at(5, 3_600_000)];
    expect(state()).toMatchObject({ records: expected, chartRecords: expected, chartTotal: 4, recordsTotal: 4 });
  } finally {
    vi.restoreAllMocks();
  }
});

it("deduplicates a socket row already in the response and repeated arrivals during the next read", async () => {
  state().selectCollection("a");
  const first = deferredResponse();
  const second = deferredResponse();
  const initial = [state().fetchRecords("a"), state().fetchChartRecords("a")];
  const snapshot = { records: [row("a", 1)], total: 1 };
  first(snapshot);
  second(snapshot);
  await Promise.all(initial);
  state().addRealtimeRecord("a", row("a", 1));
  expect(state()).toMatchObject({ records: snapshot.records, recordsTotal: 1, chartRecords: snapshot.records, chartTotal: 1 });

  const table = deferredResponse();
  const chart = deferredResponse();
  const refresh = [state().fetchRecords("a", { limit: 1 }), state().fetchChartRecords("a", { maxPoints: 1 })];
  for (const id of [2, 3, 2, 2]) state().addRealtimeRecord("a", row("a", id));
  table(snapshot);
  chart(snapshot);
  await Promise.all(refresh);
  expect(state()).toMatchObject({ records: [row("a", 3)], recordsTotal: 3, chartRecords: [row("a", 3)], chartTotal: 3 });
});

it("invalidates an old scope's outstanding config and entries on an in-place group change", async () => {
  const user = { id: "1", username: "user", role: "user" as const, groupId: "old" };
  useAuthStore.setState({ isAuthenticated: true, user });
  const old = deferredResponse();
  const entries = deferredResponse();
  const fresh = deferredResponse();
  state().selectSharedStateBucket("b");
  const pending = [state().fetchConfig(), state().fetchSharedStateEntries("b")];
  useAuthStore.setState({ user: { ...user, groupId: "new" } });
  const limits = { maxStorageMb: 500, maxRecordsPerCollection: 100000, maxCollections: 50 };
  fresh({ ...limits, enabled: false });
  old({ ...limits, enabled: true });
  entries([entry("old", 1)]);
  await Promise.all(pending);
  expect(state()).toMatchObject({ config: { enabled: false }, selectedSharedStateBucket: null, sharedStateEntries: [] });
});

it.each([true, false])("retains unrelated collections during deletion (snapshot includes removed name: %s)", async (included) => {
  const entry = (name: string) => ({
    name, description: null, retentionDays: null, recordCount: 0, createdAt: 1,
    oldestRecord: null, newestRecord: null, updatedAt: 1,
  });
  const reply = deferredResponse();
  const pending = state().fetchCollections();
  state().removeCollection("removed");
  reply(included ? [entry("removed"), entry("kept")] : [entry("kept")]);
  await pending;
  expect(state().collections.map(c => c.name)).toEqual(["kept"]);

  // A later read may legitimately include a newly created collection of the same name.
  const refreshed = deferredResponse();
  const next = state().fetchCollections();
  refreshed([entry("kept"), entry("removed")]);
  await next;
  expect(state().collections.map(c => c.name)).toEqual(["kept", "removed"]);
});

describe("collection writes during token renewal", () => {
  const target = {
    name: "energy", description: null, retentionDays: 30, recordCount: 0, createdAt: 1,
    oldestRecord: null, newestRecord: null, updatedAt: 1,
  };
  const user = { id: "1", username: "operator", role: "admin" as const, groupId: null };
  const token = `header.${btoa(JSON.stringify({ ...user, userId: user.id }))}.signature`;
  beforeEach(() => {
    useAuthStore.setState({ user, loading: false, isAuthenticated: true, accessToken: "old" });
    useDataStoreStore.setState({ collections: [target], selectedCollection: target.name });
  });

  it.each(["PATCH", "DELETE"])("never retries %s against a same-name replacement", async method => {
    const denied = deferredResponse();
    const renew = deferredResponse();
    const pending = state().changeCollection(target, method === "DELETE" ? "delete" : { retentionDays: 3 });
    denied({}, 401);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    expect(vi.mocked(fetch).mock.calls[1][0]).toMatch(/auth\/refresh$/);

    // Removal may arrive live or via the next metadata read.
    if (method === "DELETE") state().removeCollection(target.name);
    const replacement = { ...target, createdAt: 2 };
    const list = deferredResponse();
    const read = state().fetchCollections();
    list([replacement]);
    await read;
    state().selectCollection(target.name);
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ success: true }));
    renew({ accessToken: token });
    expect(await pending).toBe(false);
    expect(useAuthStore.getState().accessToken).toBe(token);
    expect(vi.mocked(fetch).mock.calls.filter(([, init]) => init?.method === method)).toHaveLength(1);
    expect(state().collections).toEqual([replacement]);
    expect(state().collectionWrites.size).toBe(0);
  });

  it("retains the normal same-session retry when only the selection changes", async () => {
    const denied = deferredResponse();
    const renew = deferredResponse();
    const pending = state().changeCollection(target, "delete");
    denied({}, 401);
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    state().selectCollection(null);
    vi.mocked(fetch).mockResolvedValueOnce(Response.json({ success: true }));
    renew({ accessToken: token });
    expect(await pending).toBe(true);
    expect(vi.mocked(fetch).mock.calls.map(([, init]) => init?.method)).toEqual(["DELETE", "POST", "DELETE"]);
    expect(state().collections).toEqual([]);
  });

  it("retires a pending collection write when permissions change", async () => {
    const reply = deferredResponse();
    const pending = state().changeCollection(target, "delete");
    const signal = vi.mocked(fetch).mock.calls[0][1]?.signal;
    useAuthStore.setState({ user: { ...user, role: "user" } });
    reply({ success: true });
    expect(await pending).toBe(false);
    expect(signal?.aborted).toBe(true);
    expect(state().collectionWrites.size).toBe(0);
  });
});

it("counts a live edit of an existing key once when the expanded bucket loads", async () => {
  useDataStoreStore.setState({ sharedStateBuckets: [{ bucket: "b", keyCount: 1 }] });
  state().selectSharedStateBucket("b");
  const reply = deferredResponse();
  const pending = state().fetchSharedStateEntries("b");
  state().applySharedStateChange({ bucket: "b", key: "k", deleted: false, value: 3, timestamp: 3 });
  reply([entry("k", 1)]);
  await pending;
  expect(state().sharedStateEntries).toEqual([entry("k", 3)]);
  expect(state().sharedStateBuckets).toEqual([{ bucket: "b", keyCount: 1 }]);
  state().applySharedStateChange({ bucket: "b", key: "k", deleted: true, timestamp: 4 });
  expect(state().sharedStateBuckets).toEqual([]);
});

it("keeps a recreated key in a snapshot newer than a buffered deletion", async () => {
  useDataStoreStore.setState({ sharedStateBuckets: [{ bucket: "b", keyCount: 1 }] });
  state().selectSharedStateBucket("b");
  const reply = deferredResponse();
  const pending = state().fetchSharedStateEntries("b");
  state().applySharedStateChange({ bucket: "b", key: "k", deleted: true, timestamp: 3 });
  reply([entry("k", 4)]);
  await pending;
  expect(state().sharedStateEntries).toEqual([entry("k", 4)]);
  expect(state().sharedStateBuckets).toEqual([{ bucket: "b", keyCount: 1 }]);
});

it.each(["list", "entries"])("keeps the merged key count when %s resolve first", async (first) => {
  const cached = { bucket: "b", keyCount: 1 };
  const other = { bucket: "c", keyCount: 3 };
  useDataStoreStore.setState({ sharedStateBuckets: [cached] });
  const list = deferredResponse();
  const entries = deferredResponse();
  const listing = state().fetchSharedStateBuckets();
  state().selectSharedStateBucket("b");
  const reading = state().fetchSharedStateEntries("b");
  state().applySharedStateChange({ bucket: "b", key: "new", deleted: false, value: 2, timestamp: 2 });
  if (first === "list") {
    list([cached, other]);
    await listing;
  }
  entries([entry("old", 1)]);
  await reading;
  if (first === "entries") {
    list([cached, other]);
    await listing;
  }
  expect(state().sharedStateEntries).toEqual([entry("new", 2), entry("old", 1)]);
  expect(state().sharedStateBuckets).toEqual([{ bucket: "b", keyCount: 2 }, other]);
});

it("keeps a last-key deletion across a delayed list but allows a later recreation", async () => {
  const cached = { bucket: "b", keyCount: 1 };
  const other = { bucket: "c", keyCount: 3 };
  useDataStoreStore.setState({ sharedStateBuckets: [cached] });
  const list = deferredResponse();
  const check = deferredResponse();
  const listing = state().fetchSharedStateBuckets();
  state().applySharedStateChange({ bucket: "b", key: "last", deleted: true, timestamp: 2 });
  list([cached, other]);
  check([other]);
  await listing;
  expect(state().sharedStateBuckets).toEqual([other]);

  const refreshed = deferredResponse();
  const next = state().fetchSharedStateBuckets();
  refreshed([cached, other]);
  await next;
  expect(state().sharedStateBuckets).toEqual([cached, other]);
});

it("preserves a later full entry count across overlapping list requests without a socket event", async () => {
  const cached = { bucket: "b", keyCount: 1 };
  useDataStoreStore.setState({ sharedStateBuckets: [cached] });
  const stale = deferredResponse();
  const current = deferredResponse();
  const entries = deferredResponse();
  const first = state().fetchSharedStateBuckets();
  const second = state().fetchSharedStateBuckets();
  state().selectSharedStateBucket("b");
  const reading = state().fetchSharedStateEntries("b");
  entries([entry("one", 1), entry("two", 2)]);
  await reading;
  state().selectSharedStateBucket(null);
  stale([]);
  await first;
  current([cached]);
  await second;
  expect(state().sharedStateBuckets).toEqual([{ bucket: "b", keyCount: 2 }]);
});

it.each([0, 7])("retains a newly seen live bucket and prefers a server count when provided (%i)", async (count) => {
  useDataStoreStore.setState({ sharedStateBuckets: [{ bucket: "stale", keyCount: 1 }] });
  const list = deferredResponse();
  const listing = state().fetchSharedStateBuckets();
  state().applySharedStateChange({ bucket: "b", key: "k", deleted: false, value: 1, timestamp: 2 });
  list(count ? [{ bucket: "b", keyCount: count }] : []);
  await listing;
  expect(state().sharedStateBuckets).toEqual([{ bucket: "b", keyCount: count || 1 }]);
});

it("does not count an edit as a new key if expansion is cancelled mid-read", async () => {
  const original = [{ bucket: "b", keyCount: 1 }];
  useDataStoreStore.setState({ sharedStateBuckets: original });
  const list = deferredResponse();
  const entries = deferredResponse();
  const listing = state().fetchSharedStateBuckets();
  state().selectSharedStateBucket("b");
  const reading = state().fetchSharedStateEntries("b");
  state().applySharedStateChange({ bucket: "b", key: "k", value: 2, timestamp: 2, deleted: false });
  state().selectSharedStateBucket(null);
  list(original);
  entries([entry("k", 1)]);
  await Promise.all([listing, reading]);
  expect(state().sharedStateBuckets).toEqual(original);
});

it.each([
  { name: "first sighting and deletion with other keys", initial: 0, write: true, final: 6 },
  { name: "replacement in a collapsed bucket", initial: 1, write: true, final: 1 },
  { name: "deletion during the first list read", initial: 0, write: false, final: 0 },
])("checks a count once after $name", async ({ initial, write, final }) => {
  const bucket = (keyCount: number) => keyCount ? [{ bucket: "b", keyCount }] : [];
  useDataStoreStore.setState({ sharedStateBuckets: bucket(initial) });
  const list = deferredResponse();
  const check = deferredResponse();
  const listing = state().fetchSharedStateBuckets();
  if (write) state().applySharedStateChange({ bucket: "b", key: "k", value: 2, timestamp: 2, deleted: false });
  state().applySharedStateChange({ bucket: "b", key: initial ? "old" : "k", timestamp: 3, deleted: true });
  list(bucket(final || 1));
  check(bucket(final));
  await listing;
  expect(state().sharedStateBuckets).toEqual(bucket(final));
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("preserves server name order when an expanded count changes", async () => {
  useDataStoreStore.setState({ sharedStateBuckets: [{ bucket: "Z", keyCount: 1 }, { bucket: "a", keyCount: 1 }] });
  state().selectSharedStateBucket("a");
  const entries = deferredResponse();
  const reading = state().fetchSharedStateEntries("a");
  entries([entry("Z", 3), entry("a", 4)]);
  await reading;
  expect(state().sharedStateBuckets).toEqual([{ bucket: "Z", keyCount: 1 }, { bucket: "a", keyCount: 2 }]);
});

it("retains only live arrivals for the active query if its snapshots fail", async () => {
  const table = deferredResponse();
  const chart = deferredResponse();
  const entries = deferredResponse();
  state().selectCollection("a");
  state().selectSharedStateBucket("b");
  state().addRealtimeRecord("a", row("a", 1));
  const pending = [
    state().fetchRecords("a", { from: 2 }),
    state().fetchChartRecords("a", { from: 2 }),
    state().fetchSharedStateEntries("b"),
  ];
  state().addRealtimeRecord("a", row("a", 2));
  state().applySharedStateChange({ bucket: "b", key: "k", value: 2, timestamp: 2, deleted: false });
  for (const send of [table, chart, entries]) send({ error: "unavailable" }, 503);
  await Promise.all(pending);
  expect(state()).toMatchObject({
    records: [row("a", 2)], recordsTotal: 1, recordsLoading: false,
    chartRecords: [row("a", 2)], chartTotal: 1, chartLoading: false,
    sharedStateEntries: [entry("k", 2)],
  });
});

it("discards a count correction when a newer list has already won", async () => {
  const list = deferredResponse();
  const check = deferredResponse();
  const fresh = deferredResponse();
  const listing = state().fetchSharedStateBuckets();
  state().applySharedStateChange({ bucket: "b", key: "k", timestamp: 3, deleted: true });
  list([{ bucket: "b", keyCount: 1 }]);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  const newer = state().fetchSharedStateBuckets();
  fresh([{ bucket: "new", keyCount: 1 }]);
  await newer;
  check([]);
  await listing;
  expect(state().sharedStateBuckets).toEqual([{ bucket: "new", keyCount: 1 }]);
});

it("retains the server counts and later arrivals if the single correction fails", async () => {
  const list = deferredResponse();
  const check = deferredResponse();
  const listing = state().fetchSharedStateBuckets();
  state().applySharedStateChange({ bucket: "b", key: "k", timestamp: 3, deleted: true });
  list([{ bucket: "b", keyCount: 5 }]);
  await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
  state().applySharedStateChange({ bucket: "new", key: "k", timestamp: 4, deleted: false, value: 1 });
  check({ error: "offline" }, 503);
  await listing;
  expect(state().sharedStateBuckets).toEqual([{ bucket: "b", keyCount: 5 }, { bucket: "new", keyCount: 1 }]);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it.each([0, 1])("does not treat a cached count of %i as proof of the last key", async initial => {
  if (initial) useDataStoreStore.setState({ sharedStateBuckets: [{ bucket: "b", keyCount: initial }] });
  // The socket is live before the operator opens Shared State.
  state().applySharedStateChange({ bucket: "b", key: "k", value: 2, timestamp: 2, deleted: false });
  const list = deferredResponse();
  const check = deferredResponse();
  const listing = state().fetchSharedStateBuckets();
  state().applySharedStateChange({ bucket: "b", key: initial ? "old" : "k", timestamp: 3, deleted: true });
  const remaining = [{ bucket: "b", keyCount: initial || 6 }];
  list(remaining);
  check(remaining);
  await listing;
  expect(state().sharedStateBuckets).toEqual(remaining);
  expect(fetch).toHaveBeenCalledTimes(2);
});

it("uses the expanded entries for a known deletion without an extra request", async () => {
  state().selectSharedStateBucket("b");
  const entries = deferredResponse();
  const reading = state().fetchSharedStateEntries("b");
  entries([entry("k", 1), entry("other", 2)]);
  await reading;
  const list = deferredResponse();
  const listing = state().fetchSharedStateBuckets();
  state().applySharedStateChange({ bucket: "b", key: "k", timestamp: 3, deleted: true });
  list([{ bucket: "b", keyCount: 2 }]);
  await listing;
  expect(state().sharedStateBuckets).toEqual([{ bucket: "b", keyCount: 1 }]);
  expect(fetch).toHaveBeenCalledTimes(2);
});
