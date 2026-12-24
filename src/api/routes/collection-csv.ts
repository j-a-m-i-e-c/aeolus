import { setImmediate as yieldToLoop } from "node:timers/promises";
import type { ExportSnapshot } from "../../data-store/export-snapshot.js";

/**
 * Escape a value for CSV output.
 * Wraps in quotes if the value contains commas, quotes, or newlines.
 */
function escapeCsvValue(value: unknown): string {
  if (value === undefined || value === null) {
    return "";
  }
  let str = typeof value === "object" ? JSON.stringify(value) : String(value);
  // Neutralise spreadsheet formula injection: a value that begins with =, +, -,
  // @ (or a leading tab/CR) is treated as a formula by Excel/LibreOffice. Prefix
  // it with a single quote so it is rendered as literal text instead. Data Store
  // content can be influenced by external devices/APIs, so this applies on export.
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (str.includes(",") || str.includes('"') || str.includes("\n") || str.includes("\r")) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

/**
 * Expand the sparse rows only as the socket drains. Map actual keys to columns
 * so a missing field (including "constructor") always produces an empty cell.
 */
export async function* collectionCsv({ fields, tags, rows }: ExportSnapshot, signal: AbortSignal) {
  const payloadColumns = new Map(fields.map((field, index) => [field, index + 1]));
  const tagColumns = new Map(tags.map((tag, index) => [tag, fields.length + index + 1]));
  const header = ["timestamp", ...fields, ...tags.map(tag => `tag:${tag}`)];
  yield header.map(escapeCsvValue).join(",") + "\n";

  let chunk = "";
  let count = 0;
  for (const row of rows) {
    const cells = new Array<string>(header.length);
    cells[0] = String(row.timestamp);
    fillColumns(cells, payloadColumns, JSON.parse(row.payload));
    fillColumns(cells, tagColumns, JSON.parse(row.tags));
    chunk += cells.join(",") + "\n";
    if (++count >= 256 || chunk.length >= 64 * 1024) {
      yield chunk;
      chunk = "";
      count = 0;
      // A local client may drain every chunk without giving timers a turn.
      await yieldToLoop();
      signal.throwIfAborted();
    }
  }
  if (chunk) yield chunk;
}

function fillColumns(cells: string[], columns: Map<string, number>, values: Record<string, unknown>) {
  for (const key of Object.keys(values)) {
    cells[columns.get(key)!] = escapeCsvValue(values[key]);
  }
}
