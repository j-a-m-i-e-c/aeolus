// src/db/migrations/030-event-subscriptions-rebind-after-withdrawal.ts — F3-E2-C2
// (application-events §6.2).
//
// A withdrawn subscription leaves `withdrawn` only by a rebind (→ `pending`), never by an
// approval. The store refuses it; this trigger refuses it to direct SQL too, beside the
// approval identity triggers of migration 029. Nothing else changes, and running it again
// changes nothing.
import type { Database as DatabaseType } from "better-sqlite3";
import type { Migration } from "./index.js";

export const eventSubscriptionsRebindAfterWithdrawal: Migration = {
  id: 30,
  name: "event-subscriptions-rebind-after-withdrawal",
  up(db: DatabaseType): void {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS project_event_subscriptions_withdrawn_needs_rebind
        BEFORE UPDATE ON project_event_subscriptions
        WHEN OLD.status = 'withdrawn' AND NEW.status = 'approved'
        BEGIN SELECT RAISE(ABORT, 'a withdrawn event subscription must be bound again before it can be approved'); END;
    `);
  },
};
