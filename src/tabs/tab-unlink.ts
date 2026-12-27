import type { Database } from "better-sqlite3";
import type { EventEmitter } from "node:events";
import { CONFIGURATION_INVALIDATED } from "../core/event-bus.js";
import logger from "../logger.js";

function hasSelections(db: Database): boolean {
  // The registry and Data Store can also run independently of the dashboard.
  return !!db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='tab_resource_sets'").get();
}

// Unlike devices and projects, collections are created after migrations and
// have no foreign key here. Call this inside the collection delete transaction.
export function unlinkCollection(db: Database, name: string) {
  if (hasSelections(db) && db.prepare("DELETE FROM tab_resource_collections WHERE name = ?").run(name).changes) {
    db.prepare("UPDATE layout_metadata SET revision = revision + 1 WHERE singleton = 1").run();
  }
}

// Take the revision before the synchronous delete. Publish only a committed
// change. No deleted resource ID or editor mutation ID goes to other sessions.
export function watchTabUnlink(db: Database, bus: EventEmitter) {
  if (!hasSelections(db)) return () => {};
  const read = db.prepare<[], { revision: number }>("SELECT revision FROM layout_metadata WHERE singleton = 1");
  const previous = read.get()?.revision;
  return () => {
    const revision = read.get()?.revision;
    if (revision === undefined || revision === previous) return;
    try {
      bus.emit(CONFIGURATION_INVALIDATED, { resource: "layout", revision });
    } catch {
      logger.warn("Could not notify dashboard of a removed tab resource");
    }
  };
}
