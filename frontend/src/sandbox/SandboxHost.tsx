// frontend/src/sandbox/SandboxHost.tsx — Host-side wrapper that renders a sandboxed frame
//
// Replaces the in-page `useDynamicComponent` + `<Component />` render path. It mounts
// the opaque-origin iframe (via useSandboxedComponent), forwards live props patches
// into the frame, shows an inline error on failure, and wraps everything in the
// existing CustomComponentBoundary so a host-side throw is still contained (Req 2.7).

import { useEffect, useId, useRef, useState } from "react";
import { AlertTriangle, Loader2 } from "lucide-react";
import { useAutomationStateStore } from "../store/automation-state-store";
import { CustomComponentBoundary } from "../components/CustomComponentBoundary";
import { useSandboxedComponent, type SandboxMode } from "./useSandboxedComponent";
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
  const { status, error, resume, containerRef, sendPropsPatch } = useSandboxedComponent(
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
      <div className={className ?? "relative h-full w-full"}>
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
          className="h-full w-full"
          style={{ display: status === "error" || status === "paused" ? "none" : "block" }}
        />
      </div>
    </CustomComponentBoundary>
  );
}
