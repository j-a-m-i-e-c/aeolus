// frontend/src/components/CommandEvidenceInspector.tsx — platform-owned command audit surface
//
// Command Evidence is runtime provenance, not authored application UI. Keeping it in
// the Automation Pane chrome means every automation gets the same truthful history
// without asking each custom UI to spend space re-rendering Aeolus infrastructure.

import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Loader2, RefreshCw, ShieldCheck, X } from "lucide-react";
import { authFetch } from "../lib/auth-fetch";
import { API_URL } from "../lib/env";
import { useDeviceStore } from "../store/device-store";
import {
  CommandExecutionCard,
  CommandProofCard,
} from "../sandbox/ui-kit";
import {
  useCommandActivityStore,
  type CommandActivity,
} from "../store/command-activity-store";

interface Props {
  open: boolean;
  ruleId: string;
  ruleName: string;
  onClose: () => void;
}

type EvidenceRecord = Record<string, unknown> & {
  commandId: string;
  executionId?: string;
  requestedAt?: number;
  transitions?: unknown[];
};

const EMPTY_ACTIVITY: CommandActivity[] = [];
const HISTORY_LIMIT = 100;

function recordId(value: unknown): string {
  if (!value || typeof value !== "object") return "";
  const id = (value as { commandId?: unknown }).commandId;
  return typeof id === "string" ? id : "";
}

function timestampOf(value: EvidenceRecord): number {
  return typeof value.requestedAt === "number" && Number.isFinite(value.requestedAt)
    ? value.requestedAt
    : 0;
}

function mergeTransitions(history: unknown, live: unknown): unknown[] {
  const combined = new Map<string, unknown>();
  for (const source of [history, live]) {
    if (!Array.isArray(source)) continue;
    for (const entry of source) {
      if (!entry || typeof entry !== "object") continue;
      const transition = entry as { toState?: unknown; timestamp?: unknown };
      const state = typeof transition.toState === "string" ? transition.toState : "";
      const at = typeof transition.timestamp === "number" ? transition.timestamp : 0;
      if (!state) continue;
      const key = `${state}:${at}`;
      // History is passed first and carries per-rung detail. A later live copy of the
      // same transition must not erase it, while a genuinely newer transition is added.
      if (!combined.has(key)) combined.set(key, entry);
    }
  }
  return [...combined.values()].sort((a, b) => {
    const aAt = typeof (a as { timestamp?: unknown }).timestamp === "number"
      ? ((a as { timestamp: number }).timestamp)
      : 0;
    const bAt = typeof (b as { timestamp?: unknown }).timestamp === "number"
      ? ((b as { timestamp: number }).timestamp)
      : 0;
    return aAt - bAt;
  });
}

/**
 * Merge WebSocket activity into the last durable snapshot.
 *
 * The live event intentionally carries less metadata than the REST record. Spreading
 * it over the durable record advances lifecycle/terminal fields without discarding
 * intent labels, device names, capability snapshots or observation contracts.
 */
function mergeEvidence(history: EvidenceRecord[], live: CommandActivity[]): EvidenceRecord[] {
  const byId = new Map<string, EvidenceRecord>();
  for (const command of history) byId.set(command.commandId, command);

  for (const activity of live) {
    const existing = byId.get(activity.commandId);
    if (existing) {
      // A terminal record is final. Cached activity from before a restart must
      // neither reopen it nor add stages absent from the durable evidence.
      if (Number.isFinite(existing.terminalAt)) continue;

      // Durable history owns identity/context (intent, device names, capability
      // snapshot and the true requestedAt). The live feed is deliberately smaller,
      // so only let it advance lifecycle fields rather than spreading it over the
      // richer snapshot and accidentally replacing metadata with a partial view.
      byId.set(activity.commandId, {
        ...existing,
        lifecycleState: activity.lifecycleState,
        transitions: mergeTransitions(existing.transitions, activity.transitions),
        ...(existing.executionId === undefined && activity.executionId !== undefined
          ? { executionId: activity.executionId }
          : {}),
        ...(activity.terminalAt !== undefined ? { terminalAt: activity.terminalAt } : {}),
        ...(activity.success !== undefined ? { success: activity.success } : {}),
        ...(activity.failureKind !== undefined ? { failureKind: activity.failureKind } : {}),
        ...(activity.error !== undefined ? { error: activity.error } : {}),
      });
    } else {
      byId.set(activity.commandId, activity);
    }
  }

  return [...byId.values()].sort((a, b) => timestampOf(b) - timestampOf(a));
}

interface EvidenceGroup {
  key: string;
  executionId: string;
  requestedAt: number;
  commands: EvidenceRecord[];
}

function groupByExecution(commands: EvidenceRecord[]): EvidenceGroup[] {
  const grouped = new Map<string, EvidenceGroup>();
  for (const command of commands) {
    const executionId = typeof command.executionId === "string" ? command.executionId : "";
    const key = executionId || `command:${command.commandId}`;
    const existing = grouped.get(key);
    if (existing) {
      existing.commands.push(command);
      existing.requestedAt = Math.max(existing.requestedAt, timestampOf(command));
    } else {
      grouped.set(key, {
        key,
        executionId,
        requestedAt: timestampOf(command),
        commands: [command],
      });
    }
  }

  const groups = [...grouped.values()];
  for (const group of groups) {
    // Within an execution the issue order is part of the story.
    group.commands.sort((a, b) => timestampOf(a) - timestampOf(b));
  }
  groups.sort((a, b) => b.requestedAt - a.requestedAt);
  return groups;
}

function formatWhen(timestamp: number): string {
  if (!timestamp) return "Command";
  return new Date(timestamp).toLocaleString(undefined, {
    month: "short",
    day: "numeric",
    hour: "numeric",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function CommandEvidenceInspector(props: Props) {
  if (!props.open || typeof document === "undefined") return null;
  // Never show another rule's history while the new request is in flight.
  return <EvidencePanel key={props.ruleId} {...props} />;
}

function EvidencePanel({ ruleId, ruleName, onClose }: Props) {
  const snapshotVersion = useDeviceStore((state) => state.snapshotVersion);
  const request = useRef<{ controller: AbortController; refreshAfter: boolean } | null>(null);
  const liveTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const liveActivity = useCommandActivityStore(
    (state) => state.activityByRule[ruleId] ?? EMPTY_ACTIVITY,
  );
  const [history, setHistory] = useState<EvidenceRecord[]>([]);
  const [pendingBackfill, setPendingBackfill] = useState<CommandActivity[]>([]);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // A terminal event is emitted after commit. A disconnect resets the shared
  // feed, but cannot undo a result already seen in this panel. Retain only
  // recent results that still lack a final history row, scoped to this rule.
  useEffect(() => {
    const recorded = new Set(history.filter((row) => Number.isFinite(row.terminalAt)).map((row) => row.commandId));
    setPendingBackfill((earlier) => {
      const recent = new Map<string, CommandActivity>();
      for (const event of [...liveActivity, ...earlier]) {
        if (Number.isFinite(event.terminalAt) && !recorded.has(event.commandId) && !recent.has(event.commandId)) {
          recent.set(event.commandId, event);
        }
      }
      const next = [...recent.values()].slice(0, HISTORY_LIMIT);
      return next.length === earlier.length && next.every((event, i) => event === earlier[i]) ? earlier : next;
    });
  }, [history, liveActivity]);

  const fetchHistory = useCallback(async function refresh() {
    if (!ruleId) return;
    // Let a slow response finish even under sustained command traffic. At most
    // one follow-up read is needed for changes since the request began.
    if (request.current) {
      request.current.refreshAfter = true;
      return;
    }
    const active = { controller: new AbortController(), refreshAfter: false };
    request.current = active;
    const { signal } = active.controller;
    setLoading(true);
    try {
      const response = await authFetch(
        `${API_URL}/api/automations/${encodeURIComponent(ruleId)}/command-evidence?limit=${HISTORY_LIMIT}`,
        { signal },
      );
      if (!response.ok) throw new Error(`Command evidence request failed (${response.status})`);
      const body = await response.json() as { commands?: unknown };
      const commands = Array.isArray(body.commands)
        ? body.commands.filter((entry): entry is EvidenceRecord => recordId(entry) !== "")
        : [];
      if (signal.aborted) return;
      setHistory(commands);
      setError(null);
    } catch (err) {
      if (signal.aborted) return;
      setError(err instanceof Error ? err.message : "Failed to load command evidence");
    } finally {
      if (!signal.aborted) {
        request.current = null;
        if (active.refreshAfter) void refresh();
        else setLoading(false);
      }
    }
  }, [ruleId]);

  // A restart can settle commands before the socket reconnects, with no live
  // transition for this browser. Refresh once on each authenticated snapshot.
  useEffect(() => {
    void fetchHistory();
    return () => {
      request.current?.controller.abort();
      request.current = null;
      clearTimeout(liveTimer.current);
      liveTimer.current = undefined;
    };
  }, [snapshotVersion, fetchHistory]);

  // A lifecycle WebSocket event is emitted only after the durable write commits.
  // Refresh shortly afterwards so a brand-new live command picks up its intent,
  // capability snapshot and hardware names without waiting for the inspector to close.
  useEffect(() => {
    if (liveActivity.length === 0 || liveTimer.current !== undefined) return;
    liveTimer.current = setTimeout(() => {
      liveTimer.current = undefined;
      void fetchHistory();
    }, 120);
  }, [liveActivity, fetchHistory]);

  const dialog = useRef<HTMLDialogElement>(null);
  const closeButton = useRef<HTMLButtonElement>(null);
  // The modal makes the dashboard inert. Close before React removes the
  // element so the browser can return focus to the invoking Evidence button.
  useLayoutEffect(() => {
    const panel = dialog.current!;
    panel.showModal();
    closeButton.current?.focus();
    return () => panel.close();
  }, []);

  const commands = useMemo(
    () => mergeEvidence(history, [...pendingBackfill, ...liveActivity]),
    [history, pendingBackfill, liveActivity],
  );
  const groups = useMemo(() => groupByExecution(commands), [commands]);
  const liveInProgress = liveActivity.some((activity) =>
    commands.some((command) => command.commandId === activity.commandId && !Number.isFinite(command.terminalAt)),
  );

  return createPortal(
    <dialog
      ref={dialog}
      aria-label={`Command evidence for ${ruleName}`}
      onCancel={(event) => {
        event.preventDefault();
        onClose();
      }}
      className="fixed inset-0 m-0 flex h-full w-full max-h-none max-w-none justify-end border-0 bg-transparent p-0 text-inherit backdrop:bg-transparent"
    >
      <button
        type="button"
        aria-label="Close command evidence"
        aria-hidden="true"
        tabIndex={-1}
        className="absolute inset-0 bg-black/55 backdrop-blur-[1px]"
        onClick={onClose}
      />

      <div
        className="relative z-10 flex h-full w-full max-w-[720px] flex-col border-l border-[#2A3441] bg-[#0B0F14] shadow-2xl"
      >
        <div className="flex shrink-0 items-start justify-between gap-4 border-b border-[#2A3441] px-5 py-4">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-sm font-semibold text-[#E6EDF3]">
              <ShieldCheck size={17} className="text-[#5CE1E6]" />
              Command Evidence
            </div>
            <div className="mt-1 truncate text-xs text-[#9AA6B2]">{ruleName}</div>
            <div className="mt-1 text-[10px] leading-relaxed text-[#6B7785]">
              Physical commands issued by this automation. Lifecycle stages are
              recorded by Aeolus, not inferred by the UI.
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-1.5">
            <button
              type="button"
              aria-label="Refresh command evidence"
              onClick={() => void fetchHistory()}
              disabled={loading}
              className="rounded-lg border border-[#2A3441] p-2 text-[#9AA6B2] transition-colors hover:bg-[#1A2330] hover:text-[#E6EDF3] disabled:opacity-50"
            >
              <RefreshCw size={14} className={loading ? "animate-spin" : ""} />
            </button>
            <button
              type="button"
              ref={closeButton}
              aria-label="Close command evidence"
              onClick={onClose}
              className="rounded-lg border border-[#2A3441] p-2 text-[#9AA6B2] transition-colors hover:bg-[#1A2330] hover:text-[#E6EDF3]"
            >
              <X size={14} />
            </button>
          </div>
        </div>

        <div className="flex shrink-0 items-center justify-between border-b border-[#202A36] px-5 py-2.5 text-[10px] text-[#6B7785]">
          <span>
            {commands.length === 0 ? "No physical commands" : `${commands.length} recent physical command${commands.length === 1 ? "" : "s"}`}
          </span>
          {liveInProgress && !error && (
            <span className="flex items-center gap-1.5 text-[#F59E0B]">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#F59E0B]" />
              Live command in progress
            </span>
          )}
        </div>

        <div className="flex-1 overflow-y-auto px-5 pb-8 pt-2">
          {error && commands.length > 0 && (
            <div role="status" className="mt-3 text-xs text-[#F59E0B]">
              History refresh failed. Displayed evidence may be out of date.
            </div>
          )}
          {loading && commands.length === 0 && !error ? (
            <div className="flex h-48 items-center justify-center gap-2 text-xs text-[#6B7785]">
              <Loader2 size={15} className="animate-spin" />
              Loading command history…
            </div>
          ) : error && commands.length === 0 ? (
            <div className="mt-6 rounded-lg border border-[#EF4444]/25 bg-[#EF4444]/5 p-4 text-xs text-[#FCA5A5]">
              {error}
            </div>
          ) : groups.length === 0 ? (
            <div className="mt-10 rounded-xl border border-dashed border-[#2A3441] p-6 text-center">
              <ShieldCheck size={22} className="mx-auto text-[#4A5868]" />
              <div className="mt-2 text-sm font-medium text-[#9AA6B2]">No command evidence yet</div>
              <div className="mt-1 text-xs leading-relaxed text-[#6B7785]">
                This automation has not issued a recorded physical command. MQTT
                messages, logs and other non-physical actions do not manufacture evidence.
              </div>
            </div>
          ) : (
            groups.map((group) => {
              const label = formatWhen(group.requestedAt);
              if (group.executionId && group.commands.length > 1) {
                return (
                  <CommandExecutionCard
                    key={group.key}
                    label={label}
                    evidence={{
                      executionId: group.executionId,
                      commands: group.commands,
                    }}
                  />
                );
              }
              return (
                <CommandProofCard
                  key={group.key}
                  label={label}
                  evidence={group.commands[0]}
                />
              );
            })
          )}

          {commands.length >= HISTORY_LIMIT && (
            <div className="mt-4 text-center text-[10px] text-[#596675]">
              Showing the most recent {HISTORY_LIMIT} commands.
            </div>
          )}
        </div>
      </div>
    </dialog>,
    document.body,
  );
}
