import { createHash } from "node:crypto";
import type { Database } from "better-sqlite3";
import { AppError, ConflictError, NotFoundError } from "../middleware/error-handler.js";

interface Intent {
  submission: { id: string; digest: string };
  name?: string;
  trigger: { type: string; topic?: string; cronExpression?: string };
  bindings?: Record<string, string>;
}

const removed = () => new AppError(410, "The installed automation has been deleted. Prepare a new installation to create another copy.");

// Take the original response snapshot, never a reconstruction from editable
// automation metadata. Persist no project source, trigger text or request body.
export function installationReceipt(db: Database, actor: string, library: string, intent: Intent) {
  const { submission, name, trigger, bindings } = intent;
  const roles = Object.entries(bindings ?? {}).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const fingerprint = createHash("sha256").update(JSON.stringify([
    library, submission.digest, name, trigger.type, trigger.topic, trigger.cronExpression, roles,
  ])).digest("hex");
  return {
    previous() {
      const row = db.prepare(`SELECT intent_hash, result FROM library_install_receipts
        WHERE actor_id = ? AND submission_id = ?`).get(actor, submission.id) as
        { intent_hash: string; result: string | null } | undefined;
      if (!row) return undefined;
      if (row.intent_hash !== fingerprint) throw new ConflictError("This submission was used for a different installation");
      if (row.result === null) throw removed();
      return JSON.parse(row.result) as { automationId: string };
    },
    record(result: { automationId: string }) {
      db.prepare(`INSERT INTO library_install_receipts
        (actor_id, submission_id, library_id, intent_hash, automation_id, result)
        VALUES (?, ?, ?, ?, ?, ?)`).run(actor, submission.id, library, fingerprint, result.automationId, JSON.stringify(result));
    },
  };
}

// A missing receipt may still be compiling. This read can never initiate work.
export function checkInstallation(db: Database, actor: string, library: string, submission: string) {
  const row = db.prepare(`SELECT a.id, a.name, a.enabled FROM library_install_receipts r
    LEFT JOIN automation_rules a ON a.id = r.automation_id
    WHERE r.actor_id = ? AND r.library_id = ? AND r.submission_id = ?`).get(actor, library, submission) as
    { id: string | null; name: string; enabled: number } | undefined;
  if (!row) throw new NotFoundError("No completed installation found");
  if (!row.id) throw removed();
  return { automationId: row.id, name: row.name, enabled: row.enabled === 1 };
}
