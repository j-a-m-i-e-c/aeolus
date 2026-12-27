// src/data-store/data-store.ts — Persistent historical time-series storage on better-sqlite3
//
// Collections are this module's subject: many timestamped records, queried over a
// range, bounded by retention and storage limits. The key/value side that used to
// live here is now Shared State (see src/shared-state/, ADR-0016); the bucket
// methods below survive only as deprecated delegations.

import type { Database as DatabaseType } from "better-sqlite3";
import type { EventEmitter } from "node:events";
import { unlinkCollection, watchTabUnlink } from "../tabs/tab-unlink.js";
import logger from "../logger.js";
import { DATA_STORE_COLLECTION_DELETED, DATA_STORE_QUERY, DATA_STORE_WRITE } from "../core/event-bus.js";
import { SharedStateStore } from "../shared-state/shared-state-store.js";
import { readExportSnapshot, type ExportSnapshot } from "./export-snapshot.js";
import { measureHistory } from "./history-measurement.js";
import { parseDuration } from "./duration.js";

// ─── Interfaces ──────────────────────────────────────────────────────────────

export interface DataStoreConfig {
  enabled: boolean;
  maxStorageMb: number;
  maxRecordsPerCollection: number;
  maxCollections: number;
}

export interface WriteOptions {
  tags?: Record<string, string>;
  timestamp?: number;
}

export interface QueryOptions {
  from?: string | number;
  to?: number;
  limit?: number;
  offset?: number;
  tags?: Record<string, string>;
  aggregate?: "sum" | "avg" | "min" | "max" | "count";
  field?: string;
  /**
   * Return at most this many records, spread across the whole matching range,
   * rather than the newest `limit`.
   *
   * `limit` answers "the most recent N observations", which is the right query for
   * a table page and the wrong one for a graph over a time range. Takes precedence
   * over `limit` and `offset`, which are meaningless once the result is a sample of
   * an interval rather than a page of a list.
   */
  maxPoints?: number;
}

/**
 * How a `maxPoints` query divided the requested range.
 *
 * Reported so a caller can say what it is drawing. Absent when everything in the
 * range was returned, which is the difference between "one point per 43 minutes"
 * and "every observation".
 */
export interface RangeSampling {
  /** Width of each bucket, in ms. */
  bucketMs: number;
  /** Inclusive start of the bucketed range. */
  from: number;
  /** Inclusive end of the bucketed range. */
  to: number;
}

export type QueryResult =
  | { records: DataRecord[]; total: number; sampling?: RangeSampling }
  | { value: number };

export interface DataRecord {
  id: number;
  collection: string;
  payload: Record<string, unknown>;
  tags: Record<string, string>;
  timestamp: number;
}

export interface CollectionMetadata {
  name: string;
  description: string | null;
  retentionDays: number | null;
  recordCount: number;
  oldestRecord: number | null;
  newestRecord: number | null;
  createdAt: number;
  updatedAt: number;
}

export interface DataStoreStats {
  totalRecords: number;
  totalBucketEntries: number;
  totalCollections: number;
  estimatedStorageMb: number;
  maxStorageMb: number;
  storagePercent: number;
}

// Revisions use the existing key/value table. Legacy databases begin at 1,
// with no startup writes. Keep a single durable sequence for collections so
// reusing a deleted name cannot resurrect a revision, even within one ms.
const CONFIG_REVISION = "revision:config";
const COLLECTION_SEQUENCE = "revision:collections";
const COLLECTION_PREFIX = "revision:collection:";
const GENERATION_PREFIX = "generation:collection:";

export class DataStoreRevisionConflict extends Error {}

function readRevision(value: string | null | undefined): number {
  if (value == null) return 1;
  const revision = Number(value);
  if (!Number.isSafeInteger(revision) || revision < 1 || String(revision) !== value) {
    throw new Error("Invalid stored Data Store revision");
  }
  return revision;
}

function nextRevision(revision: number): string {
  if (revision >= Number.MAX_SAFE_INTEGER) throw new Error("Data Store revision limit reached");
  return String(revision + 1);
}

// ─── Defaults ────────────────────────────────────────────────────────────────

const DEFAULT_CONFIG: DataStoreConfig = {
  enabled: false,
  maxStorageMb: 500,
  maxRecordsPerCollection: 100_000,
  maxCollections: 50,
};

/**
 * Width of one bucket when a range is sampled down to `maxPoints`.
 *
 * Rounded up so the bucket count can never exceed the ceiling: the caller asked for
 * at most that many points, and a range that divides unevenly must lose a fraction
 * of a bucket rather than gain a whole extra one.
 */
function bucketWidthMs(rangeFrom: number, rangeTo: number, maxPoints: number): number {
  const span = Math.max(1, rangeTo - rangeFrom + 1);
  return Math.max(1, Math.ceil(span / Math.max(1, maxPoints)));
}

// Logic passes runtime JSON. SQL function names cannot be bound as values,
// so only return literals for the supported operations.
function aggregateFunction(value: unknown): string {
  switch (typeof value === "string" ? value.toUpperCase() : undefined) {
    case "SUM": return "SUM";
    case "AVG": return "AVG";
    case "MIN": return "MIN";
    case "MAX": return "MAX";
    case "COUNT": return "COUNT";
    default: throw new Error("Unsupported aggregate");
  }
}

// ─── DataStore Class ─────────────────────────────────────────────────────────

export class DataStore {
  private config: DataStoreConfig;
  private retentionTimer: ReturnType<typeof setInterval> | null = null;
  /**
   * Backs the deprecated bucket aliases below.
   *
   * Injected when the composition root has already built one, so the whole
   * process shares a single Shared State implementation and a single change-event
   * source. Constructed locally otherwise (tests, tooling) so `DataStore` remains
   * usable on its own.
   */
  private readonly sharedState: SharedStateStore;

  constructor(
    private readonly db: DatabaseType,
    private readonly eventBus: EventEmitter,
    config?: Partial<DataStoreConfig>,
    sharedState?: SharedStateStore,
  ) {
    this.initSchema();
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.config = this.readConfig().config;
    this.sharedState = sharedState ?? new SharedStateStore(db, eventBus);
  }

  // ─── Schema Initialization ───────────────────────────────────────────────

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ds_config (
        key TEXT PRIMARY KEY,
        value TEXT NOT NULL
      );
    `);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ds_collections (
        name TEXT PRIMARY KEY,
        description TEXT,
        retention_days INTEGER,
        created_at INTEGER NOT NULL,
        updated_at INTEGER NOT NULL
      );
    `);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ds_records (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        collection TEXT NOT NULL REFERENCES ds_collections(name) ON DELETE CASCADE,
        payload TEXT NOT NULL,
        tags TEXT NOT NULL DEFAULT '{}',
        timestamp INTEGER NOT NULL
      );
    `);

    this.db.exec(`
      CREATE TABLE IF NOT EXISTS ds_buckets (
        bucket TEXT NOT NULL,
        key TEXT NOT NULL,
        value TEXT NOT NULL,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (bucket, key)
      );
    `);

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_ds_records_collection_ts
        ON ds_records(collection, timestamp DESC);
    `);

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_ds_records_collection_tags
        ON ds_records(collection, tags);
    `);
  }

  // ─── Config Management ───────────────────────────────────────────────────

  /** Pair current settings and their revision in one SQLite snapshot. */
  private readConfig(): { config: DataStoreConfig; revision: number } {
    const rows = this.db.prepare(`
      SELECT key, value FROM ds_config
      WHERE key IN ('enabled', 'maxStorageMb', 'maxRecordsPerCollection', 'maxCollections', ?)
    `).all(CONFIG_REVISION) as Array<{ key: string; value: string }>;
    const config = { ...this.config };
    let revision = 1;
    for (const { key, value } of rows) {
      switch (key) {
        case "enabled":
          config.enabled = value === "true";
          break;
        case "maxStorageMb":
        case "maxRecordsPerCollection":
        case "maxCollections":
          config[key] = Number(value);
          break;
        case CONFIG_REVISION:
          revision = readRevision(value);
          break;
      }
    }
    return { config, revision };
  }

  /** Persist a single config key to the ds_config table. */
  private saveConfigKey(key: string, value: string): void {
    const result = this.db.prepare(
      "INSERT OR REPLACE INTO ds_config (key, value) VALUES (?, ?)"
    ).run(key, value);
    if (result.changes !== 1) throw new Error(`Data Store setting was not saved: ${key}`);
  }

  /** Compare, merge and write under the same lock. Publish only after commit. */
  private persistConfig(changes: Partial<DataStoreConfig> | "disable", expectedRevision?: number): void {
    this.config = this.db.transaction(() => {
      const { config, revision } = this.readConfig();
      if (expectedRevision !== undefined && expectedRevision !== revision) {
        throw new DataStoreRevisionConflict("Storage settings changed. Review the current settings.");
      }
      if (changes === "disable") {
        config.enabled = false;
        this.saveConfigKey("enabled", "false");
      } else {
        Object.assign(config, changes);
        this.saveConfigKey("enabled", String(config.enabled));
        this.saveConfigKey("maxStorageMb", String(config.maxStorageMb));
        this.saveConfigKey("maxRecordsPerCollection", String(config.maxRecordsPerCollection));
        this.saveConfigKey("maxCollections", String(config.maxCollections));
      }
      this.saveConfigKey(CONFIG_REVISION, nextRevision(revision));
      return config;
    }).immediate();
  }

  /** Returns whether the Data Store is currently enabled. */
  isEnabled(): boolean {
    return this.config.enabled;
  }

  /** Enable the Data Store with the provided configuration. */
  enable(config: DataStoreConfig, expectedRevision?: number): void {
    this.persistConfig({ ...config, enabled: true }, expectedRevision);
    logger.info("Data Store enabled");
  }

  /** Disable the Data Store. Existing data is preserved. */
  disable(expectedRevision?: number): void {
    this.persistConfig("disable", expectedRevision);
    logger.info("Data Store disabled");
  }

  /** Return the current configuration. */
  getConfig(): DataStoreConfig & { revision: number } {
    const { config, revision } = this.readConfig();
    return { ...config, revision };
  }

  /** Update one or more config fields and persist. */
  updateConfig(partial: Partial<DataStoreConfig>, expectedRevision?: number): void {
    this.persistConfig(partial, expectedRevision);
    logger.info({ config: this.config }, "Data Store config updated");
  }

  // ─── Time-Series Operations ────────────────────────────────────────────────

  write(collection: string, payload: Record<string, unknown>, options?: WriteOptions): void {
    // Guard: DataStore must be enabled
    if (!this.config.enabled) {
      throw new Error("Data Store is not enabled");
    }

    // Validate payload is JSON-serializable
    let payloadJson: string;
    try {
      payloadJson = JSON.stringify(payload);
    } catch (err) {
      throw new Error(
        `Invalid payload: could not serialize to JSON — ${err instanceof Error ? err.message : String(err)}`,
      );
    }

    const tags = options?.tags ?? {};
    const tagsJson = JSON.stringify(tags);
    const timestamp = options?.timestamp ?? Date.now();

    // Keep the existing estimate of 200 bytes per record.
    const maxRecordsByStorage = Math.floor((this.config.maxStorageMb * 1024 * 1024) / 200);
    if (maxRecordsByStorage < 1) {
      throw new Error(`Data Store storage limit exceeded: ${this.config.maxStorageMb} MB budget cannot hold a record`);
    }

    // Admission and both FIFO limits are part of the same write. A rejected
    // insert must leave existing records and the collection list intact.
    const { id, globalEvicted, collectionEvicted } = this.db.transaction(() => {
      if (!this.db.prepare("SELECT 1 FROM ds_collections WHERE name = ?").get(collection)) {
        this.insertCollection(collection);
      }

      const total = this.db.prepare("SELECT COUNT(*) as cnt FROM ds_records").get() as { cnt: number };
      const globalEvicted = Math.max(0, total.cnt - maxRecordsByStorage + 1);
      if (globalEvicted > 0) {
        // At capacity each write replaces one record. The global oldest must
        // be the oldest in its own collection, so use the existing collection
        // index and compare just those candidates. A reduced budget can
        // require a larger eviction, where the original batch delete applies.
        const removed = globalEvicted === 1
          ? this.db.prepare(`
              DELETE FROM ds_records WHERE id = (
                SELECT oldest.id FROM ds_collections c
                JOIN ds_records oldest ON oldest.id = (
                  SELECT id FROM ds_records WHERE collection = c.name
                  ORDER BY timestamp ASC, id ASC LIMIT 1
                )
                ORDER BY oldest.timestamp ASC, oldest.id ASC LIMIT 1
              )
            `).run()
          : this.db.prepare(`
              DELETE FROM ds_records WHERE id IN (
                SELECT id FROM ds_records ORDER BY timestamp ASC, id ASC LIMIT ?
              )
            `).run(globalEvicted);
        if (removed.changes !== globalEvicted) throw new Error("Incomplete global FIFO eviction");
      }

      // The global eviction may already have made room in this collection.
      const current = this.db.prepare(
        "SELECT COUNT(*) as cnt FROM ds_records WHERE collection = ?"
      ).get(collection) as { cnt: number };
      const collectionEvicted = Math.max(0, current.cnt - this.config.maxRecordsPerCollection + 1);
      if (collectionEvicted > 0) {
        const removed = this.db.prepare(
          `DELETE FROM ds_records WHERE id IN (
            SELECT id FROM ds_records WHERE collection = ? ORDER BY timestamp ASC, id ASC LIMIT ?
          )`
        ).run(collection, collectionEvicted);
        if (removed.changes !== collectionEvicted) throw new Error("Incomplete collection FIFO eviction");
      }

      const result = this.db.prepare(
        "INSERT INTO ds_records (collection, payload, tags, timestamp) VALUES (?, ?, ?, ?)"
      ).run(collection, payloadJson, tagsJson, timestamp);
      if (result.changes !== 1) throw new Error("Data Store record was not inserted");
      return { id: Number(result.lastInsertRowid), globalEvicted, collectionEvicted };
    })();

    if (globalEvicted > 0) {
      logger.info(
        { evicted: globalEvicted, maxStorageMb: this.config.maxStorageMb },
        "Global FIFO eviction: deleted oldest records to remain inside Data Store storage budget",
      );
    }
    if (collectionEvicted > 0) {
      logger.info(
        { collection, evicted: collectionEvicted },
        "FIFO eviction: deleted oldest records to maintain collection size limit",
      );
    }

    // Build the record object for the event
    const record: DataRecord = {
      id,
      collection,
      payload,
      tags,
      timestamp,
    };

    this.notifyCommitted(DATA_STORE_WRITE, { collection, record });
  }

  /** A subscriber failure cannot undo a committed change. Retrying could duplicate it. */
  private notifyCommitted(event: typeof DATA_STORE_WRITE | typeof DATA_STORE_COLLECTION_DELETED,
    payload: { collection: string; record?: DataRecord }): void {
    try {
      this.eventBus.emit(event, payload);
    } catch {
      logger.error({ event, recordId: payload.record?.id }, "Data Store notification failed after commit");
    }
  }

  async exportSnapshot(collection: string, signal: AbortSignal): Promise<ExportSnapshot> {
    const start = Date.now();
    const snapshot = await readExportSnapshot(this.db, collection, start, signal);
    this.eventBus.emit(DATA_STORE_QUERY, { collection, durationMs: Date.now() - start });
    return snapshot;
  }

  query(collection: string, options?: QueryOptions): QueryResult {
    const start = Date.now();

    // Return empty result for non-existent collections (no error)
    const existsRow = this.db.prepare(
      "SELECT 1 as exists_flag FROM ds_collections WHERE name = ?"
    ).get(collection) as { exists_flag: number } | undefined;
    if (!existsRow) {
      if (options?.aggregate) {
        const durationMs = Date.now() - start;
        this.eventBus.emit(DATA_STORE_QUERY, { collection, durationMs });
        return { value: 0 };
      }
      const durationMs = Date.now() - start;
      this.eventBus.emit(DATA_STORE_QUERY, { collection, durationMs });
      return { records: [], total: 0 };
    }

    // Resolve time range
    let fromTs: number | undefined;

    if (options?.from !== undefined) {
      if (typeof options.from === "string") {
        const ms = parseDuration(options.from);
        fromTs = Date.now() - ms;
      } else {
        fromTs = options.from;
      }
    }

    const toTs = options?.to ?? Date.now();

    // Handle aggregation queries
    if (options?.aggregate) {
      const field = options.field;
      if (!field) {
        throw new Error("Aggregation requires a 'field' parameter");
      }

      const aggFn = aggregateFunction(options.aggregate);
      const whereClauses: string[] = ["collection = ?"];
      const params: unknown[] = [collection];

      if (fromTs !== undefined) {
        whereClauses.push("timestamp >= ?");
        params.push(fromTs);
      }
      if (toTs !== undefined) {
        whereClauses.push("timestamp <= ?");
        params.push(toTs);
      }

      // Tag filtering for aggregation
      if (options.tags) {
        for (const [key, value] of Object.entries(options.tags)) {
          whereClauses.push(`json_extract(tags, '$.' || ?) = ?`);
          params.push(key, value);
        }
      }

      const whereStr = whereClauses.join(" AND ");

      let sql: string;
      if (aggFn === "COUNT") {
        sql = `SELECT COUNT(*) as agg_value FROM ds_records WHERE ${whereStr}`;
      } else {
        sql = `SELECT ${aggFn}(json_extract(payload, '$.' || ?)) as agg_value FROM ds_records WHERE ${whereStr}`;
        params.unshift(field);
      }

      const row = this.db.prepare(sql).get(...params) as { agg_value: number | null } | undefined;
      const value = row?.agg_value ?? 0;

      const durationMs = Date.now() - start;
      this.eventBus.emit(DATA_STORE_QUERY, { collection, durationMs });
      return { value };
    }

    // Normal query: build WHERE clause
    const whereClauses: string[] = ["collection = ?"];
    const params: unknown[] = [collection];

    if (fromTs !== undefined) {
      whereClauses.push("timestamp >= ?");
      params.push(fromTs);
    }
    if (toTs !== undefined) {
      whereClauses.push("timestamp <= ?");
      params.push(toTs);
    }

    // Tag filtering
    if (options?.tags) {
      for (const [key, value] of Object.entries(options.tags)) {
        whereClauses.push(`json_extract(tags, '$.' || ?) = ?`);
        params.push(key, value);
      }
    }

    const whereStr = whereClauses.join(" AND ");

    // Count plus the observed span in one scan. The span is what a `maxPoints` query
    // buckets across when the caller did not pin `from`.
    const countRow = this.db.prepare(
      `SELECT COUNT(*) as cnt, MIN(timestamp) as min_ts, MAX(timestamp) as max_ts FROM ds_records WHERE ${whereStr}`,
    ).get(...params) as { cnt: number; min_ts: number | null; max_ts: number | null };
    const total = countRow.cnt;

    // Sample the range rather than page it, when asked and when it is needed. If
    // everything matching already fits inside the ceiling there is nothing to
    // sample, and returning the lot is strictly more faithful than bucketing it.
    if (options?.maxPoints !== undefined && total > options.maxPoints) {
      const rangeFrom = fromTs ?? countRow.min_ts ?? 0;
      const rangeTo = Math.max(rangeFrom, toTs);
      const records = this.sampleRange(whereStr, params, rangeFrom, rangeTo, options.maxPoints);
      const durationMs = Date.now() - start;
      this.eventBus.emit(DATA_STORE_QUERY, { collection, durationMs });
      return {
        records,
        total,
        sampling: {
          bucketMs: bucketWidthMs(rangeFrom, rangeTo, options.maxPoints),
          from: rangeFrom,
          to: rangeTo,
        },
      };
    }

    // Build the main query with ordering and pagination
    let sql = `SELECT id, collection, payload, tags, timestamp FROM ds_records WHERE ${whereStr} ORDER BY timestamp DESC`;
    const queryParams = [...params];

    // `maxPoints` bounds the result on its own, and pagination has no meaning for a
    // sample of an interval, so it replaces limit/offset rather than combining.
    const limit = options?.maxPoints ?? options?.limit;
    const offset = options?.maxPoints !== undefined ? undefined : options?.offset;

    if (limit !== undefined) {
      sql += " LIMIT ?";
      queryParams.push(limit);
    }
    if (offset !== undefined) {
      if (limit === undefined) {
        // SQLite requires LIMIT before OFFSET
        sql += " LIMIT -1";
      }
      sql += " OFFSET ?";
      queryParams.push(offset);
    }

    const rows = this.db.prepare(sql).all(...queryParams) as Array<{
      id: number;
      collection: string;
      payload: string;
      tags: string;
      timestamp: number;
    }>;

    const records: DataRecord[] = rows.map((row) => ({
      id: row.id,
      collection: row.collection,
      payload: JSON.parse(row.payload) as Record<string, unknown>,
      tags: JSON.parse(row.tags) as Record<string, string>,
      timestamp: row.timestamp,
    }));

    const durationMs = Date.now() - start;
    this.eventBus.emit(DATA_STORE_QUERY, { collection, durationMs });
    return { records, total };
  }

  /**
   * Pick one stored record from each equal-width slice of a time range.
   *
   * A newest-first `LIMIT` answers "the most recent N observations". Used for a
   * graph over a range that is the wrong question: at a five-minute sample interval
   * a 30-day range holds ~8,640 observations, so a 1,000-row ceiling returned only
   * the most recent 3.5 days while the axis still claimed 30. Bucketing the range
   * and taking one record per bucket keeps the points spread across the interval the
   * caller actually asked for.
   *
   * The representatives are real stored rows, not synthesised bucket averages: each
   * keeps its own id, payload and timestamp, so nothing in the response is a value
   * the site never recorded. `MAX(timestamp)` is the only aggregate in the statement,
   * which is what makes SQLite take the remaining bare columns from the very row that
   * supplied the maximum.
   *
   * Group only row IDs and timestamps. For an untagged query SQLite can use the
   * collection/time index without loading the JSON for every matching row. Fetch
   * the chosen rows by primary key in the same statement and snapshot.
   */
  private sampleRange(
    whereStr: string,
    whereParams: unknown[],
    rangeFrom: number,
    rangeTo: number,
    maxPoints: number,
  ): DataRecord[] {
    const bucketMs = bucketWidthMs(rangeFrom, rangeTo, maxPoints);
    // The CAST is load-bearing. better-sqlite3 binds a JS number as REAL, so
    // `(timestamp - ?) / ?` is floating-point division and every row lands in its own
    // group — the grouping silently degrades into no grouping at all. Truncating to an
    // integer is the bucket index; the offset is never negative because the range
    // start is either the caller's `from` (which the WHERE clause enforces) or the
    // smallest matching timestamp.
    const sql = `SELECT r.id, r.collection, r.payload, r.tags, sample.ts
       FROM (
         SELECT id, MAX(timestamp) AS ts
         FROM ds_records
         WHERE ${whereStr}
         GROUP BY CAST((timestamp - ?) / ? AS INTEGER)
       ) AS sample
       JOIN ds_records AS r ON r.id = sample.id
       ORDER BY sample.ts DESC`;

    const rows = this.db.prepare(sql).all(...whereParams, rangeFrom, bucketMs) as Array<{
      id: number;
      collection: string;
      payload: string;
      tags: string;
      ts: number;
    }>;

    return rows.map((row) => ({
      id: row.id,
      collection: row.collection,
      payload: JSON.parse(row.payload) as Record<string, unknown>,
      tags: JSON.parse(row.tags) as Record<string, string>,
      timestamp: row.ts,
    }));
  }

  // ─── Shared State (deprecated aliases) ───────────────────────────────────
  //
  // These were the key/value "Bucket" API. Buckets have been promoted out of the
  // historical Data Store into first-class Shared State (ADR-0016), because a
  // durable current value shared between automations is a different thing from a
  // collection of timestamped observations — and it must not disappear merely
  // because an operator has not enabled historical storage.
  //
  // They remain as thin delegations so existing callers keep working, and they
  // delegate rather than reimplement so there is exactly ONE authoritative
  // Shared State persistence path. New code uses SharedStateStore directly.

  /** @deprecated Use `SharedStateStore.get()`. */
  get(bucket: string, key: string): unknown | undefined {
    return this.sharedState.get(bucket, key);
  }

  /**
   * @deprecated Use `SharedStateStore.set()`.
   * @returns whether the stored value actually changed.
   */
  set(bucket: string, key: string, value: unknown): boolean {
    return this.sharedState.set(bucket, key, value);
  }

  /**
   * @deprecated Use `SharedStateStore.delete()`.
   * @returns whether an entry was actually removed.
   */
  delete(bucket: string, key: string): boolean {
    return this.sharedState.delete(bucket, key);
  }

  /** @deprecated Use `SharedStateStore.listBucket()`. */
  listBucket(bucket: string): Array<{ key: string; value: unknown; updatedAt: number }> {
    return this.sharedState.listBucket(bucket);
  }

  /** @deprecated Use `SharedStateStore.listBuckets()`. */
  listBuckets(): Array<{ bucket: string; keyCount: number }> {
    return this.sharedState.listBuckets();
  }

  // ─── Collection Management ─────────────────────────────────────────────────

  /** Called only inside the transaction changing the collection metadata. */
  private checkCollectionRevision(name: string, expectedRevision?: number): void {
    if (expectedRevision === undefined) return;
    const row = this.db.prepare(`
      SELECT v.value FROM ds_collections c
      LEFT JOIN ds_config v ON v.key = ? || c.name WHERE c.name = ?
    `).get(COLLECTION_PREFIX, name) as { value: string | null } | undefined;
    if (!row || readRevision(row.value) !== expectedRevision) {
      throw new DataStoreRevisionConflict("Collection changed or was removed. Review the current collection.");
    }
  }

  private advanceCollectionRevision(name: string): string {
    const row = this.db.prepare("SELECT value FROM ds_config WHERE key = ?")
      .get(COLLECTION_SEQUENCE) as { value: string } | undefined;
    const revision = nextRevision(readRevision(row?.value));
    this.saveConfigKey(COLLECTION_SEQUENCE, revision);
    this.saveConfigKey(COLLECTION_PREFIX + name, revision);
    return revision;
  }

  createCollection(name: string, description?: string, retentionDays?: number | null): void {
    this.db.transaction(() => this.insertCollection(name, description, retentionDays))();
  }

  private insertCollection(name: string, description?: string, retentionDays?: number | null): void {
    // Check maxCollections limit
    const countRow = this.db.prepare("SELECT COUNT(*) as cnt FROM ds_collections").get() as { cnt: number };
    const currentCount = countRow.cnt;

    if (currentCount >= this.config.maxCollections) {
      logger.warn(
        { collection: name, maxCollections: this.config.maxCollections },
        "Data Store collection limit reached",
      );
      throw new Error(
        `Maximum collections limit reached: ${currentCount} >= ${this.config.maxCollections}`,
      );
    }

    const now = Date.now();
    const created = this.db.prepare(
      "INSERT INTO ds_collections (name, description, retention_days, created_at, updated_at) VALUES (?, ?, ?, ?, ?)"
    ).run(name, description ?? null, retentionDays ?? null, now, now);
    if (created.changes !== 1) throw new Error("Data Store collection was not created");
    // Record the first revision separately so a dashboard can distinguish
    // an ordinary metadata edit from a same-name, same-time replacement.
    const generation = this.advanceCollectionRevision(name);
    this.saveConfigKey(GENERATION_PREFIX + name, generation);
  }

  updateCollection(
    name: string,
    updates: { description?: string; retentionDays?: number | null },
    expectedRevision?: number,
  ): void {
    const now = Date.now();
    const setClauses: string[] = ["updated_at = ?"];
    const params: unknown[] = [now];

    if (updates.description !== undefined) {
      setClauses.push("description = ?");
      params.push(updates.description);
    }
    if ("retentionDays" in updates) {
      setClauses.push("retention_days = ?");
      params.push(updates.retentionDays ?? null);
    }

    params.push(name);
    this.db.transaction(() => {
      this.checkCollectionRevision(name, expectedRevision);
      const updated = this.db.prepare(
        `UPDATE ds_collections SET ${setClauses.join(", ")} WHERE name = ?`
      ).run(...params);
      if (updated.changes !== 1) throw new Error(`Collection not found: ${name}`);
      this.advanceCollectionRevision(name);
    }).immediate();
  }

  deleteCollection(name: string, expectedRevision?: number): void {
    const notifyUnlink = watchTabUnlink(this.db, this.eventBus);
    this.db.transaction(() => {
      this.checkCollectionRevision(name, expectedRevision);
      // Some callers use connections with foreign key cascades disabled.
      this.db.prepare("DELETE FROM ds_records WHERE collection = ?").run(name);
      if (this.db.prepare("SELECT 1 FROM ds_records WHERE collection = ? LIMIT 1").get(name)) {
        throw new Error("Data Store records were not deleted");
      }
      const result = this.db.prepare("DELETE FROM ds_collections WHERE name = ?").run(name);
      if (result.changes !== 1) throw new Error(`Collection not found: ${name}`);
      const keys = [COLLECTION_PREFIX + name, GENERATION_PREFIX + name];
      this.db.prepare("DELETE FROM ds_config WHERE key IN (?, ?)").run(...keys);
      // Legacy collections have no keys. An ignored delete must still roll back.
      if (this.db.prepare("SELECT 1 FROM ds_config WHERE key IN (?, ?)").get(...keys)) {
        throw new Error("Data Store collection revision was not removed");
      }
      unlinkCollection(this.db, name);
    }).immediate();

    notifyUnlink();
    this.notifyCommitted(DATA_STORE_COLLECTION_DELETED, { collection: name });
  }

  /** Prevent an old tab from reopening a replacement collection by name. */
  getCollectionGeneration(name: string): number | undefined {
    const row = this.db.prepare<[string, string], { value: string | null }>(
      "SELECT g.value FROM ds_collections c LEFT JOIN ds_config g ON g.key = ? WHERE c.name = ?",
    ).get(GENERATION_PREFIX + name, name);
    return row && readRevision(row.value);
  }

  /** Read a single retention policy without counting records across all collections. */
  getCollectionRetentionDays(name: string): number | null {
    const row = this.db.prepare("SELECT retention_days FROM ds_collections WHERE name = ?")
      .get(name) as { retention_days: number | null } | undefined;
    return row?.retention_days ?? null;
  }

  listCollections(includeRevision = false): Array<CollectionMetadata & { revision?: number; generation?: number }> {
    const rows = this.db.prepare(`
      SELECT
        c.name,
        c.description,
        c.retention_days,
        c.created_at,
        c.updated_at,
        v.value AS revision,
        g.value AS generation,
        COALESCE(r.record_count, 0) AS record_count,
        r.oldest_record,
        r.newest_record
      FROM ds_collections c
      LEFT JOIN ds_config v ON v.key = ? || c.name
      LEFT JOIN ds_config g ON g.key = ? || c.name
      LEFT JOIN (
        SELECT
          collection,
          COUNT(*) AS record_count,
          MIN(timestamp) AS oldest_record,
          MAX(timestamp) AS newest_record
        FROM ds_records
        GROUP BY collection
      ) r ON c.name = r.collection
    `).all(COLLECTION_PREFIX, GENERATION_PREFIX) as Array<{
      name: string;
      revision: string | null;
      generation: string | null;
      description: string | null;
      retention_days: number | null;
      created_at: number;
      updated_at: number;
      record_count: number;
      oldest_record: number | null;
      newest_record: number | null;
    }>;

    return rows.map((row) => ({
      name: row.name,
      description: row.description ?? null,
      retentionDays: row.retention_days ?? null,
      recordCount: row.record_count,
      oldestRecord: row.oldest_record ?? null,
      newestRecord: row.newest_record ?? null,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(includeRevision && { revision: readRevision(row.revision), generation: readRevision(row.generation) }),
    }));
  }

  measureHistory(signal: AbortSignal) {
    return measureHistory(this.db, signal);
  }

  getStats(): DataStoreStats {
    const recordsRow = this.db.prepare("SELECT COUNT(*) as cnt FROM ds_records").get() as { cnt: number };
    const totalRecords = recordsRow.cnt;

    // Reported for continuity of the existing stats shape, but read through the
    // authoritative Shared State store. It is deliberately NOT folded into
    // `estimatedStorageMb`/`storagePercent` below: Shared State is bounded by its
    // own per-value and total-entry limits, not by the historical storage budget,
    // and charging bounded current state against the history budget would let a
    // full history silently refuse a subsystem's summary write.
    const totalBucketEntries = this.sharedState.countEntries();

    const collectionsRow = this.db.prepare("SELECT COUNT(*) as cnt FROM ds_collections").get() as { cnt: number };
    const totalCollections = collectionsRow.cnt;

    const estimatedStorageMb = (totalRecords * 200) / (1024 * 1024);
    const storagePercent = this.config.maxStorageMb > 0
      ? (estimatedStorageMb / this.config.maxStorageMb) * 100
      : 0;

    return {
      totalRecords,
      totalBucketEntries,
      totalCollections,
      estimatedStorageMb,
      maxStorageMb: this.config.maxStorageMb,
      storagePercent,
    };
  }

  // ─── Retention Enforcement ───────────────────────────────────────────────

  enforceRetention(): void {
    const pruned = this.db.transaction(() => {
      const policies = this.db.prepare(
        "SELECT name, retention_days FROM ds_collections WHERE retention_days IS NOT NULL"
      ).all() as Array<{ name: string; retention_days: number }>;
      const now = Date.now();
      const counts = [];
      for (const { name, retention_days: retentionDays } of policies) {
        const cutoff = now - retentionDays * 86_400_000;
        const expected = this.db.prepare(
          "SELECT COUNT(*) FROM ds_records WHERE collection = ? AND timestamp < ?"
        ).pluck().get(name, cutoff);
        if (expected === 0) continue;
        const removed = this.db.prepare(
          "DELETE FROM ds_records WHERE collection = ? AND timestamp < ?"
        ).run(name, cutoff);
        if (removed.changes !== expected) throw new Error("Incomplete Data Store retention pass");
        counts.push({ collection: name, pruned: removed.changes, retentionDays });
      }
      return counts;
    })();
    for (const details of pruned) {
      logger.info(details, "Retention enforcement: pruned expired records");
    }
  }

  startRetentionTimer(): void {
    // Run retention enforcement every hour (3_600_000 ms)
    this.retentionTimer = setInterval(() => {
      try {
        this.enforceRetention();
      } catch (err) {
        logger.error(
          { error: err instanceof Error ? err.message : String(err) },
          "Retention enforcement failed",
        );
      }
    }, 3_600_000);
  }

  stopRetentionTimer(): void {
    if (this.retentionTimer) {
      clearInterval(this.retentionTimer);
      this.retentionTimer = null;
    }
  }

  dispose(): void {
    this.stopRetentionTimer();
  }
}
