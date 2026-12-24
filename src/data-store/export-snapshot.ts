import Database from "better-sqlite3";
import { setImmediate as yieldToLoop } from "node:timers/promises";

interface StoredRow {
  timestamp: number;
  payload: string;
  tags: string;
}

export interface ExportSnapshot {
  fields: string[];
  tags: string[];
  rows: StoredRow[];
}

/**
 * One SELECT pins both the columns and values before the first yield. Keep the
 * original JSON, so the reader can close before a slow client starts downloading.
 * Memory scales with the source, even if a sparse CSV expands to many more bytes.
 */
export async function readExportSnapshot(
  db: Database.Database, name: string, cutoff: number, signal: AbortSignal,
): Promise<ExportSnapshot> {
  signal.throwIfAborted();
  // Only WAL permits concurrent writes during a long read. Private in-memory
  // databases and non-WAL tooling take a synchronous copy before yielding.
  const separate = !db.memory && db.pragma("journal_mode", { simple: true }) === "wal";
  const reader = separate ? new Database(db.name, { readonly: true, timeout: 0 }) : db;
  try {
    const select = reader.prepare<{ name: string; cutoff: number }, StoredRow>(`
      SELECT timestamp, payload, tags FROM ds_records
      WHERE collection = @name AND timestamp <= @cutoff
        AND EXISTS (SELECT 1 FROM ds_collections WHERE name = @name)
      ORDER BY timestamp DESC
    `);
    const rows: StoredRow[] = [];
    const source = separate ? select.iterate({ name, cutoff }) : select.all({ name, cutoff });
    const fields = new Set<string>();
    const tags = new Set<string>();
    let chars = 0;
    for (const row of source) {
      for (const key of Object.keys(JSON.parse(row.payload))) fields.add(key);
      for (const key of Object.keys(JSON.parse(row.tags))) tags.add(key);
      rows.push(row);
      chars += row.payload.length + row.tags.length;
      if (rows.length % 256 === 0 || chars >= 64 * 1024) {
        await yieldToLoop();
        signal.throwIfAborted();
        chars = 0;
      }
    }
    return { fields: [...fields], tags: [...tags], rows };
  } finally {
    if (separate) reader.close();
  }
}
