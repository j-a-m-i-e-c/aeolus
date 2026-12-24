// Merge an HTTP snapshot with changes delivered over the socket since that read began.
import type { DataRecord, QueryOptions, RangeSampling, SharedStateBucket, SharedStateEntry } from "./data-store-store";

interface Snapshot {
  records: DataRecord[];
  total: number;
  sampling?: RangeSampling;
}

/**
 * Use only arrivals buffered for this request. The old results may come from
 * another filter or a sampled window that discarded all but its last live point.
 */
export function mergeRecords(snapshot: Snapshot, live: DataRecord[], bound: number): Snapshot {
  if (!live.length) return snapshot;

  const { sampling } = snapshot;
  // Record IDs increase on insert, even for backdated observations. A visible
  // higher ID proves a lower arrival already preceded this snapshot.
  const highestId = snapshot.records.reduce((id, row) => Math.max(id, row.id), 0);
  const extra = live.filter((row) => row.id > highestId && (!sampling || row.timestamp > sampling.to));
  // Keep the server's buckets intact and append only the newest live point past
  // the sampled edge. The count still includes every arrival outside the window.
  const records = sampling
    ? [...extra.slice(0, 1), ...snapshot.records]
    : [...extra, ...snapshot.records].sort((a, b) => b.timestamp - a.timestamp).slice(0, bound);
  return { ...snapshot, records, total: snapshot.total + extra.length };
}

/** A changed key absent from the live entries was deleted during the read. */
export function mergeEntries(
  snapshot: SharedStateEntry[],
  live: SharedStateEntry[],
  changed: ReadonlyMap<string, number>,
): SharedStateEntry[] {
  if (!changed.size) return snapshot;
  const merged = new Map(snapshot.map((row) => [row.key, row]));
  const current = new Map(live.map((row) => [row.key, row]));
  for (const [key, timestamp] of changed) {
    // A delete can precede a recreation already present in the snapshot.
    if ((merged.get(key)?.updatedAt ?? 0) > timestamp) continue;
    const row = current.get(key);
    if (row) merged.set(key, row);
    else merged.delete(key);
  }
  return [...merged.values()].sort((a, b) => compareNames(a.key, b.key));
}

// Match the server's case-sensitive order when updating a list locally.
export function compareNames(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

// A socket write can be either a create or an edit. A delete after such
// a write (or without a starting count) needs a fresh count from the server.
export type BucketChange = "counted" | "written" | "uncertain";

export function mergeBuckets(
  snapshot: SharedStateBucket[],
  live: SharedStateBucket[],
  changed: ReadonlyMap<string, BucketChange> | null,
): SharedStateBucket[] {
  if (!changed?.size) return snapshot;
  const merged = new Map(snapshot.map(row => [row.bucket, row]));
  const current = new Map(live.map(row => [row.bucket, row]));
  for (const [name, change] of changed) {
    const row = current.get(name);
    if (change === "counted") {
      if (row) merged.set(name, row);
      else merged.delete(name);
    } else if (row && !merged.has(name) && change === "written") {
      // A first sighting proves existence, but cannot override a server count.
      merged.set(name, row);
    }
  }
  return [...merged.values()].sort((a, b) => compareNames(a.bucket, b.bucket));
}

/** The expanded bucket response contains every key, including concurrent edits after merging. */
export function withBucketCount(
  buckets: SharedStateBucket[], bucket: string, keyCount: number,
): SharedStateBucket[] {
  const others = buckets.filter(item => item.bucket !== bucket);
  if (!keyCount) return others;
  return [...others, { bucket, keyCount }].sort((a, b) => compareNames(a.bucket, b.bucket));
}

/** Add one live row in timestamp order. A device can backfill an older reading. */
export function insertRecord(rows: DataRecord[], record: DataRecord, bound: number): DataRecord[] {
  const index = rows.findIndex((row) => row.timestamp <= record.timestamp);
  if (index === -1 || index >= bound) return rows.length >= bound ? rows.slice(0, bound) : [...rows, record];
  return [...rows.slice(0, index), record, ...rows.slice(index, bound - 1)];
}

/** Preserve every sampled bucket. Only one raw point may extend the live edge. */
export function insertChartPoint(
  series: DataRecord[], record: DataRecord, bound: number, sampling: RangeSampling | null,
): DataRecord[] {
  if (!sampling) return insertRecord(series, record, bound);
  if (record.timestamp <= sampling.to) return series;
  const newest = series[0];
  if (!newest || newest.timestamp <= sampling.to) return [record, ...series];
  return record.timestamp < newest.timestamp ? series : [record, ...series.slice(1)];
}

const unitMs: Record<string, number> = {
  m: 60_000, h: 3_600_000, d: 86_400_000, w: 604_800_000, y: 31_536_000_000,
};

/**
 * Freeze the socket filter when the query starts. Keep the original duration
 * on the wire, so the server clock still defines the authoritative snapshot.
 */
export function liveQuery(query?: QueryOptions): QueryOptions {
  let from = query?.from;
  if (typeof from === "string") {
    const duration = /^(\d+)([mhdwy])$/.exec(from.trim());
    from = duration ? Date.now() - Number(duration[1]) * unitMs[duration[2]] : Number(from);
  }
  return { ...query, from, tags: query?.tags && { ...query.tags } };
}

/** Either transport can arrive first. Reject known IDs and rows outside this view. */
export function acceptsRecord(
  row: DataRecord, query: QueryOptions | undefined, visible: DataRecord[], pending: DataRecord[],
): boolean {
  if (visible.some((r) => r.id === row.id) || pending.some((r) => r.id === row.id)) return false;
  if (query?.to != null && row.timestamp > query.to) return false;
  if (typeof query?.from === "number" && row.timestamp < query.from) return false;
  return !query?.tags || Object.entries(query.tags).every(([key, value]) => row.tags[key] === value);
}
