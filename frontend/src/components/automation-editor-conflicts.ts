import type { RefObject } from "react";
import type { AutomationInvalidation } from "../store/configuration-invalidation-store";

// Each surface has already matched the open rule and consumed its own save echoes.
export function automationChangeNotice(change: AutomationInvalidation, revision: number | null) {
  if (change.deleted) return "This automation was deleted in another browser. Your local draft is retained.";
  if (change.revision != null && revision != null && change.revision > revision) {
    return "This automation changed in another browser. Your local draft is retained; reload and reconcile before saving.";
  }
  return null;
}

// On reconnect, compare revisions without replacing the draft. The effect owns
// this read until the editor closes, changes rule or starts another check.
export function checkEditorAfterReconnect(
  readProject: (signal: AbortSignal) => Promise<Response>,
  revision: RefObject<number | null>,
  notify: (message: string) => void,
) {
  const request = new AbortController();
  const { signal } = request;
  async function check() {
    try {
      const response = await readProject(signal);
      if (signal.aborted) return;
      if (response.status === 404) {
        notify("This automation was deleted or is no longer available. Your local draft is retained.");
        return;
      }
      if (!response.ok) return;
      const { revision: latest } = await response.json() as { revision?: number };
      if (signal.aborted) return;
      // A successful save may have advanced the baseline while reading the body.
      const baseline = revision.current;
      if (baseline != null && latest != null && Number.isInteger(latest) && latest > baseline) {
        notify("This automation changed while this browser was disconnected. Your local draft is retained; reload and reconcile before saving.");
      }
    } catch {
      // Inconclusive reads leave the draft alone. Saving still checks If-Match.
    }
  }
  void check();
  return () => request.abort();
}
