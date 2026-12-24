// Merge an HTTP snapshot with changes delivered over the socket since that read began.
import type { DataRecord, QueryOptions, RangeSampling, SharedStateEntry } from "./data-store-store";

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
  changed: Set<string>,
): SharedStateEntry[] {
  if (!changed.size) return snapshot;
  const merged = new Map(snapshot.map((row) => [row.key, row]));
  const current = new Map(live.map((row) => [row.key, row]));
  for (const key of changed) {
    const row = current.get(key);
    if (!row) merged.delete(key);
    else if (row.updatedAt >= (merged.get(key)?.updatedAt ?? 0)) merged.set(key, row);
  }
  return [...merged.values()].sort((a, b) => a.key.localeCompare(b.key));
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
