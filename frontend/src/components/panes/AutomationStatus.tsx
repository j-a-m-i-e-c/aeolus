import type { ReactNode } from "react";
import { AlertTriangle, History, Pencil, Power, PowerOff, ShieldCheck } from "lucide-react";
import type { RuntimeStatus } from "../../lib/deployment-api";
import { CAPTURE_MODE } from "../../lib/capture-mode";
import { useCommandActivityStore } from "../../store/command-activity-store";
import { useDeviceStore } from "../../store/device-store";
import { usePermissionsStore } from "../../store/permissions-store";
import { SandboxHost } from "../../sandbox/SandboxHost";
import type { PropsPayload } from "../../sandbox/rpc-types";
import { ActivityFeed } from "../ActivityFeed";
import { FlowDiagram } from "../FlowDiagram";
import { describeAutomationTrigger, type AutomationTriggerType } from "../automation-authoring";
import type { useAutomationHistory } from "./useAutomationHistory";

export interface AutomationRule {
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

interface StatusControlsProps {
  rule: AutomationRule;
  lastFired: number | null;
  disableEdit: boolean;
  disableToggle: boolean;
  onEvidence: () => void;
  onHistory?: () => void;
  onEdit: () => void;
  onToggle: () => void;
  children: ReactNode;
}

export function AutomationStatusControls({
  rule, lastFired, disableEdit, disableToggle, onEvidence, onHistory, onEdit, onToggle, children,
}: StatusControlsProps) {
  const latestCommandActivity = useCommandActivityStore(s => s.activityByRule[rule.id]?.[0]);

  return <>
    <div className="flex items-center justify-between">
      <div className="flex-1 min-w-0">
        <div className="inline-block px-2 py-0.5 rounded text-[10px] font-mono text-[#9AA6B2] bg-[#0B0F14] border border-[#2A3441]">
          {describeAutomationTrigger(rule)}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <button
          onClick={onEvidence}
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
        {rule.ruleType === "script" && onHistory && (
          <button
            onClick={onHistory}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg text-[#9AA6B2] hover:text-[#E6EDF3] hover:bg-elevated/50 border border-[#2A3441] transition-colors"
          >
            <History size={12} />
            History
          </button>
        )}
        {rule.ruleType === "script" && (
          <button
            onClick={onEdit}
            disabled={disableEdit}
            className="flex items-center gap-1.5 px-3 py-1.5 text-xs font-medium rounded-lg text-[#9AA6B2] hover:text-[#E6EDF3] hover:bg-elevated/50 border border-[#2A3441] transition-colors"
          >
            <Pencil size={12} />
            Edit
          </button>
        )}
      </div>
    </div>

    {children}
    {rule.runtime?.state === "not-running" && (
      <div role="alert" className="flex items-start gap-2 rounded-lg border border-[#EF4444]/30 bg-[#EF4444]/10 px-3 py-2">
        <AlertTriangle size={14} className="mt-0.5 shrink-0 text-[#EF4444]" />
        <div className="min-w-0 text-xs text-[#FCA5A5]">
          <p>{rule.runtime.message}</p>
          {onHistory && (
            <button onClick={onHistory} className="mt-1 text-[11px] font-medium text-[#E6EDF3] underline-offset-2 hover:underline">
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
          onClick={onToggle}
          disabled={disableToggle}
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
          {lastFired !== null
            ? new Date(lastFired).toLocaleTimeString()
            : "—"}
        </div>
      </div>
    )}
  </>;
}

const EMPTY_HISTORY: PropsPayload["history"] = [];

interface VisualProps {
  rule: AutomationRule;
  history: ReturnType<typeof useAutomationHistory>;
  state: Record<string, unknown>;
  paneTabId: string | null;
  isAdmin: boolean;
}

export function AutomationVisual(props: VisualProps) {
  const { rule, history } = props;
  if (rule.hasUi === true) return <AutomationSandbox {...props} />;
  if (rule.structured) {
    return (
      <FlowDiagram
        trigger={rule.structured.trigger}
        conditions={rule.structured.conditions}
        actions={rule.structured.actions}
      />
    );
  }

  return <ActivityFeed entries={history.entries} error={history.error} />;
}

// Subscribe to the device registry only while displaying custom UI. Its
// existing SDK contract supplies all devices visible to the signed-in user.
function AutomationSandbox({ rule, history, state, paneTabId, isAdmin }: VisualProps) {
  const ruleId = rule.id;
  const devices = useDeviceStore(s => s.devices);
  const canInteract = usePermissionsStore(s => paneTabId ? s.canPerform(paneTabId, "interact") : false);
  const readOnly = !(isAdmin || canInteract);

  // Custom UI runs inside an opaque-origin sandbox iframe. All privileged calls
  // (control/publish/save/saveAndFire/fire/read) are handled by the shared host
  // SdkBroker over the RPC channel — never by code passed into the frame.
  const propsPayload: PropsPayload = {
    entityType: "automation",
    ruleId,
    ruleName: rule.name,
    lastFired: history.lastFired,
    enabled: rule.enabled,
    devices: Object.values(devices),
    history: history.entries ?? EMPTY_HISTORY,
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
      hasUiSource
      props={propsPayload}
      readOnly={readOnly}
      captureMode={CAPTURE_MODE}
      generation={generation}
      className="h-full w-full"
    />
  );
}
