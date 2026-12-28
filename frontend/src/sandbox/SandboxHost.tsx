// frontend/src/sandbox/SandboxHost.tsx — Host-side wrapper that renders a sandboxed frame
//
// Replaces the in-page `useDynamicComponent` + `<Component />` render path. It mounts
// the opaque-origin iframe (via useSandboxedComponent), forwards live props patches
// into the frame, shows an inline error on failure, and wraps everything in the
// existing CustomComponentBoundary so a host-side throw is still contained (Req 2.7).

import { useEffect, useId, useRef, useState } from "react";
import { AlertTriangle, Loader2, X } from "lucide-react";
import { useAutomationStateStore } from "../store/automation-state-store";
import { CustomComponentBoundary } from "../components/CustomComponentBoundary";
import { useSandboxedComponent, type FireNotice, type SandboxMode } from "./useSandboxedComponent";
import { SANDBOX_POOL_CAP } from "./sandbox-pool";
import type { EntityType, PropsPayload } from "./rpc-types";

export interface SandboxHostProps {
  entityType: EntityType;
  /** ruleId or panelId — the immutable grant for the frame. */
  entityId: string;
  hasUiSource: boolean;
  /** Full props payload assembled by the pane (devices, ids, history, state, …). */
  props: PropsPayload;
  /** v1: both modes are isolated identically; threaded for Req 8/9. */
  mode?: SandboxMode;
  /** When true, the frame's mutating SDK ops are neutralised (read-only tab). */
  readOnly?: boolean;
  /** Presentation-only: hide showcase stimulus controls inside the frame. */
  captureMode?: boolean;
  /** The automation's active deployment generation (F2-D2); null when it has none. */
  generation?: number | null;
  className?: string;
}

const fireMessages = {
  pending: "Waiting for automation reply…",
  failed: "Automation reported failure. Check device state before retrying.",
  rejected: "Automation request rejected.",
  unknown: "No reliable reply. The automation may have run. Check device state before retrying.",
  overflow: "Earlier requests hidden. Check device state before retrying.",
};

function FireFeedback({ notice, dismiss }: { notice: FireNotice; dismiss: (sequence: number) => void }) {
  const [overdue, setOverdue] = useState(false);
  useEffect(() => {
    if (notice.state !== "pending") return;
    // This timer only changes the display. A delayed run may still finish.
    const timeout = window.setTimeout(() => setOverdue(true), 30_000);
    return () => window.clearTimeout(timeout);
  }, [notice.state]);
  const state = overdue && notice.state === "pending" ? "unknown" : notice.state;
  return (
    <div className="flex items-center justify-between gap-2 px-2 py-1 text-xs">
      <p role="status" className={state === "pending" ? "text-secondary" : "text-amber-200"}>
        {notice.sequence > 0 && `Request ${notice.sequence} · `}{fireMessages[state]}
      </p>
      {state !== "pending" && (
        <button type="button" className="rounded p-2 text-primary hover:bg-elevated"
          aria-label={notice.sequence ? `Dismiss automation request ${notice.sequence}` : "Dismiss earlier requests warning"}
          onClick={() => dismiss(notice.sequence)}>
          <X size={14} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}

export function SandboxHost({
  entityType,
  entityId,
  hasUiSource,
  props,
  mode = "untrusted",
  readOnly = false,
  captureMode = false,
  generation = null,
  className,
}: SandboxHostProps) {
  const { status, error, resume, containerRef, sendPropsPatch, fireNotices, dismissFire } = useSandboxedComponent(
    entityType,
    entityId,
    hasUiSource,
    props,
    mode,
    readOnly,
    captureMode,
    generation,
  );

  const pauseId = useId();
  const [hostFallback, setHostFallback] = useState(false);

  // Forward live props changes into the frame once it is ready. The pane recomputes
  // devices/history/lastFired/enabled/state; push them as a patch (Req 5.3).
  const version = useAutomationStateStore(s =>
    entityType === "automation" ? s.snapshotVersion[entityId] : undefined);
  const lastSentRef = useRef<{ props: string; state: string; version?: number } | null>(null);
  useEffect(() => {
    if (status !== "ready") return;
    const patch: Partial<PropsPayload> = {
      devices: props.devices,
      history: props.history,
      lastFired: props.lastFired,
      enabled: props.enabled,
    };
    const last = lastSentRef.current;
    const serialized = JSON.stringify(patch);
    const state = JSON.stringify(props.state);
    // A successful refresh can clear an optimistic key even if the host
    // sees identical values. Unrelated device/history updates must not.
    if (state !== last?.state || version !== last.version) patch.state = props.state;
    else if (serialized === last.props) return;
    lastSentRef.current = { props: serialized, state, version };
    sendPropsPatch(patch);
  }, [status, props.devices, props.history, props.lastFired, props.enabled, props.state, version, sendPropsPatch]);

  if (hostFallback) {
    return null;
  }

  return (
    <CustomComponentBoundary onFallback={() => setHostFallback(true)}>
      <div className={`flex flex-col ${className ?? "relative h-full w-full"}`}>
        {fireNotices.length > 0 && (
          <div className="max-h-[40%] shrink-0 overflow-auto rounded-lg bg-elevated">
            {fireNotices.map(notice => <FireFeedback key={notice.sequence} notice={notice} dismiss={dismissFire} />)}
          </div>
        )}
        {status === "loading" && (
          <div className="absolute inset-0 flex items-center justify-center">
            <Loader2 size={18} className="animate-spin text-[#6B7785]" />
          </div>
        )}

        {status === "paused" && (
          <div className="flex flex-col items-start gap-2 p-3 text-xs text-[#E6EDF3]">
            <p id={pauseId} role="status">
              Display paused. Up to {SANDBOX_POOL_CAP} custom panels can run at once.
              Resuming may pause another panel.
            </p>
            {/* Only this local display action stays clickable on a read-only tab. */}
            <button
              type="button"
              aria-label={`Resume panel for ${props.ruleName}`}
              aria-describedby={pauseId}
              onClick={resume}
              className="pointer-events-auto rounded-lg border border-[#5CE1E6]/50 px-3 py-2 font-medium text-[#5CE1E6] hover:bg-[#5CE1E6]/10 focus-visible:outline focus-visible:outline-2 focus-visible:outline-offset-2"
            >
              Resume panel
            </button>
          </div>
        )}

        {status === "error" && (
          <div className="flex items-center gap-2 px-3 py-2 rounded-lg bg-[#EF4444]/10 border border-[#EF4444]/30">
            <AlertTriangle size={14} className="text-[#EF4444] shrink-0" />
            <span className="text-xs text-[#EF4444]">{error ?? "Failed to load custom UI"}</span>
          </div>
        )}

        {/* The iframe is mounted into this container by the hook. Kept in the tree
            across states so the ref is stable during the handshake. */}
        <div
          ref={containerRef}
          className="min-h-0 w-full flex-1"
          style={{ display: status === "error" || status === "paused" ? "none" : "block" }}
        />
      </div>
    </CustomComponentBoundary>
  );
}
