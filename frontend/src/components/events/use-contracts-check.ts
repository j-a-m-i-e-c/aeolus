// frontend/src/components/events/use-contracts-check.ts — the live check of a project's
// contracts/events.json (F3-E3).
//
// The editor owns it, so it keeps running while the author edits the file in the code view,
// and its result is still there when they come back to the Events view. Checks run after
// typing pauses, at most one at a time: a newer draft cancels an older request, and a late
// answer is ignored. Everything is scoped to one project: changing project, or removing the
// file, starts again from nothing.
import { useEffect, useRef, useState } from "react";
import {
  EventContractsRequestError, inspectEventContracts,
  type ContractError, type InspectResult, type InspectedContracts,
} from "../../lib/event-contracts-api";

export type ContractsCheck =
  | { state: "idle" }
  | { state: "checking" }
  | { state: "ok"; contracts: InspectedContracts }
  | { state: "invalid"; errors: ContractError[] }
  | { state: "unavailable"; message: string };

export interface ContractsCheckResult {
  check: ContractsCheck;
  /** The last result without errors, kept while a newer draft is checked or invalid. */
  lastGood: InspectedContracts | null;
}

export interface ContractsCheckOptions {
  /** The draft text of contracts/events.json, or null when the project has none. */
  source: string | null;
  /** The project the draft belongs to. A new scope never sees another's results. */
  scope: string;
  /** Checks start once this is true, so a project nobody looks at sends nothing. */
  enabled: boolean;
  /** For tests; defaults to the server check. */
  inspect?: (source: string, signal: AbortSignal) => Promise<InspectResult>;
  /** Milliseconds of quiet before a check. The first check in a scope runs at once. */
  debounceMs?: number;
}

const IDLE: ContractsCheckResult = { check: { state: "idle" }, lastGood: null };

export const UNAVAILABLE_IN_SESSION = "Contract checks are not available in this session (for example, the public demo). The file is still checked when the project is saved.";

export function useEventContractsCheck({ source, scope, enabled, inspect = inspectEventContracts, debounceMs = 400 }: ContractsCheckOptions): ContractsCheckResult {
  const [result, setResult] = useState<ContractsCheckResult & { scope: string }>({ ...IDLE, scope });
  const inspectRef = useRef(inspect);
  inspectRef.current = inspect;
  // The scope whose first check has run; later checks in it wait for typing to pause.
  const checkedScope = useRef<string | null>(null);

  useEffect(() => {
    if (source === null) {
      // No file: nothing to check, and nothing kept from a file that was removed.
      checkedScope.current = null;
      setResult({ ...IDLE, scope });
      return undefined;
    }
    if (!enabled) return undefined;
    const controller = new AbortController();
    const delay = checkedScope.current === scope ? debounceMs : 0;
    checkedScope.current = scope;
    setResult((previous) => ({ scope, check: { state: "checking" }, lastGood: previous.scope === scope ? previous.lastGood : null }));
    const settle = (next: (previous: ContractsCheckResult) => ContractsCheckResult) => {
      if (controller.signal.aborted) return;
      setResult((previous) => (previous.scope === scope ? { ...next(previous), scope } : previous));
    };
    const timer = setTimeout(() => {
      inspectRef.current(source, controller.signal).then((answer) => {
        settle((previous) => answer.ok
          ? { check: { state: "ok", contracts: answer.contracts }, lastGood: answer.contracts }
          : { check: { state: "invalid", errors: answer.errors }, lastGood: previous.lastGood });
      }).catch((error: unknown) => {
        const message = error instanceof EventContractsRequestError && error.status === 403
          ? UNAVAILABLE_IN_SESSION
          : error instanceof Error ? error.message : "The contracts could not be checked";
        settle((previous) => ({ check: { state: "unavailable", message }, lastGood: previous.lastGood }));
      });
    }, delay);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [source, scope, enabled, debounceMs]);

  return result.scope === scope ? { check: result.check, lastGood: result.lastGood } : IDLE;
}
