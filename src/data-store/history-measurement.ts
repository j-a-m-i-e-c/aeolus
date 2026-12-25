import Database from "better-sqlite3";
import { setImmediate as yieldToLoop } from "node:timers/promises";

export interface HistoryMeasurement {
  asOf: number;
  rows: number;
  payloadBytes: number;
  tagBytes: number;
}

export class HistoryMeasurementUnavailable extends Error {}

const BATCH_SIZE = 256;
const ID_LIMIT = 2n ** 63n;

/** Measure the stored JSON without decoding it or bringing it into the JS heap. */
export async function measureHistory(db: Database.Database, signal: AbortSignal): Promise<HistoryMeasurement> {
  signal.throwIfAborted();
  // Only private in-memory tools use the original connection. Finish those reads
  // in one turn so writes can never interleave on that connection.
  const reader = db.memory ? db : new Database(db.name, { readonly: true, timeout: 0 });
  try {
    // octet_length counts bytes in the database encoding. Only WAL permits
    // holding the snapshot over several turns without blocking the writer.
    if (reader.pragma("encoding", { simple: true }) !== "UTF-8" ||
        (reader !== db && reader.pragma("journal_mode", { simple: true }) !== "wal")) {
      throw new HistoryMeasurementUnavailable("Measuring history requires a UTF-8 database with WAL enabled.");
    }
    const batch = reader.prepare<[bigint], {
      rows: bigint; lastId: bigint; payloadBytes: bigint; tagBytes: bigint;
    }>(`
      SELECT count(*) AS rows, max(id) AS lastId,
             sum(payloadBytes) AS payloadBytes, sum(tagBytes) AS tagBytes
      FROM (
        SELECT id, octet_length(payload) AS payloadBytes, octet_length(tags) AS tagBytes
        FROM ds_records WHERE id >= ? ORDER BY id LIMIT ${BATCH_SIZE}
      )
    `).safeIntegers();
    if (reader !== db) reader.exec("BEGIN");
    const asOf = Date.now();
    let rows = 0n, payloadBytes = 0n, tagBytes = 0n;
    // Keep the cursor exact for the full signed 64-bit SQLite rowid range.
    let nextId = -ID_LIMIT;
    while (nextId < ID_LIMIT) {
      const part = batch.get(nextId)!;
      if (!part.rows) break;
      rows += part.rows;
      payloadBytes += part.payloadBytes;
      tagBytes += part.tagBytes;
      nextId = part.lastId + 1n;
      if (part.rows < BATCH_SIZE) break;
      if (reader !== db) {
        await yieldToLoop();
        signal.throwIfAborted();
      }
    }
    if (payloadBytes + tagBytes > Number.MAX_SAFE_INTEGER || rows > Number.MAX_SAFE_INTEGER) {
      throw new HistoryMeasurementUnavailable("The measured history is too large to report exactly.");
    }
    return { asOf, rows: Number(rows), payloadBytes: Number(payloadBytes), tagBytes: Number(tagBytes) };
  } finally {
    // Closing the read-only handle also ends its transaction on failure or abort.
    if (reader !== db) reader.close();
  }
}
