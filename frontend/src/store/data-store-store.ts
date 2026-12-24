// frontend/src/store/data-store-store.ts — Zustand store for Data Store state

import { create } from "zustand";
import { useAuthStore } from "./auth-store";
import {
  type BucketChange, acceptsRecord, compareNames, insertChartPoint, insertRecord, liveQuery, mergeBuckets, mergeEntries, mergeRecords, withBucketCount,
} from "./data-store-snapshot";
import { API_URL } from "../lib/env";
import { authFetch } from "../lib/auth-fetch";

// ---- Types ----

export interface DataStoreConfig {
  revision?: number;
  enabled: boolean;
  maxStorageMb: number;
  maxRecordsPerCollection: number;
  maxCollections: number;
}

export type StorageLimits = Omit<DataStoreConfig, "enabled" | "revision">;
type WriteResult = "conflict" | "confirmed" | "unknown" | "refused" | "forbidden";
type PendingOrSettled = { status: "pending" | WriteResult; controller?: AbortController };
type ConfigWrite = PendingOrSettled & { operation: "enable" | "save"; changes: Partial<StorageLimits> };

// Mirror the server's config bounds on edits. An unconfigured installation
// may report zero limits while history is off. Shared State still works there.
export function validStorageLimits(limits: StorageLimits, allowZero = false): boolean {
  const valid = (value: number, max: number) => Number.isFinite(value)
    && (allowZero ? value >= 0 : value > 0) && value <= max;
  return valid(limits.maxStorageMb, 10_000)
    && Number.isInteger(limits.maxRecordsPerCollection) && valid(limits.maxRecordsPerCollection, 10_000_000)
    && Number.isInteger(limits.maxCollections) && valid(limits.maxCollections, 1_000);
}

export function changedLimits(previous: StorageLimits, next: StorageLimits): Partial<StorageLimits> {
  const changes: Partial<StorageLimits> = {};
  for (const key of ["maxStorageMb", "maxRecordsPerCollection", "maxCollections"] as const) {
    if (next[key] !== previous[key]) changes[key] = next[key];
  }
  return changes;
}

export interface DataStoreStats {
  totalRecords: number;
  totalBucketEntries: number;
  totalCollections: number;
  estimatedStorageMb: number;
  maxStorageMb: number;
  storagePercent: number;
}

export interface CollectionMetadata {
  revision?: number;
  generation?: number;
  name: string;
  description: string | null;
  retentionDays: number | null;
  recordCount: number;
  oldestRecord: number | null;
  newestRecord: number | null;
  createdAt: number;
  updatedAt: number;
}

type CollectionChange = "delete" | { description?: string; retentionDays?: number | null };
type CollectionWrite = PendingOrSettled & { action: "save" | "delete"; needsRefresh: boolean };

export interface DataRecord {
  id: number;
  collection: string;
  payload: Record<string, unknown>;
  tags: Record<string, string>;
  timestamp: number;
}

/**
 * One Shared State bucket — a namespace grouping related current values.
 *
 * "Bucket" is the container term inside Shared State; "Shared State" is the
 * concept. It is not a storage mode of the historical Data Store (ADR-0016).
 */
export interface SharedStateBucket {
  bucket: string;
  keyCount: number;
}

/** One durable current value inside a Shared State bucket. */
export interface SharedStateEntry {
  key: string;
  value: unknown;
  updatedAt: number;
}

export interface QueryOptions {
  from?: string | number;
  to?: number;
  limit?: number;
  offset?: number;
  tags?: Record<string, string>;
  aggregate?: "sum" | "avg" | "min" | "max" | "count";
  field?: string;
  /** Sample the whole range down to this many points instead of paging it. */
  maxPoints?: number;
}

/** How the server bucketed a `maxPoints` query. Absent when nothing was sampled. */
export interface RangeSampling {
  bucketMs: number;
  from: number;
  to: number;
}

// ---- Query bounds ----

/** Rows per page in the observations table. */
export const RECORDS_PAGE_SIZE = 50;

/**
 * Upper bound on points drawn by the chart.
 *
 * The chart visualises a time range, not a table page, so it needs its own bounded
 * query: a 30-day range holds far more than one page. This is sent as `maxPoints`
 * rather than `limit`, which is the difference between "1,000 points spread across
 * the 30 days" and "the most recent 1,000 observations" — the latter drew about
 * three and a half days under a 30-day axis. The server reports the matching `total`
 * and how it bucketed the range alongside, so the chart can say what it is drawing.
 */
export const CHART_MAX_POINTS = 1000;

// ---- API helpers ----

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await authFetch(`${API_URL}${path}`, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(body.error || `Request failed: ${res.status}`);
  }
  return res.json();
}

// Read-only responses and older servers may omit the revision. Never
// downgrade an already versioned view to unconditional writes on a refresh.
function validRevision(revision?: number, previous?: number) {
  return revision === undefined ? previous === undefined : Number.isSafeInteger(revision) && revision > 0;
}

function ifMatch(revision?: number): Record<string, string> {
  return revision === undefined ? {} : { "If-Match": `"${revision}"` };
}

function validCollection(row: CollectionMetadata) {
  return row && typeof row.name === "string" && row.name.length > 0
    && Number.isFinite(row.createdAt) && Number.isFinite(row.updatedAt)
    && Number.isInteger(row.recordCount) && row.recordCount >= 0
    && (row.oldestRecord === null || Number.isFinite(row.oldestRecord))
    && (row.newestRecord === null || Number.isFinite(row.newestRecord))
    && (row.description === null || typeof row.description === "string")
    && (row.retentionDays === null || Number.isFinite(row.retentionDays));
}

/** The config and collection endpoints share a { success: true } receipt. */
async function writeResult(send: () => Promise<Response>): Promise<WriteResult> {
  try {
    const response = await send();
    if (response.status === 403) return "forbidden";
    if (response.status === 409) return "conflict";
    if (response.status >= 400 && response.status < 500 && response.status !== 408) return "refused";
    if (response.ok && (await response.json())?.success === true) return "confirmed";
  } catch {
    // The write may have committed even if its receipt never arrived.
  }
  return "unknown";
}

/** Run one bounded record query. Shared by the table and chart fetches. */
export async function queryRecords(
  collection: string,
  options?: QueryOptions,
  signal?: AbortSignal,
): Promise<{ records: DataRecord[]; total: number; sampling?: RangeSampling }> {
  const params = new URLSearchParams();
  if (options?.from != null) params.set("from", String(options.from));
  if (options?.to != null) params.set("to", String(options.to));
  if (options?.limit != null) params.set("limit", String(options.limit));
  if (options?.offset != null) params.set("offset", String(options.offset));
  if (options?.maxPoints != null) params.set("maxPoints", String(options.maxPoints));
  if (options?.tags) params.set("tags", JSON.stringify(options.tags));
  if (options?.aggregate) params.set("aggregate", options.aggregate);
  if (options?.field) params.set("field", options.field);

  const query = params.toString() ? `?${params.toString()}` : "";
  return request<{ records: DataRecord[]; total: number; sampling?: RangeSampling }>(
    `/api/data-store/collections/${encodeURIComponent(collection)}/records${query}`,
    { signal },
  );
}

// ---- State interface ----

type Resource = "config" | "stats" | "collections" | "buckets" | "entries" | "table" | "chart";
type ReadOwners = Partial<Record<Resource, symbol>>;

interface DataStoreState {
  reads: ReadOwners;
  tableQuery?: QueryOptions;
  chartQuery?: QueryOptions;
  // Bounded live arrivals during each snapshot, independent of the previous query.
  tableArrivals: DataRecord[];
  chartArrivals: DataRecord[];
  // Only a full entry read proves which keys are present. A collapsed
  // bucket may have been seen for the first time on the socket.
  loadedBucket: string | null;
  changedKeys: Map<string, number> | null;
  changedBuckets: Map<string, BucketChange> | null;
  removedDuringList: Set<string> | null;
  collectionsRead: "ready" | "loading" | "failed";
  // A pane can own a snapshot even when the shared store has never loaded.
  paneInvalidation: { type: "deleted"; collection: string } | { type: "reset" } | null;

  // Config & status
  config: DataStoreConfig | null;
  configRead: "ready" | "loading" | "failed";
  configWrite: ConfigWrite | null;
  enabled: boolean;
  stats: DataStoreStats | null;

  // Collections
  collections: CollectionMetadata[];
  selectedCollection: string | null;
  // Returning to a detail view must not resubmit a write still awaiting a reply.
  collectionWrites: Map<string, CollectionWrite>;
  replacedCollection: string | null;

  // Observations table for the selected collection — one page of raw records.
  records: DataRecord[];
  recordsTotal: number;
  recordsLoading: boolean;
  /** Zero-based page of the observations table. Reset whenever the query changes. */
  recordsPage: number;

  // Chart series for the selected collection — a bounded window over the whole
  // selected time range, deliberately independent of the table's pagination so
  // paging the table never changes what the chart visualises.
  chartRecords: DataRecord[];
  chartTotal: number;
  chartLoading: boolean;
  /** How the server bucketed the range, when it had to sample it. */
  chartSampling: RangeSampling | null;

  // Latest realtime record per collection, so independent panes (each showing a
  // different collection) can receive live updates without sharing the single
  // selected-collection `records` array used by the Data Explorer page.
  latestRecordByCollection: Record<string, DataRecord>;

  // Shared State — durable current values shared between automations. Always
  // available, independent of whether historical Collections are enabled.
  sharedStateBuckets: SharedStateBucket[];
  selectedSharedStateBucket: string | null;
  sharedStateEntries: SharedStateEntry[];

  // Query state
  timeRange: string;
  queryTags: Record<string, string>;

  // Actions
  fetchConfig: () => Promise<void>;
  saveConfig: (reviewed: DataStoreConfig, limits: StorageLimits, operation?: ConfigWrite["operation"]) => Promise<void>;
  fetchCollections: () => Promise<void>;
  changeCollection: (target: CollectionMetadata, change: CollectionChange) => Promise<boolean>;
  fetchRecords: (collection: string, options?: QueryOptions) => Promise<void>;
  fetchChartRecords: (collection: string, options?: QueryOptions) => Promise<void>;
  fetchSharedStateBuckets: () => Promise<void>;
  fetchSharedStateEntries: (bucket: string) => Promise<void>;
  fetchStats: () => Promise<void>;
  selectCollection: (name: string | null) => void;
  selectSharedStateBucket: (name: string | null) => void;
  setTimeRange: (range: string) => void;
  setRecordsPage: (page: number) => void;
  addRealtimeRecord: (collection: string, record: DataRecord) => void;
  /** Apply a live Shared State change pushed over the WebSocket. */
  applySharedStateChange: (change: {
    bucket: string;
    key: string;
    value?: unknown;
    deleted: boolean;
    timestamp: number;
  }) => void;
  removeCollection: (name: string) => void;
}

// Each call owns one view, even when the selection and query are identical.
// Keep ownership in the store so resetting it invalidates every outstanding read.
function beginRead(resource: Resource, updates: Partial<DataStoreState> = {}) {
  const owner = Symbol(resource);
  useDataStoreStore.setState((s) => ({ ...updates, reads: { ...s.reads, [resource]: owner } }));
  return () => useDataStoreStore.getState().reads[resource] === owner;
}

function resetCollection(reads: ReadOwners) {
  return {
    reads: { ...reads, table: undefined, chart: undefined },
    tableQuery: undefined, chartQuery: undefined,
    tableArrivals: [], chartArrivals: [],
    records: [], recordsTotal: 0, recordsPage: 0, recordsLoading: false,
    chartRecords: [], chartTotal: 0, chartSampling: null, chartLoading: false,
  };
}

// ---- Store ----

export const useDataStoreStore = create<DataStoreState>((set, get) => ({
  // Initial state
  ...resetCollection({}),
  loadedBucket: null,
  changedKeys: null,
  changedBuckets: null,
  removedDuringList: null,
  collectionsRead: "ready",
  paneInvalidation: null,
  config: null,
  configRead: "ready",
  configWrite: null,
  enabled: false,
  stats: null,
  collections: [],
  collectionWrites: new Map(),
  replacedCollection: null,
  selectedCollection: null,
  latestRecordByCollection: {},
  sharedStateBuckets: [],
  selectedSharedStateBucket: null,
  sharedStateEntries: [],
  timeRange: "24h",
  queryTags: {},

  // ---- Actions ----

  fetchConfig: async () => {
    // Reads during a write cannot establish the resulting limits. The writer
    // requests fresh settings once its reply arrives.
    if (get().configWrite?.status === "pending") return;
    const current = beginRead("config", { configRead: "loading" });
    try {
      const config = await request<DataStoreConfig>("/api/data-store/config", { cache: "no-store" });
      if (!current()) return;
      if (typeof config?.enabled !== "boolean" || !validStorageLimits(config, !config.enabled)
          || !validRevision(config.revision, get().config?.revision)) {
        throw new Error("Invalid storage configuration");
      }
      const write = get().configWrite;
      // If another admin enabled storage, a refused setup must never prefill
      // the settings editor with the old wizard's limits.
      const refused = write?.status === "forbidden" || write?.status === "refused";
      const retireSetup = config.enabled && write?.operation === "enable" && refused;
      set({ config, enabled: config.enabled, configRead: "ready", configWrite: retireSetup ? null : write });
    } catch (err) {
      if (!current()) return;
      set({ configRead: "failed" });
      console.warn("[data-store-store] Failed to fetch config:", err);
    }
  },

  saveConfig: async (reviewed, limits, operation = "save") => {
    // Both forms share the lock through the receipt and verification read.
    // Initial setup sends all the limits. Later edits apply only the reviewed diff.
    const { config, configRead, configWrite } = get();
    const enabling = operation === "enable";
    if (!config || config.enabled === enabling || reviewed !== config || configRead !== "ready" ||
        configWrite?.status === "pending" || !validStorageLimits(limits)) return;
    const { maxStorageMb, maxRecordsPerCollection, maxCollections } = limits;
    const changes = enabling ? { maxStorageMb, maxRecordsPerCollection, maxCollections } : changedLimits(config, limits);
    if (!Object.keys(changes).length) return;
    const controller = new AbortController();
    const pending: ConfigWrite = { operation, status: "pending", changes, controller };
    set({ configWrite: pending });

    const endpoint = enabling ? "enable" : "config";
    const status = await writeResult(() => authFetch(`${API_URL}/api/data-store/${endpoint}`, {
      method: enabling ? "POST" : "PUT", headers: { "Content-Type": "application/json", ...ifMatch(reviewed.revision) },
      body: JSON.stringify(enabling ? { enabled: true, ...changes } : changes), signal: controller.signal,
    }));
    if (get().configWrite !== pending) return;
    const refresh = status === "confirmed" || status === "unknown" || status === "conflict";
    set({ configWrite: { operation, status, changes }, configRead: refresh ? "loading" : "ready" });
    if (refresh) await get().fetchConfig();
  },

  changeCollection: async ({ name, createdAt, revision }, change) => {
    const { collections, collectionWrites, selectedCollection } = get();
    const previous = collectionWrites.get(name);
    if (selectedCollection !== name || !collections.some(c => c.name === name && c.createdAt === createdAt && c.revision === revision)
        || previous?.status === "pending" || previous?.needsRefresh) return false;

    if (change !== "delete" && change.description === undefined && change.retentionDays === undefined) return false;
    const controller = new AbortController();
    const pending: CollectionWrite = {
      action: change === "delete" ? "delete" : "save", status: "pending", needsRefresh: false, controller,
    };
    set({ collectionWrites: new Map(collectionWrites).set(name, pending) });
    const status = await writeResult(() => authFetch(
      `${API_URL}/api/data-store/collections/${encodeURIComponent(name)}`,
      change === "delete"
        ? { method: "DELETE", signal: controller.signal, headers: ifMatch(revision) }
        : { method: "PATCH", signal: controller.signal,
            headers: { "Content-Type": "application/json", ...ifMatch(revision) }, body: JSON.stringify(change) },
    ));
    // A socket deletion, replacement or login change retires this exact attempt.
    if (get().collectionWrites.get(name) !== pending) return false;
    if (change === "delete" && status === "confirmed") {
      get().removeCollection(name);
      return true;
    }

    const needsRefresh = status === "confirmed" || status === "unknown" || status === "conflict";
    set({ collectionWrites: new Map(get().collectionWrites).set(name, { action: pending.action, status, needsRefresh }) });
    if (needsRefresh) void get().fetchCollections();
    return status === "confirmed";
  },

  fetchCollections: async () => {
    const current = beginRead("collections", { removedDuringList: new Set(), collectionsRead: "loading" });
    try {
      const rows = await request<CollectionMetadata[]>("/api/data-store/collections", { cache: "no-store" });
      if (!current()) return;
      const previous = new Map(get().collections.map(row => [row.name, row]));
      if (!Array.isArray(rows) || !rows.every(row => validCollection(row)
          && validRevision(row.revision, previous.get(row.name)?.revision)
          && validRevision(row.generation, previous.get(row.name)?.generation))
          || new Set(rows.map(row => row.name)).size !== rows.length) {
        throw new Error("Invalid collection list");
      }
      // A deletion can race the very first list read. Discard just those
      // names, keeping the other collections even if the response is older.
      const { removedDuringList, selectedCollection, collectionWrites: writes } = get();
      const collections = removedDuringList?.size ? rows.filter(c => !removedDuringList.has(c.name)) : rows;
      const latest = new Map(collections.map(c => [c.name, c]));
      // A lost delete receipt can coincide with a missed socket event. Invalidate
      // that view through the usual path, including its live records and panes.
      for (const { name, createdAt, generation } of previous.values()) {
        const next = latest.get(name);
        if (next?.generation !== generation ||
            ((name === selectedCollection || writes.has(name)) && next?.createdAt !== createdAt)) {
          if (writes.get(name)?.status === "conflict") set({ replacedCollection: name });
          get().removeCollection(name);
          if (!current()) return;
        }
      }
      const collectionWrites = new Map(get().collectionWrites);
      for (const [name, write] of collectionWrites) {
        if (write.status === "confirmed") collectionWrites.delete(name);
        else if (write.needsRefresh) collectionWrites.set(name, { ...write, needsRefresh: false });
      }
      set({ collections, collectionWrites, removedDuringList: null, collectionsRead: "ready" });
    } catch (err) {
      if (!current()) return;
      set({ removedDuringList: null, collectionsRead: "failed" });
      console.warn("[data-store-store] Failed to fetch collections:", err);
    }
  },

  fetchRecords: async (collection, options) => {
    const { selectedCollection } = get();
    if (selectedCollection !== null && selectedCollection !== collection) return;
    const tableQuery = liveQuery(options);
    const current = beginRead("table", { recordsLoading: true, tableQuery, tableArrivals: [] });
    try {
      const snapshot = await queryRecords(collection, options);
      if (!current()) return;
      // Historical pages have no live head. Their response total is authoritative
      // because the page cannot identify which new IDs the server already counted.
      const result = mergeRecords(snapshot, get().tableArrivals, tableQuery.limit ?? RECORDS_PAGE_SIZE);
      set({ records: result.records, recordsTotal: result.total, recordsLoading: false, tableArrivals: [] });
    } catch (err) {
      if (!current()) return;
      console.warn("[data-store-store] Failed to fetch records:", err);
      const arrivals = get().tableArrivals;
      const records = arrivals.slice(0, tableQuery.limit ?? RECORDS_PAGE_SIZE);
      set({ records, recordsTotal: arrivals.length, recordsLoading: false, tableArrivals: [] });
    }
  },

  /**
   * Fetch the chart's series window. Issued separately from `fetchRecords` so
   * the chart's dataset is driven only by the selected time range and the table's
   * dataset only by its page — changing one must never move the other.
   */
  fetchChartRecords: async (collection, options) => {
    const { selectedCollection } = get();
    if (selectedCollection !== null && selectedCollection !== collection) return;
    const chartQuery = liveQuery(options);
    const current = beginRead("chart", { chartLoading: true, chartQuery, chartArrivals: [] });
    try {
      const snapshot = await queryRecords(collection, { maxPoints: CHART_MAX_POINTS, ...options });
      if (!current()) return;
      const result = mergeRecords(snapshot, get().chartArrivals, chartQuery.maxPoints ?? CHART_MAX_POINTS);
      set({
        chartArrivals: [],
        chartRecords: result.records,
        chartTotal: result.total,
        chartSampling: result.sampling ?? null,
        chartLoading: false,
      });
    } catch (err) {
      if (!current()) return;
      console.warn("[data-store-store] Failed to fetch chart records:", err);
      const arrivals = get().chartArrivals;
      const chartRecords = arrivals.slice(0, chartQuery.maxPoints ?? CHART_MAX_POINTS);
      set({ chartRecords, chartTotal: arrivals.length, chartSampling: null, chartLoading: false, chartArrivals: [] });
    }
  },

  // Shared State reads go to /api/shared-state, not the deprecated
  // /api/data-store/buckets aliases: Shared State is a core facility, so its API
  // must not read as a corner of historical storage (ADR-0016).
  fetchSharedStateBuckets: async () => {
    const current = beginRead("buckets", { changedBuckets: new Map() });
    try {
      let snapshot = await request<SharedStateBucket[]>("/api/shared-state");
      if (!current()) return;
      const changes = get().changedBuckets;
      if (snapshot.some(row => changes?.get(row.bucket) === "uncertain")) {
        // An ambiguous delete cannot tell us how many other keys survived.
        // Reconcile once, even if more events arrive during that request.
        const fallback = mergeBuckets(snapshot, get().sharedStateBuckets, changes);
        set({ changedBuckets: new Map() });
        try {
          snapshot = await request<SharedStateBucket[]>("/api/shared-state");
        } catch {
          snapshot = fallback;
        }
        if (!current()) return;
      }
      const { changedBuckets, sharedStateBuckets: live } = get();
      set({ sharedStateBuckets: mergeBuckets(snapshot, live, changedBuckets), changedBuckets: null });
    } catch (err) {
      if (!current()) return;
      set({ changedBuckets: null });
      console.warn("[data-store-store] Failed to fetch Shared State buckets:", err);
    }
  },

  fetchSharedStateEntries: async (bucket) => {
    const selected = get().selectedSharedStateBucket;
    if (selected !== null && selected !== bucket) return;
    const current = beginRead("entries", { changedKeys: new Map(), loadedBucket: null });
    try {
      const sharedStateEntries = await request<SharedStateEntry[]>(
        `/api/shared-state/${encodeURIComponent(bucket)}`,
      );
      if (!current()) return;
      const { changedKeys, changedBuckets, sharedStateEntries: live, sharedStateBuckets } = get();
      const entries = changedKeys ? mergeEntries(sharedStateEntries, live, changedKeys) : sharedStateEntries;
      set({
        sharedStateEntries: entries,
        loadedBucket: bucket,
        sharedStateBuckets: withBucketCount(sharedStateBuckets, bucket, entries.length),
        changedBuckets: changedBuckets && new Map(changedBuckets).set(bucket, "counted"),
        changedKeys: null,
      });
    } catch (err) {
      if (!current()) return;
      console.warn("[data-store-store] Failed to fetch Shared State entries:", err);
      const { changedKeys, sharedStateEntries } = get();
      set({ sharedStateEntries: sharedStateEntries.filter(row => changedKeys?.has(row.key)), changedKeys: null });
    }
  },

  fetchStats: async () => {
    const current = beginRead("stats");
    try {
      const stats = await request<DataStoreStats>("/api/data-store/stats");
      if (current()) set({ stats });
    } catch (err) {
      if (current()) console.warn("[data-store-store] Failed to fetch stats:", err);
    }
  },

  selectCollection: (name) => {
    set((s) => ({ selectedCollection: name, replacedCollection: null, ...resetCollection(s.reads) }));
  },

  selectSharedStateBucket: (name) => {
    set((s) => ({
      selectedSharedStateBucket: name, sharedStateEntries: [], changedKeys: null, loadedBucket: null,
      reads: { ...s.reads, entries: undefined },
    }));
  },

  /**
   * Fold a live Shared State change into the browsed view.
   *
   * Only a REAL change arrives here — an identical write performs no work and
   * emits nothing — so every call moves something. The expanded bucket's entries
   * and the bucket key counts are both updated, because a new key changes the
   * count the collapsed row is showing.
   */
  applySharedStateChange: ({ bucket, key, value, deleted, timestamp }) => {
    set((prev) => {
      const isExpanded = prev.selectedSharedStateBucket === bucket;
      const existing = isExpanded ? prev.sharedStateEntries.find((e) => e.key === key) : undefined;

      const sharedStateEntries = !isExpanded
        ? prev.sharedStateEntries
        : deleted
          ? prev.sharedStateEntries.filter((e) => e.key !== key)
          : existing
            ? prev.sharedStateEntries.map((e) => (e.key === key ? { key, value, updatedAt: timestamp } : e))
            // Keep the list key-ordered, matching how the server returns it, so a
            // new key does not appear in an arbitrary position.
            : [...prev.sharedStateEntries, { key, value, updatedAt: timestamp }].sort((a, b) =>
                compareNames(a.key, b.key),
              );

      // The key count only moves when a key appears or disappears, not when a
      // value is overwritten. Without the expanded entries to compare against, a
      // write to a collapsed bucket cannot be told apart from a create — so the
      // count is left alone and corrected by the next fetch, rather than guessed.
      const known = prev.sharedStateBuckets.find(b => b.bucket === bucket);
      const complete = isExpanded && !prev.changedKeys && known?.keyCount === prev.sharedStateEntries.length;
      const keyDelta = deleted ? -1 : complete && !existing ? 1 : 0;

      const counted = isExpanded && prev.loadedBucket === bucket;
      let sharedStateBuckets = prev.sharedStateBuckets;
      if (counted) {
        sharedStateBuckets = withBucketCount(sharedStateBuckets, bucket, sharedStateEntries.length);
      } else if (keyDelta !== 0 && known) {
        sharedStateBuckets = prev.sharedStateBuckets
          .map((b) => (b.bucket === bucket ? { ...b, keyCount: Math.max(0, b.keyCount + keyDelta) } : b))
          // A bucket with no keys left no longer exists, matching the server's view.
          .filter((b) => b.keyCount > 0);
      } else if (!known && !deleted) {
        sharedStateBuckets = [...prev.sharedStateBuckets, { bucket, keyCount: 1 }].sort((a, b) =>
          compareNames(a.bucket, b.bucket),
        );
      }

      const changedKeys = isExpanded && prev.changedKeys
        ? new Map(prev.changedKeys).set(key, timestamp)
        : prev.changedKeys;
      const change: BucketChange = counted ? "counted" : deleted ? "uncertain" : "written";
      const changedBuckets = prev.changedBuckets && new Map(prev.changedBuckets).set(bucket, change);
      return { sharedStateEntries, sharedStateBuckets, changedKeys, changedBuckets };
    });
  },

  /**
   * Change the visualised time range. The table returns to its first page: an
   * offset that was valid for the previous range is meaningless in the new one,
   * and silently keeping it strands the table on a page the range may not have.
   */
  setTimeRange: (range) => {
    if (range === get().timeRange) return get().setRecordsPage(0);
    set((s) => ({ timeRange: range, ...resetCollection(s.reads) }));
  },

  setRecordsPage: (page) => {
    const recordsPage = Math.max(0, page);
    if (recordsPage === get().recordsPage) return;
    set((s) => ({
      recordsPage, records: [], recordsLoading: false, tableArrivals: [], tableQuery: undefined,
      reads: { ...s.reads, table: undefined },
    }));
  },

  addRealtimeRecord: (collection, record) => {
    const state = get();
    if (state.latestRecordByCollection[collection]?.id === record.id) return;
    if (state.selectedCollection === collection) {
      // The table shows one page of a newest-first query, so a live record only
      // belongs on page 0; prepending it while the user reads an older page would
      // both misplace it and push that page past its size. The total still moves
      // so the pagination footer stays honest.
      const onFirstPage = state.recordsPage === 0 && !state.tableQuery?.offset;
      const table = acceptsRecord(record, state.tableQuery, state.records, state.tableArrivals);
      const chart = acceptsRecord(record, state.chartQuery, state.chartRecords, state.chartArrivals);
      set({
        tableArrivals: state.recordsLoading && table && onFirstPage
          ? insertRecord(state.tableArrivals, record, CHART_MAX_POINTS)
          : state.tableArrivals,
        chartArrivals: state.chartLoading && chart
          ? insertRecord(state.chartArrivals, record, CHART_MAX_POINTS)
          : state.chartArrivals,
        records: table && onFirstPage
          ? insertRecord(state.records, record, state.tableQuery?.limit ?? RECORDS_PAGE_SIZE)
          : state.records,
        recordsTotal: state.recordsTotal + Number(table),
        // The chart tracks the live edge of the range regardless of table paging.
        chartRecords: chart
          ? insertChartPoint(state.chartRecords, record, state.chartQuery?.maxPoints ?? CHART_MAX_POINTS, state.chartSampling)
          : state.chartRecords,
        chartTotal: state.chartTotal + Number(chart),
      });
    }
    // Publish the latest record for this collection so any data-collection pane
    // showing it updates live, independent of the Data Explorer's selection.
    set((prev) => ({
      latestRecordByCollection: { ...prev.latestRecordByCollection, [collection]: record },
    }));
    // Update collection metadata (increment record count)
    set((prev) => ({
      collections: prev.collections.map((c) =>
        c.name === collection
          ? { ...c, recordCount: c.recordCount + 1, newestRecord: Math.max(c.newestRecord ?? record.timestamp, record.timestamp) }
          : c,
      ),
    }));
  },

  removeCollection: (name) => {
    // A 401 may still be awaiting token renewal. Prevent a retry against a
    // new collection of the same name, even if the first request already ran.
    get().collectionWrites.get(name)?.controller?.abort();
    set((prev) => {
      const latestRecordByCollection = { ...prev.latestRecordByCollection };
      delete latestRecordByCollection[name];
      const collectionWrites = new Map(prev.collectionWrites);
      collectionWrites.delete(name);
      return {
        collectionWrites,
        paneInvalidation: { type: "deleted", collection: name },
        collections: prev.collections.filter((c) => c.name !== name),
        latestRecordByCollection,
        removedDuringList: prev.removedDuringList ? new Set(prev.removedDuringList).add(name) : null,
        ...(prev.selectedCollection === name
          ? { selectedCollection: null, ...resetCollection(prev.reads) }
          : {}),
      };
    });
  },
}));

// An ordinary token renewal preserves the view. Signing out or changing the
// authenticated identity must also invalidate in-flight reads, even on A → B → A.
useAuthStore.subscribe((next, prev) => {
  const changed = next.isAuthenticated !== prev.isAuthenticated || next.user?.id !== prev.user?.id
    || next.user?.role !== prev.user?.role || next.user?.groupId !== prev.user?.groupId;
  if (!changed) return;
  useDataStoreStore.getState().configWrite?.controller?.abort();
  for (const write of useDataStoreStore.getState().collectionWrites.values()) write.controller?.abort();
  const hadConfigRead = useDataStoreStore.getState().reads.config !== undefined;
  // Emit on every scope change, even when the store still holds its initial object.
  useDataStoreStore.setState({
    ...useDataStoreStore.getInitialState(), paneInvalidation: { type: "reset" },
  }, true);
  // Changing scope during refresh keeps the authenticated shell mounted. Its
  // mount effects will not run again to bootstrap the Data page.
  if (next.isAuthenticated && prev.isAuthenticated && hadConfigRead) {
    void useDataStoreStore.getState().fetchConfig();
  }
});
