// frontend/src/components/panes/ScheduleViewerPane.tsx — Schedule Viewer pane for cron-triggered automations

import { useState, useEffect, useCallback, useRef } from "react";
import { CalendarClock, Search, Loader2 } from "lucide-react";
import type { PaneConfig } from "../../types/dashboard";
import { describeCron } from "../../lib/cron-utils";
import { authFetch } from "../../lib/auth-fetch";
import { useTabPermission } from "../../hooks/useTabPermission";
import { useReadOnlyDemo } from "../../hooks/useReadOnlyDemo";
import { useTabView } from "../tabs/tab-view";
import { ActivationDialog } from "../packages/ActivationDialog";
import { API_URL } from "../../lib/env";
import { checkAutomationList, requestAutomationToggle } from "./automation-requests";

interface Automation {
  id: string;
  name: string;
  triggerType: string;
  cronExpression?: string | null;
  enabled: boolean;
  authoredUnrestricted?: boolean;
  /** Present when the automation carries package metadata. */
  package?: { installed: boolean } | null;
}

type FilterMode = "all" | "enabled" | "disabled";

interface Props {
  config: PaneConfig;
}

export function ScheduleViewerPane({ config: _config }: Props) {
  const view = useTabView();
  const { canInteract, isAdmin } = useTabPermission(view?.tabId ?? null);
  const readOnly = useReadOnlyDemo() || (!!view && !canInteract);
  const ids = view?.resources?.projectIds;
  if (ids?.length === 0) return <EmptySchedules scoped />;
  // Retire old polls, history reads and open activation dialogs on a scope change.
  return <Schedules key={JSON.stringify([view?.tabId, ids, readOnly])}
    projectIds={ids} readOnly={readOnly} isAdmin={isAdmin} />;
}

function EmptySchedules({ scoped }: { scoped: boolean }) {
  return (
    <div className="flex flex-col items-center justify-center h-full text-[#6B7785] gap-2">
      <CalendarClock size={32} className="opacity-40" />
      <p className="text-sm">{scoped ? "No scheduled projects in this tab." : "No scheduled automations."}</p>
      <p className="text-xs">{scoped
        ? "An admin can select a project with a Schedule trigger in Tab resources."
        : "Create one with the Schedule trigger type."}</p>
    </div>
  );
}

function Schedules({ projectIds, readOnly, isAdmin }: {
  projectIds?: string[]; readOnly: boolean; isAdmin: boolean;
}) {
  const [selected] = useState(() => projectIds && new Set(projectIds));
  const [automations, setAutomations] = useState<Automation[]>([]);
  const [lastFiredMap, setLastFiredMap] = useState<Record<string, number | null>>({});
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [filter, setFilter] = useState<FilterMode>("all");
  const [togglingIds, setTogglingIds] = useState<Set<string>>(new Set());
  const [activationId, setActivationId] = useState<string | null>(null);

  const currentRead = useRef<AbortController | null>(null);
  const pending = useRef(new Map<string, "writing" | "refresh">());
  const [toggleErrors, setToggleErrors] = useState<Record<string, string>>({});

  const fetchAutomations = useCallback(() => {
    currentRead.current?.abort();
    const request = new AbortController();
    const { signal } = request;
    currentRead.current = request;

    async function readHistory(id: string) {
      try {
        const res = await authFetch(`${API_URL}/api/automations/history?ruleId=${encodeURIComponent(id)}&limit=1`, { signal });
        if (!res.ok) return;
        const entries = await res.json();
        if (signal.aborted || !Array.isArray(entries)) return;
        const time = entries[0]?.firedAt ?? entries[0]?.timestamp;
        if (entries.length && (typeof time !== "string" && typeof time !== "number")) return;
        const fired = entries.length ? new Date(time).getTime() : null;
        if (fired !== null && !Number.isFinite(fired)) return;
        setLastFiredMap(previous => ({ ...previous, [id]: fired }));
      } catch {
        // Each history is optional. Keep the last known time for this schedule.
      }
    }

    async function readList() {
      const res = await authFetch(`${API_URL}/api/automations`, { signal });
      if (!res.ok) throw new Error("Failed to fetch automations");
      const data: Automation[] = await res.json();
      if (signal.aborted) return;
      checkAutomationList(data);
      const schedules = data.filter(a => a.triggerType === "cron" && (!selected || selected.has(a.id)));
      setAutomations(schedules);
      setError(null);
      setLoading(false);
      for (const [id, phase] of pending.current) {
        if (phase === "refresh") pending.current.delete(id);
      }
      setTogglingIds(new Set(pending.current.keys()));
      setLastFiredMap(previous => Object.fromEntries(schedules.map(({ id }) => [id, previous[id] ?? null])));
      for (const schedule of schedules) void readHistory(schedule.id);
    }

    void readList().catch(() => {
      if (signal.aborted) return;
      setError("Failed to load schedules.");
      setLoading(false);
    });
  }, [selected]);

  useEffect(() => {
    fetchAutomations();
    const interval = setInterval(fetchAutomations, 30_000);
    return () => {
      clearInterval(interval);
      currentRead.current?.abort();
    };
  }, [fetchAutomations]);

  const handleToggle = ({ id, enabled, name, package: metadata }: Automation) => {
    if (pending.current.has(id)) return;
    if (!enabled && metadata) {
      setActivationId(id);
      return;
    }
    pending.current.set(id, "writing");
    setTogglingIds(new Set(pending.current.keys()));
    setToggleErrors(previous => ({ ...previous, [id]: "" }));
    void requestAutomationToggle(id, !enabled).then(confirmed => {
      if (currentRead.current?.signal.aborted) return;
      if (!confirmed) {
        setToggleErrors(previous => ({ ...previous, [id]: `Could not confirm the change to ${name}. Check its current status.` }));
      }
      // A poll started before this reply cannot confirm the current state.
      pending.current.set(id, "refresh");
      fetchAutomations();
    });
  };

  const getCronExpression = (a: Automation): string => {
    return a.cronExpression || "";
  };

  const filtered = automations.filter((a) => {
    if (filter === "enabled" && !a.enabled) return false;
    if (filter === "disabled" && a.enabled) return false;
    if (search && !a.name.toLowerCase().includes(search.toLowerCase())) return false;
    return true;
  });

  if (loading) {
    return (
      <div className="flex items-center justify-center h-full text-[#6B7785]">
        <Loader2 size={20} className="animate-spin mr-2" />
        <span className="text-sm">Loading schedules…</span>
      </div>
    );
  }

  const feedback = (
    <>
      {Object.entries(toggleErrors).map(([id, message]) => message && (
        <p key={id} role="alert" className="text-xs text-amber-400">{message}</p>
      ))}
      {error && (
        <div role="alert" className="text-xs text-[#FCA5A5]">
          {error}
          <button className="ml-2 underline" onClick={fetchAutomations}>Refresh schedules</button>
        </div>
      )}
    </>
  );

  if (error && !automations.length) return feedback;

  if (automations.length === 0) return <>{feedback}<EmptySchedules scoped={!!selected} /></>;

  return (
    <div className="flex flex-col h-full gap-3 p-2">
      {feedback}
      {!selected && <p className="text-xs text-[#B9C4CF]">All schedules you can access</p>}
      {/* Toolbar */}
      <div className="flex items-center gap-2 flex-wrap">
        {/* Search */}
        <div className="relative flex-1 min-w-[160px]">
          <Search size={14} className="absolute left-2.5 top-1/2 -translate-y-1/2 text-[#6B7785]" />
          <input
            type="text"
            placeholder="Search by name…"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="w-full pl-8 pr-3 py-1.5 text-xs bg-[#0B0F14] border border-[#2A3441] rounded-lg text-[#E6EDF3] placeholder-[#6B7785] focus:outline-none focus:border-[#3D8BFF]"
          />
        </div>

        {/* Filter pills */}
        <div className="flex items-center gap-1">
          {(["all", "enabled", "disabled"] as FilterMode[]).map((mode) => (
            <button
              key={mode}
              onClick={() => setFilter(mode)}
              className={`px-2.5 py-1 text-[10px] font-medium rounded-full capitalize transition-colors ${
                filter === mode
                  ? "bg-[#3D8BFF]/20 text-[#3D8BFF]"
                  : "bg-[#0B0F14] text-[#6B7785] hover:text-[#9AA6B2]"
              }`}
            >
              {mode}
            </button>
          ))}
        </div>
      </div>

      {/* Schedule list */}
      <div className="flex-1 overflow-y-auto space-y-2">
        {filtered.length === 0 ? (
          <div className="flex items-center justify-center py-8 text-[#6B7785] text-xs">
            No matching schedules found.
          </div>
        ) : (
          filtered.map((automation) => {
            const cron = getCronExpression(automation);
            const lastFired = lastFiredMap[automation.id];
            const isToggling = togglingIds.has(automation.id);

            return (
              <div
                key={automation.id}
                className="rounded-lg bg-[#0B0F14] border border-[#2A3441] p-3 flex items-center gap-3"
              >
                {/* Info */}
                <div className="flex-1 min-w-0">
                  <div className="flex items-center gap-2 mb-1">
                    <span className="text-sm font-medium text-[#E6EDF3] truncate">
                      {automation.name}
                    </span>
                    <span
                      className={`text-[10px] px-1.5 py-0.5 rounded font-medium ${
                        automation.enabled
                          ? "bg-[#22C55E]/20 text-[#22C55E]"
                          : "bg-[#6B7785]/20 text-[#6B7785]"
                      }`}
                    >
                      {automation.enabled ? "Enabled" : "Disabled"}
                    </span>
                  </div>
                  <div className="flex items-center gap-2 text-[11px]">
                    <code className="font-mono text-[#9AA6B2] bg-[#1C2128] px-1.5 py-0.5 rounded">
                      {cron || "—"}
                    </code>
                    <span className="text-[#6B7785] truncate">
                      {cron ? describeCron(cron) : "No expression"}
                    </span>
                  </div>
                  {lastFired != null && (
                    <div className="text-[10px] text-[#6B7785] mt-1">
                      Last fired: {new Date(lastFired).toLocaleString()}
                    </div>
                  )}
                </div>

                {/* Actions */}
                {!readOnly && (isAdmin || !automation.authoredUnrestricted) && (
                  <button
                    onClick={() => handleToggle(automation)}
                    disabled={isToggling}
                    className={`px-2 py-1 text-[10px] font-medium rounded-full transition-colors ${
                      automation.enabled
                        ? "bg-[#22C55E]/20 text-[#22C55E] hover:bg-[#22C55E]/30"
                        : "bg-[#6B7785]/20 text-[#6B7785] hover:bg-[#6B7785]/30"
                    } disabled:opacity-50`}
                  >
                    {automation.enabled ? "Disable" : "Enable"}
                  </button>
                )}
              </div>
            );
          })
        )}
      </div>
      {activationId && (
        <ActivationDialog
          automationId={activationId}
          onClose={() => { setActivationId(null); fetchAutomations(); }}
          onEnabled={() => { setActivationId(null); fetchAutomations(); }}
        />
      )}
    </div>
  );
}
