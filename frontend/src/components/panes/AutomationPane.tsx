// frontend/src/components/panes/AutomationPane.tsx — Self-contained automation pane (setup / status / editing)

import { useState, useEffect, useLayoutEffect, useCallback, useRef } from "react";
import {
  Power,
  PowerOff,
  Pencil,
  Save,
  X,
  Loader2,
  AlertTriangle,
  RotateCcw,
  ShieldCheck,
  History,
} from "lucide-react";
import { flushSync } from "react-dom";
import { checkAutomationList, requestAutomationToggle } from "./automation-requests";
import { authFetch } from "../../lib/auth-fetch";
import { DeferredProjectEditor } from "../DeferredProjectEditor";
import type { AutomationProjectSource } from "../AutomationProjectEditor";
import { bindingsFor } from "../events/bindings-access";
import { FlowDiagram } from "../FlowDiagram";
import { ActivityFeed } from "../ActivityFeed";
import { AutomationAuthoringFields } from "../AutomationAuthoringFields";
import { CommandEvidenceInspector } from "../CommandEvidenceInspector";
import { ActivationDialog } from "../packages/ActivationDialog";
import { DeploymentHistoryDialog } from "../deployments/DeploymentHistoryDialog";
import type { RuntimeStatus } from "../../lib/deployment-api";
import { createDefaultAutomationProject, describeAutomationTrigger, isAutomationTriggerType, matchingAutomationProject, triggerCarriesPattern, triggerIsConfigured, type AutomationTriggerType, type TranspileError } from "../automation-authoring";
import { SandboxHost } from "../../sandbox/SandboxHost";
import type { PropsPayload } from "../../sandbox/rpc-types";
import type { ExecutionEntry } from "./custom/types";
import { useDashboardStore } from "../../store/dashboard-store";
import { useAuthStore } from "../../store/auth-store";
import { usePermissionsStore } from "../../store/permissions-store";
import { useDeviceStore, type Device } from "../../store/device-store";
import { refreshRuleState, useAutomationStateStore } from "../../store/automation-state-store";
import { useCommandActivityStore } from "../../store/command-activity-store";
import { useConfigurationInvalidationStore } from "../../store/configuration-invalidation-store";
import { createMutationId } from "../../lib/mutation-id";
import type { PaneConfig } from "../../types/dashboard";

import { reserveDraftKey, useAutomationDraft } from "../../hooks/useAutomationDraft";
import { AutomationDraftBanner } from "../AutomationDraftBanner";
import { API_URL, PUBLIC_DEMO } from "../../lib/env";
import { CAPTURE_MODE } from "../../lib/capture-mode";

type PaneMode = "setup" | "status" | "editing";

// Stable empty-state reference so `ruleState ?? EMPTY_STATE` doesn't allocate a
// new object each render (keeps the stateMap useMemo dependency stable).
const EMPTY_STATE: Record<string, unknown> = {};

interface AutomationRule {
  id: string;
  name: string;
  topic: string;
  ruleType: string;
  enabled: boolean;
  hasUi?: boolean;
  triggerType?: AutomationTriggerType;
  cronExpression?: string | null;
  revision: number;
  /** The active deployment generation (F2-D2); null for form rules and older servers. */
  activeGeneration?: number | null;
  /** Whether its active source is running (F2-D2); null before the server reconciled it. */
  runtime?: RuntimeStatus | null;
  /** Present when the automation carries package metadata. */
  package?: { installed: boolean } | null;
  structured?: {
    trigger: string;
    conditions: string[];
    actions: string[];
  } | null;
}

interface Props {
  config: PaneConfig;
  paneId?: string;
}

export function AutomationPane(props: Props) {
  const ruleId = (props.config.ruleId as string) || "";
  // A new binding gets its own editor, except when this very editor just
  // created the rule and the author kept typing while the save was pending.
  const [createdId, setCreatedId] = useState<string | null>(null);
  return <AutomationPaneSession key={ruleId === createdId ? "" : ruleId}
    {...props} ruleId={ruleId} onCreated={setCreatedId} />;
}

function AutomationPaneSession({ config, paneId, ruleId, onCreated }: Props & {
  ruleId: string;
  onCreated: (id: string | null) => void;
}) {
  const updatePaneConfig = useDashboardStore((s) => s.updatePaneConfig);
  const panes = useDashboardStore((s) => s.panes);
  const activeTabId = useDashboardStore((s) => s.activeTabId);
  const isAdmin = useAuthStore((s) => s.user?.role) === "admin";
  const userId = useAuthStore((s) => s.user?.id) ?? "anonymous";
  const isPublicVisitor = PUBLIC_DEMO && !isAdmin;
  const isDemoDraft = isPublicVisitor && !ruleId && config.demoDraft === true;
  const automationInvalidation = useConfigurationInvalidationStore((state) =>
    ruleId ? state.automationById[ruleId] ?? null : null,
  );
  const reconcileSequence = useConfigurationInvalidationStore((state) => state.reconcileSequence);
  const localMutationIds = useRef(new Set<string>());
  /** Newest invalidation already acted on; see the effect that reads it. */
  const handledInvalidationSequence = useRef(0);

  // Custom-UI interactivity is gated by the tab's RBAC level: a visitor holding
  // only `read` on the pane's tab (e.g. a look-only public-demo tab) gets a
  // view-only sandbox — the broker neutralises its mutating ops, matching the
  // server (fire/state require `interact`). Admins always interact.
  const paneTabId = panes.find((p) => p.id === paneId)?.tabId ?? activeTabId ?? null;
  const canInteract = usePermissionsStore((s) => (paneTabId ? s.canPerform(paneTabId, "interact") : false));
  const customUiReadOnly = !(isAdmin || canInteract);

  // Mode state
  const [mode, setMode] = useState<PaneMode>(ruleId ? "status" : "setup");

  // Setup / editing fields
  const [name, setName] = useState(() => isDemoDraft ? String(config.ruleName || "Demo Draft") : "");
  const [triggerTopic, setTriggerTopic] = useState(() => isDemoDraft ? String(config.draftTriggerTopic || "") : "");
  const [triggerType, setTriggerType] = useState<AutomationTriggerType>(() =>
    isDemoDraft && isAutomationTriggerType(config.draftTriggerType)
      ? config.draftTriggerType
      : "mqtt",
  );
  const [cronExpression, setCronExpression] = useState(() => isDemoDraft ? String(config.draftCronExpression || "") : "");
  const [triggerValid, setTriggerValid] = useState(true);
  const [projectSource, setProjectSource] = useState<AutomationProjectSource>(() => {
    const draft = config.draftProject as AutomationProjectSource | undefined;
    return isDemoDraft && draft?.files?.length ? draft : createDefaultAutomationProject();
  });
  const [errors, setErrors] = useState<TranspileError[]>([]);
  const [saving, setSaving] = useState(false);
  const savePending = useRef(false);
  const togglePending = useRef(false);
  const [toggleError, setToggleError] = useState<string | null>(null);

  // Status mode state
  const [rule, setRule] = useState<AutomationRule | null>(null);
  const [loading, setLoading] = useState(false);
  const [toggling, setToggling] = useState(false);
  const [lastFired, setLastFired] = useState<number | null>(null);
  const [fetchError, setFetchError] = useState<string | null>(null);
  const [projectLoadError, setProjectLoadError] = useState<string | null>(null);
  const [notFound, setNotFound] = useState(false);
  const [executionHistory, setExecutionHistory] = useState<ExecutionEntry[]>([]);
  const [draftSavedAt, setDraftSavedAt] = useState<number | null>(null);
  const [evidenceOpen, setEvidenceOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const serverRevisionAtOpen = useRef<number | null>(null);
  /** The project as loaded, to tell the Endpoints view about unsaved edits. */
  const savedProjectJson = useRef<string | null>(null);
  const draftKey = `${userId}:pane:${ruleId || paneId || "new"}`;
  const draftPayload = { name, topic: triggerTopic, triggerType, cronExpression, project: projectSource };
  const draft = useAutomationDraft({
    key: draftKey,
    enabled: !isPublicVisitor && mode !== "status",
    payload: draftPayload,
    restore: (saved) => {
      setName(saved.name); setTriggerTopic(saved.topic); setTriggerType(saved.triggerType);
      setCronExpression(saved.cronExpression); setProjectSource(saved.project);
    },
  });

  // A status refresh supersedes an in-flight Edit, even when the old
  // response arrives after the fetch was aborted.
  const currentRead = useRef<AbortController | null>(null);
  const mounted = useRef(true);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      currentRead.current?.abort();
    };
  }, []);
  useLayoutEffect(() => {
    if (mode === "status") onCreated(null);
  }, [mode, onCreated]);

  const startRead = useCallback(() => {
    currentRead.current?.abort();
    currentRead.current = new AbortController();
    setLoading(true);
    return currentRead.current.signal;
  }, []);

  // Device store for custom component props
  const devices = useDeviceStore((s) => s.devices);
  const automationEvents = useDeviceStore((s) => s.automationEvents);
  const ruleState = useAutomationStateStore((s) => s.stateByRule[ruleId]) ?? EMPTY_STATE;
  const latestCommandActivity = useCommandActivityStore((s) => s.activityByRule[ruleId]?.[0]);

  useEffect(() => {
    if (!ruleId) return;
    const latest = automationEvents.find((event) => event.ruleId === ruleId);
    if (latest) setLastFired(previous => Math.max(previous ?? 0, latest.timestamp));
  }, [automationEvents, ruleId]);

  // ── Fetch rule data for status mode ──
  const fetchRule = useCallback(async () => {
    if (!ruleId) return;
    const signal = startRead();
    setFetchError(null);
    setNotFound(false);
    try {
      const res = await authFetch(`${API_URL}/api/automations`, { signal });
      if (!res.ok) throw new Error("Failed to load automations");
      const rules: AutomationRule[] = await res.json();
      if (signal.aborted) return;
      checkAutomationList(rules);
      const found = rules.find((r) => r.id === ruleId);
      if (found) {
        setRule(found);
      } else {
        setNotFound(true);
      }
    } catch (_err) {
      if (!signal.aborted) setFetchError("Failed to load automation");
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [ruleId, startRead]);

  useEffect(() => {
    const change = automationInvalidation;
    if (!ruleId || !change) return;
    // This effect also re-runs on a mode change, so without a high-water mark
    // entering the editor would replay the current invalidation as a conflict
    // against source the editor had just loaded.
    if (change.sequence <= handledInvalidationSequence.current) return;
    handledInvalidationSequence.current = change.sequence;
    if (change.mutationId && localMutationIds.current.delete(change.mutationId)) return;
    if (mode === "editing") {
      if (change.deleted) {
        setErrors([{ line: 0, column: 0, message: "This automation was deleted in another browser. Your local draft is retained." }]);
      } else if (change.revision != null && serverRevisionAtOpen.current != null && change.revision > serverRevisionAtOpen.current) {
        setErrors([{ line: 0, column: 0, message: "This automation changed in another browser. Your local draft is retained; reload and reconcile before saving." }]);
      }
      return;
    }
    void fetchRule();
  }, [automationInvalidation, ruleId, mode, fetchRule]);

  useEffect(() => {
    if (!reconcileSequence || !ruleId) return;

    // Passive panes may have missed a rename/delete while the socket was down.
    // Re-read them at every authenticated snapshot. Active editors keep their
    // local source and only compare the server revision.
    if (mode !== "editing") {
      void fetchRule();
      return;
    }

    const request = new AbortController();
    void (async () => {
      try {
        const response = await authFetch(`${API_URL}/api/automations/${ruleId}/project`, { signal: request.signal });
        if (request.signal.aborted) return;
        if (response.status === 404) {
          setErrors([{ line: 0, column: 0, message: "This automation was deleted or is no longer available. Your local draft is retained." }]);
          return;
        }
        if (!response.ok) return;
        const latest = await response.json() as { revision?: number };
        if (request.signal.aborted) return;
        if (Number.isInteger(latest.revision) && serverRevisionAtOpen.current != null && latest.revision! > serverRevisionAtOpen.current) {
          setErrors([{ line: 0, column: 0, message: "This automation changed while this browser was disconnected. Your local draft is retained; reload and reconcile before saving." }]);
        }
      } catch {}
    })();
    return () => request.abort();
  }, [reconcileSequence, ruleId, mode, fetchRule]);

  // The authenticated socket snapshot contains devices only. Recover rule
  // updates missed before authentication or while the socket was down.
  useEffect(() => {
    if (mode === "status" && ruleId) void refreshRuleState(ruleId);
  }, [mode, ruleId, reconcileSequence]);

  useEffect(() => {
    if (mode === "status" && ruleId) void fetchRule();
  }, [mode, ruleId, fetchRule]);

  // Initial history also supplies the most recent execution. A delayed HTTP
  // snapshot must never replace a newer live event.
  useEffect(() => {
    if (mode !== "status" || !ruleId) return;
    const request = new AbortController();
    const { signal } = request;
    let pending = false;
    async function readHistory(limit: number) {
      if (pending) return;
      pending = true;
      try {
        const res = await authFetch(`${API_URL}/api/automations/history?ruleId=${ruleId}&limit=${limit}`, { signal });
        if (!res.ok) return;
        const entries: ExecutionEntry[] = await res.json();
        if (signal.aborted || !Array.isArray(entries)) return;
        if (limit === 10) setExecutionHistory(entries);
        const time = entries[0]?.timestamp;
        if (Number.isFinite(time)) setLastFired(previous => Math.max(previous ?? 0, time));
      } catch {
        // History is optional. Retain the last observed execution.
      } finally {
        pending = false;
      }
    }
    void readHistory(10);
    const interval = setInterval(() => { void readHistory(1); }, 10_000);
    return () => {
      request.abort();
      clearInterval(interval);
    };
  }, [mode, ruleId]);

  // A confirmed save can outlive the tab. Only update the original binding,
  // and merge into its current config so unrelated layout changes survive.
  const updateSavedBinding = useCallback((patch: PaneConfig) => {
    if (!paneId) return;
    const current = useDashboardStore.getState().panes.find((pane) => pane.id === paneId);
    if (current?.paneType !== "automation" || (current.config.ruleId || "") !== ruleId) return;
    updatePaneConfig(paneId, { ...current.config, ...patch });
  }, [paneId, ruleId, updatePaneConfig]);

  // The editor shortcut and the button share a synchronous submission lock.
  const handleSave = () => {
    if (!name.trim() || savePending.current || saving || !triggerIsConfigured(triggerType, triggerTopic, cronExpression, triggerValid)) return;
    if (isDemoDraft) {
      if (paneId) {
        updatePaneConfig(paneId, {
          ...config,
          demoDraft: true,
          ruleName: name.trim(),
          draftTriggerTopic: triggerTopic,
          draftTriggerType: triggerType,
          draftCronExpression: cronExpression,
          draftProject: projectSource,
        });
      }
      setDraftSavedAt(Date.now());
      return;
    }
    const editing = mode === "editing";
    if (isPublicVisitor || (editing && (!ruleId || serverRevisionAtOpen.current === null))) return;
    savePending.current = true;
    setSaving(true);
    setErrors([]);
    void submit(editing);
  };

  async function submit(editing: boolean) {
    const owner = reserveDraftKey(draftKey);
    // A token refresh preserves ownership. Logout permanently ends it, even
    // if the same account logs back in before the response arrives.
    const unsubscribe = useAuthStore.subscribe((state, previous) => {
      if (state.user?.id !== previous.user?.id || (previous.isAuthenticated && !state.isAuthenticated)) {
        owner.release();
      }
    });
    try {
      const mutationId = editing ? createMutationId() : null;
      const headers: Record<string, string> = { "Content-Type": "application/json" };
      if (mutationId) {
        localMutationIds.current.add(mutationId);
        headers["X-Aeolus-Mutation-Id"] = mutationId;
        headers["If-Match"] = `"${serverRevisionAtOpen.current}"`;
      }
      const url = `${API_URL}/api/automations`;
      const res = await authFetch(editing ? `${url}/${ruleId}` : url, {
        method: editing ? "PUT" : "POST",
        headers,
        body: JSON.stringify({
          name: name.trim(),
          triggerTopic: triggerCarriesPattern(triggerType) ? triggerTopic.trim() : undefined,
          triggerType,
          cronExpression: triggerType === "cron" ? cronExpression : undefined,
          project: projectSource,
          // Scope new non-admin rules to the pane's owning tab.
          ...(!editing && { ruleType: "script", tabId: isAdmin ? undefined : paneTabId ?? undefined }),
        }),
      });
      const data = await res.json();
      if (!owner.current()) return;
      if (!res.ok) {
        if (mutationId) localMutationIds.current.delete(mutationId);
        if (res.status === 400 && Array.isArray(data?.details) && data.details.length &&
            data.details.every((item: TranspileError) => typeof item?.message === "string")) {
          setErrors(data.details.map((item: TranspileError) => ({
            message: item.message, path: typeof item.path === "string" ? item.path : undefined,
            line: Number.isInteger(item.line) ? item.line : 0, column: Number.isInteger(item.column) ? item.column : 0,
          })));
          return;
        }
        if (res.status === 409 || res.status === 400 || res.status === 403) {
          const message = typeof data?.error === "string" ? data.error : "Save refused. Check your access and the current automation.";
          setErrors([{ line: 0, column: 0, message }]);
          return;
        }
        throw new Error("Save unconfirmed");
      }
      if (data?.success !== true || typeof data.id !== "string" || !data.id.trim() ||
          !Number.isSafeInteger(data.revision) || data.revision < 1 ||
          (editing && (data.id !== ruleId || data.revision <= serverRevisionAtOpen.current!))) {
        throw new Error("Save unconfirmed");
      }

      const newer = draft.markSaved(draftPayload, `${userId}:pane:${data.id}`);
      if (newer) {
        serverRevisionAtOpen.current = data.revision;
        savedProjectJson.current = JSON.stringify(draftPayload.project);
        setErrors([{ line: 0, column: 0, message: "The submitted version was saved, but newer edits remain in this editor. Save again when ready." }]);
        if (!editing && mounted.current) {
          // Preserve this session before the dashboard's synchronous binding
          // update. A storage failure must never turn the next save into POST.
          flushSync(() => {
            onCreated(data.id);
            setRule({ id: data.id, name: name.trim(), topic: triggerTopic, triggerType,
              cronExpression, revision: data.revision, ruleType: "script", enabled: true });
            setMode("editing");
          });
        }
      } else if (editing) {
        setMode("status");
      }
      if (!editing) updateSavedBinding({ ruleId: data.id, ruleName: name.trim() });
      else if (!newer) updateSavedBinding({ ruleName: name.trim() });
    } catch {
      if (owner.current()) {
        setErrors([{ line: 0, column: 0, message: "Could not confirm the save. Check the automation list before trying again." }]);
      }
    } finally {
      unsubscribe();
      owner.release();
      savePending.current = false;
      setSaving(false);
    }
  }

  // Enabling an automation that carries a package goes through the activation screen.
  const [activating, setActivating] = useState(false);
  const handleToggle = () => {
    if (!rule || loading || toggling || togglePending.current) return;
    const enabled = !rule.enabled;
    if (enabled && rule.package) {
      setActivating(true);
      return;
    }
    togglePending.current = true;
    setToggleError(null);
    setToggling(true);
    setRule({ ...rule, enabled });
    void requestAutomationToggle(rule.id, enabled).then(confirmed => {
      if (!mounted.current) return;
      if (!confirmed) setToggleError("Could not confirm the change. Check the current automation status.");
      // Read the authoritative state. Rolling back to the captured rule can
      // erase a newer revision already received through an invalidation.
      togglePending.current = false;
      setToggling(false);
      void fetchRule();
    });
  };

  // ── Enter editing mode ──
  const handleEdit = useCallback(async () => {
    if (loading || saving || togglePending.current || rule?.ruleType !== "script") return;
    const signal = startRead();
    setProjectLoadError(null);
    try {
      // The project endpoint also projects legacy single-file automations.
      const response = await authFetch(`${API_URL}/api/automations/${rule.id}/project`, { signal });
      if (!response.ok) throw new Error("Failed to load Automation Project");
      const loaded = await response.json() as AutomationProjectSource & { automationId: string; revision: number };
      if (signal.aborted) return;
      const project = matchingAutomationProject(rule, loaded);
      if (!project) {
        setProjectLoadError("The automation changed while loading. Select Edit again after the list refreshes.");
        void fetchRule();
        return;
      }
      serverRevisionAtOpen.current = rule.revision;
      savedProjectJson.current = JSON.stringify(project);
      setProjectSource(project);
      setName(rule.name);
      setTriggerTopic(rule.topic);
      setTriggerType(rule.triggerType || "mqtt");
      setCronExpression(rule.cronExpression || "");
      setTriggerValid(true);
      setErrors([]);
      setMode("editing");
    } catch {
      if (!signal.aborted) setProjectLoadError("Failed to load Automation Project source");
    } finally {
      if (!signal.aborted) setLoading(false);
    }
  }, [rule, loading, saving, startRead, fetchRule]);

  // ── Reset pane (rule not found) ──
  const handleReset = useCallback(() => {
    if (paneId) {
      updatePaneConfig(paneId, { ...config, ruleId: "" });
    }
    setRule(null);
    setNotFound(false);
    setName("");
    setTriggerTopic("");
    setTriggerType("mqtt");
    setCronExpression("");
    setTriggerValid(true);
    setProjectSource(createDefaultAutomationProject());
    setErrors([]);
  }, [paneId, config, updatePaneConfig]);

  const saveDisabled = !name.trim() || saving || !triggerIsConfigured(triggerType, triggerTopic, cronExpression, triggerValid);

  // NOTE: The custom-component privileged callbacks (control / publish / read /
  // save / saveAndFire / fire) formerly defined here are now handled by the shared
  // host SdkBroker (frontend/src/sandbox/sandbox-host.ts). Custom UI runs inside an
  // opaque-origin sandbox iframe and reaches Aeolus only via the capability-scoped
  // Aeolus UI SDK over the RPC channel — no privileged functions are passed in.

  // ═══════════════════════════════════════════════════════════════════
  // RENDER
  // ═══════════════════════════════════════════════════════════════════

  // ── Status Mode ──
  if (mode === "status") {
    const toggleWarning = toggleError && <div role="alert" className="text-xs text-[#FCA5A5]">{toggleError}</div>;
    // Only the first load blanks the pane. A refresh (an invalidation, a reconnect, a
    // restore) keeps the loaded view, and any dialog open over it, mounted.
    if (loading && !rule) {
      return (
        <div className="h-full flex items-center justify-center">
          <Loader2 size={18} className="animate-spin text-[#6B7785]" />
        </div>
      );
    }

    if (notFound) {
      return (
        <div className="h-full flex flex-col items-center justify-center gap-3 text-center p-4">
          <AlertTriangle size={24} className="text-[#F59E0B]" />
          <div className="text-sm text-[#E6EDF3]">Rule not found</div>
          {toggleWarning}
          <div className="text-xs text-[#6B7785]">
            The linked automation may have been deleted externally.
          </div>
          <button
            onClick={handleReset}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-primary/20 text-primary border border-primary/30 hover:bg-primary/30 transition-colors"
          >
            <RotateCcw size={12} />
            Reset Pane
          </button>
        </div>
      );
    }

    if (fetchError) {
      return (
        <div className="h-full flex flex-col items-center justify-center gap-3 text-center p-4">
          <AlertTriangle size={24} className="text-[#EF4444]" />
          <div className="text-sm text-[#E6EDF3]">{fetchError}</div>
          {toggleWarning}
          <button
            onClick={() => { void fetchRule(); }}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg bg-primary/20 text-primary border border-primary/30 hover:bg-primary/30 transition-colors"
          >
            <RotateCcw size={12} />
            Retry
          </button>
        </div>
      );
    }

    if (!rule) return null;

    // Dynamic component loading — replaces static CUSTOM_COMPONENTS registry
    const hasUiSource = rule.hasUi === true;

    return (
      <>
      <div className="h-full flex flex-col p-4 gap-3 overflow-auto">
        {/* Header */}
        <div className="flex items-center justify-between">
          <div className="flex-1 min-w-0">
            <div className="inline-block px-2 py-0.5 rounded text-[10px] font-mono text-[#9AA6B2] bg-[#0B0F14] border border-[#2A3441]">
              {describeAutomationTrigger(rule)}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            <button
              onClick={() => setEvidenceOpen(true)}
              className="relative flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg text-[#9AA6B2] hover:text-[#E6EDF3] hover:bg-elevated/50 border border-[#2A3441] transition-colors"
            >
              <ShieldCheck size={12} />
              Evidence
              {latestCommandActivity && (
                <span
                  aria-hidden="true"
                  className={`h-1.5 w-1.5 rounded-full ${
                    latestCommandActivity.terminalAt === undefined
                      ? "bg-[#F59E0B] animate-pulse"
                      : latestCommandActivity.success === false
                        ? "bg-[#EF4444]"
                        : "bg-[#22C55E]"
                  }`}
                />
              )}
            </button>
            {rule.ruleType === "script" && !isPublicVisitor && (
              <button
                onClick={() => setHistoryOpen(true)}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg text-[#9AA6B2] hover:text-[#E6EDF3] hover:bg-elevated/50 border border-[#2A3441] transition-colors"
              >
                <History size={12} />
                History
              </button>
            )}
            {rule.ruleType === "script" && (
              <button
                onClick={() => { void handleEdit(); }}
                disabled={loading || saving || toggling}
                className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg text-[#9AA6B2] hover:text-[#E6EDF3] hover:bg-elevated/50 border border-[#2A3441] transition-colors"
              >
                <Pencil size={12} />
                Edit
              </button>
            )}
          </div>
        </div>

        {toggleWarning}
        {projectLoadError && (
          <div role="alert" className="text-xs text-[#FCA5A5]">{projectLoadError}</div>
        )}
        {rule.runtime?.state === "not-running" && (
          <div role="alert" className="flex items-start gap-2 rounded-lg border border-[#EF4444]/30 bg-[#EF4444]/10 px-3 py-2">
            <AlertTriangle size={14} className="mt-0.5 shrink-0 text-[#EF4444]" />
            <div className="min-w-0 text-xs text-[#FCA5A5]">
              <p>{rule.runtime.message}</p>
              {!isPublicVisitor && (
                <button onClick={() => setHistoryOpen(true)} className="mt-1 text-[11px] font-medium text-[#E6EDF3] underline-offset-2 hover:underline">
                  Open the deployment history
                </button>
              )}
            </div>
          </div>
        )}

        {/* Runtime status. Deliberate interactions belong in the project UI, not a generic bypass button. */}
        {rule.triggerType !== "none" && (
        <div className="flex items-center gap-2">
          <button
            onClick={handleToggle}
            disabled={toggling || loading}
            className={`flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg border transition-colors ${
              rule.enabled
                ? "bg-[#22C55E]/15 text-[#22C55E] border-[#22C55E]/30 hover:bg-[#22C55E]/25"
                : "bg-elevated text-[#6B7785] border-[#2A3441] hover:text-[#9AA6B2]"
            } disabled:opacity-50`}
          >
            {rule.enabled ? <Power size={12} /> : <PowerOff size={12} />}
            {rule.enabled ? "Enabled" : "Disabled"}
          </button>

          <div className="text-[10px] text-[#6B7785]">
            Last fired:{" "}
            {lastFired
              ? new Date(lastFired).toLocaleTimeString()
              : "—"}
          </div>
        </div>
        )}

        {/* Visual: Custom component, FlowDiagram, or ActivityFeed */}
        <div className="flex-1 min-h-0 overflow-auto">
          <DynamicCustomSection
            ruleId={ruleId}
            rule={rule}
            hasUiSource={hasUiSource}
            lastFired={lastFired}
            devices={devices}
            history={executionHistory}
            state={ruleState}
            readOnly={customUiReadOnly}
          />
        </div>
      </div>
      <CommandEvidenceInspector
        open={evidenceOpen}
        ruleId={ruleId}
        ruleName={rule.name}
        onClose={() => setEvidenceOpen(false)}
      />
      {historyOpen && (
        <DeploymentHistoryDialog
          automationId={rule.id}
          automationName={rule.name}
          onClose={() => { setHistoryOpen(false); void fetchRule(); }}
          onRestored={() => { void fetchRule(); }}
        />
      )}
      {activating && (
        <ActivationDialog
          automationId={rule.id}
          onClose={() => { setActivating(false); void fetchRule(); }}
          onEnabled={() => { setActivating(false); void fetchRule(); }}
        />
      )}
      </>
    );
  }

  // ── Setup Mode / Editing Mode ──
  const isEditing = mode === "editing";
  if (mode === "setup" || rule?.ruleType === "script") {
    return (
      <div className="h-full flex flex-col p-3 sm:p-4 gap-3 overflow-hidden">
        {isPublicVisitor && (
          <div className="shrink-0 rounded-lg border border-[#3BA4FF]/25 bg-[#3BA4FF]/8 px-3 py-2 text-[10px] text-[#9AA6B2]">
            <span className="font-semibold text-[#5CE1E6]">{isDemoDraft ? "Demo draft" : "Shared demo"}</span>
            {isDemoDraft
              ? " · This automation exists only in your browser and never changes the shared demo."
              : " · This is the real seeded project. You can experiment locally; shared source is never saved."}
            {draftSavedAt && isDemoDraft && <span className="ml-2 text-[#73D99A]">Draft kept locally.</span>}
          </div>
        )}
        {isPublicVisitor && !isDemoDraft ? (
          <div className="shrink-0 flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#2A3441] bg-[#0B0F14] px-3 py-2">
            <div className="min-w-0">
              <div className="text-sm font-semibold text-[#E6EDF3] truncate">{name}</div>
              <div className="text-[10px] text-[#6B7785] mt-0.5">
                {describeAutomationTrigger({ triggerType, topic: triggerTopic, cronExpression })}
              </div>
            </div>
            <span className="rounded-full border border-[#2A3441] px-2 py-1 text-[9px] uppercase tracking-wider text-[#7E8A98]">Local edits only</span>
          </div>
        ) : (
          <div className="shrink-0">
            <AutomationAuthoringFields
              name={name}
              triggerType={triggerType}
              mqttTopic={triggerTopic}
              cronExpression={cronExpression}
              onNameChange={setName}
              onTriggerTypeChange={setTriggerType}
              onMqttTopicChange={setTriggerTopic}
              onCronExpressionChange={setCronExpression}
              onTriggerValidityChange={setTriggerValid}
            />
          </div>
        )}

        {draft.recovery && <AutomationDraftBanner savedAt={draft.recovery.savedAt}
          conflict={draft.recovery.baseline !== draft.serverBaseline}
          onRestore={draft.recover} onDiscard={draft.discardRecovery} />}
        {draft.savedAt && !draft.recovery && <div role="status" className="text-[10px] text-[#73D99A]">Local recovery draft saved {new Date(draft.savedAt).toLocaleTimeString()}</div>}
        {draft.storageError && <div role="alert" className="text-xs text-amber-400">Local draft storage unavailable. Save or copy your changes before leaving.</div>}
        <div className="flex-1 min-h-0">
          <DeferredProjectEditor
            eventTrigger={triggerType === "events"}
            project={projectSource}
            projectKey={rule?.id || ruleId || paneId || "new-automation"}
            onChange={setProjectSource}
            onSave={isPublicVisitor && !isDemoDraft ? undefined : handleSave}
            errors={errors}
            readOnly={isPublicVisitor && !isDemoDraft}
            liveState={ruleState}
            // Admin-only, and never in the public demo, where the server refuses
            // every Project API management route to every session.
            endpoints={mode === "editing" && rule?.id && isAdmin && !PUBLIC_DEMO ? {
              automationId: rule.id,
              savedRevision: serverRevisionAtOpen.current,
              unsavedChanges: savedProjectJson.current !== null && JSON.stringify(projectSource) !== savedProjectJson.current,
            } : undefined}
            // The same boundary: a saved automation, a real admin, never the public demo.
            bindings={bindingsFor(mode === "editing" ? rule?.id : null, {
              isAdmin,
              publicDemo: PUBLIC_DEMO,
              unsavedChanges: savedProjectJson.current !== null && JSON.stringify(projectSource) !== savedProjectJson.current,
            })}
          />
        </div>

        <div className="flex items-center justify-end gap-2 shrink-0">
          {isPublicVisitor && isEditing && !isDemoDraft ? (
            <button
              onClick={() => setMode("status")}
              className="flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg text-[#9AA6B2] hover:text-[#E6EDF3] hover:bg-elevated/50 border border-[#2A3441] transition-colors"
            >
              <X size={12} /> Close
            </button>
          ) : (
            <>
              <button
                onClick={handleSave}
                disabled={saveDisabled}
                className="flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg bg-primary/20 text-primary border border-primary/30 hover:bg-primary/30 transition-colors disabled:opacity-40 disabled:cursor-not-allowed"
              >
                {saving ? <Loader2 size={12} className="animate-spin" /> : <Save size={12} />}
                {isDemoDraft ? "Keep Draft" : "Save Automation"}
              </button>
              {isEditing && (
                <button disabled={saving} onClick={() => setMode("status")} className="flex items-center gap-1.5 px-4 py-2 text-xs font-medium rounded-lg text-[#9AA6B2] hover:text-[#E6EDF3] hover:bg-elevated/50 border border-[#2A3441] transition-colors">
                  <X size={12} /> Cancel
                </button>
              )}
            </>
          )}
        </div>
      </div>
    );
  }

  return null;
}

interface DynamicCustomSectionProps {
  ruleId: string;
  rule: AutomationRule;
  hasUiSource: boolean;
  lastFired: number | null;
  devices: Record<string, Device>;
  history: ExecutionEntry[];
  /** Initial per-rule state snapshot passed to the sandbox at init. */
  state: Record<string, unknown>;
  /** When true, neutralise the frame's mutating SDK ops (view-only tab). */
  readOnly: boolean;
}

function DynamicCustomSection({
  ruleId,
  rule,
  hasUiSource,
  lastFired,
  devices,
  history,
  state,
  readOnly,
}: DynamicCustomSectionProps) {
  // Custom UI runs inside an opaque-origin sandbox iframe. All privileged calls
  // (control/publish/save/saveAndFire/fire/read) are handled by the shared host
  // SdkBroker over the RPC channel — never by code passed into the frame.
  if (hasUiSource) {
    const propsPayload: PropsPayload = {
      entityType: "automation",
      ruleId,
      ruleName: rule.name,
      lastFired,
      enabled: rule.enabled,
      devices: Object.values(devices),
      history,
      state,
    };
    const generation = rule.activeGeneration ?? null;
    return (
      // A new active generation is a new UI: remount the host so its frame and its
      // error boundary start fresh instead of carrying the old version's state (F2-D2).
      <SandboxHost
        key={`${ruleId}:${generation ?? "none"}`}
        entityType="automation"
        entityId={ruleId}
        hasUiSource={hasUiSource}
        props={propsPayload}
        readOnly={readOnly}
        captureMode={CAPTURE_MODE}
        generation={generation}
        className="h-full w-full"
      />
    );
  }

  if (rule.structured) {
    return (
      <FlowDiagram
        trigger={rule.structured.trigger}
        conditions={rule.structured.conditions}
        actions={rule.structured.actions}
      />
    );
  }

  return <ActivityFeed ruleId={rule.id} />;
}
