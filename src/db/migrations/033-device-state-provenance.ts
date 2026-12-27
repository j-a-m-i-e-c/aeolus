import type { Migration } from "./index.js";

// last_seen may include optimistic changes. Existing rows have no evidence of
// when each field was observed, and reporting timeouts start disabled.
export const deviceStateProvenance: Migration = {
  id: 33,
  name: "device-state-provenance",
  up(db) {
    const columns = db.prepare("PRAGMA table_info(devices)").all() as { name: string }[];
    const names = new Set(columns.map(c => c.name));
    if (!names.has("state_provenance")) db.exec("ALTER TABLE devices ADD COLUMN state_provenance TEXT");
    if (!names.has("last_report_at")) db.exec("ALTER TABLE devices ADD COLUMN last_report_at INTEGER");
    if (!names.has("report_timeout_seconds")) db.exec("ALTER TABLE devices ADD COLUMN report_timeout_seconds INTEGER");
  },
};
