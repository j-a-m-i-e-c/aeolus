import logger from "../logger.js";
import { eventBus } from "../core/event-bus.js";
import { ExecutionLog } from "../automations/execution-log.js";
import { AutomationStateStore } from "../automations/automation-state-store.js";
import { createHousekeeping } from "../core/housekeeping.js";
import { createRetentionSettings } from "../core/retention-settings.js";
import { DataStore } from "../data-store/data-store.js";
import { SharedStateStore } from "../shared-state/shared-state-store.js";
import type { Database } from "better-sqlite3";

export function createStorage(db: Database) {
  const executionLog = new ExecutionLog(200, db);

  const stateStore = new AutomationStateStore(db);
  stateStore.loadFromDb();

  // Shared State — durable current values shared between automations
  // (ADR-0016). Constructed BEFORE the Data Store and independently of it: Shared
  // State is a core state facility, so it must be available whether or not the
  // operator has enabled historical Collections.
  const sharedStateStore = new SharedStateStore(db, eventBus);

  // Data Store — optional historical Collections. Receives the Shared State
  // store so its deprecated bucket aliases delegate to the one authoritative
  // implementation instead of holding a second copy.
  const dataStore = new DataStore(db, eventBus, undefined, sharedStateStore);
  if (dataStore.isEnabled()) {
    dataStore.startRetentionTimer();
  }

  // History retention (src/core/housekeeping.ts), using the periods an admin sets on
  // the System page (execution logs default to 7 days). Command evidence is never
  // pruned. Runs at startup, every six hours, and on an admin retention change.
  // It also covers Data Store retention if the store was enabled after boot.
  const retentionSettings = createRetentionSettings(db);
  const housekeeping = createHousekeeping({
    executionLog,
    retention: () => retentionSettings.get(),
    dataStore,
    logger,
  });
  return { executionLog, stateStore, sharedStateStore, dataStore, retentionSettings, housekeeping };
}
