// frontend/src/lib/machine-access.ts — shared helpers for the machine-access warning and
// recovery views (H3a).

import type { MachineAccessRecoveryResult } from "./project-api";

/** Fired after a recovery anywhere in the app, so every view re-reads the status. */
export const MACHINE_ACCESS_CHANGED = "aeolus:machine-access-changed";

export function notifyMachineAccessChanged(): void {
  window.dispatchEvent(new Event(MACHINE_ACCESS_CHANGED));
}

export const plural = (count: number, one: string) => `${count} ${one}${count === 1 ? "" : "s"}`;

/** What to tell the admin after a recovery. */
export function recoveryOutcome(result: MachineAccessRecoveryResult): string {
  const approvals = result.revokedEventApprovals;
  const events = approvals === 0
    ? "No event approvals were withdrawn."
    : `Recovery withdrew ${plural(approvals, "event subscription approval")}. In each receiving project, open Events → Bindings, bind the producer again and review and approve the contract.`;
  return `Machine access is working again. ${plural(result.revokedCredentials, "API key")} and ${plural(result.revokedGrants, "grant")} were revoked${
    result.archivedJournal ? ", and the untrusted record of revocations was archived" : ""
  }. Issue new keys in API clients, grant routes again, and give the new keys to every consumer. ${events}`;
}
