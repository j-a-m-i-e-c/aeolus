import type { Migration } from "./index.js";

// A consumed submission must survive removal of the Library entry, actor or
// automation. Discard the historical result when the automation goes away.
export const libraryInstallReceipts: Migration = {
  id: 31,
  name: "library-install-receipts",
  up(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS library_install_receipts (
        actor_id TEXT NOT NULL,
        submission_id TEXT NOT NULL CHECK(length(submission_id) = 32),
        library_id TEXT NOT NULL,
        intent_hash TEXT NOT NULL CHECK(length(intent_hash) = 64),
        automation_id TEXT UNIQUE,
        result TEXT,
        CHECK ((automation_id IS NULL) = (result IS NULL)),
        PRIMARY KEY (actor_id, submission_id)
      );
      CREATE TRIGGER IF NOT EXISTS retire_library_install_receipt
        AFTER DELETE ON automation_rules
        BEGIN
          UPDATE library_install_receipts SET automation_id = NULL, result = NULL
          WHERE automation_id = OLD.id;
        END;
    `);
  },
};
