// frontend/src/sandbox/useSandboxedComponent.ts — Host-side hook that owns a sandbox frame
//
// Creates an opaque-origin sandboxed iframe, completes the handshake, transfers a
// dedicated MessagePort, registers it with the shared broker, and posts the inert
// compiled module source + initial props. Manages the frame's lifecycle against a
// bounded pool and tears everything down on unmount (Requirements 2.x, 7.3, 7.4).

import { useEffect, useRef, useState, useCallback } from "react";
import { authFetch } from "../lib/auth-fetch";
import { API_URL } from "../lib/env";
import { sandboxBroker } from "./sandbox-host";
import type { FireOutcome } from "./sdk-broker";
import { sandboxPool } from "./sandbox-pool";
import {
  RPC_CHANNEL,
  isRpcHandshake,
  isRpcFatal,
  type EntityType,
  type PropsPayload,
  type RpcInit,
  type RpcAck,
} from "./rpc-types";

/** The static sandbox document served by nginx from the public dir. */
const SANDBOX_DOCUMENT = "/sandbox.html";

/** How long to wait for the frame's handshake before failing (ms). */
const HANDSHAKE_TIMEOUT_MS = 5000;

/**
 * Operating posture. In v1 BOTH modes produce the identical `allow-scripts`-only
 * frame and enforce the same broker allowlist — trusted mode does NOT relax
 * isolation (Requirements 8.2, 8.3, 9.1). The flag is threaded so the documented
 * trusted-administrator fallback (Requirement 9.2) can be activated only via the
 * documentation correction, never by weakening the runtime here.
 */
export type SandboxMode = "trusted" | "untrusted";

export type SandboxStatus = "idle" | "loading" | "ready" | "paused" | "error";

// Sequence numbers are local to the host. The frame can reuse RPC IDs.
export interface FireNotice {
  sequence: number;
  state: Exclude<FireOutcome, "completed"> | "pending" | "overflow";
}
const MAX_FIRE_NOTICES = 3;

export interface UseSandboxedComponentResult {
  status: SandboxStatus;
  fireNotices: FireNotice[];
  dismissFire: (sequence: number) => void;
  error: string | null;
  /** Reload an evicted frame on explicit user request. */
  resume: () => void;
  /** Attach to the container element the iframe is mounted into. */
  containerRef: React.RefObject<HTMLDivElement | null>;
  /** Push a partial props update into the frame (devices/history/enabled/…). */
  sendPropsPatch: (patch: Partial<PropsPayload>) => void;
}

let frameCounter = 0;
function nextFrameId(entityId: string): string {
  frameCounter += 1;
  return `frame-${entityId}-${frameCounter}-${Math.random().toString(36).slice(2, 8)}`;
}

/** Build the sandbox iframe with the minimal capability set (allow-scripts only). */
function createSandboxIframe(): HTMLIFrameElement {
  const iframe = document.createElement("iframe");
  // ONLY allow-scripts — deliberately NO allow-same-origin (opaque origin), and no
  // allow-top-navigation / allow-popups (Requirements 2.2, 2.3, 2.4).
  iframe.setAttribute("sandbox", "allow-scripts");
  iframe.setAttribute("src", SANDBOX_DOCUMENT);
  iframe.setAttribute("title", "Custom UI sandbox");
  iframe.style.width = "100%";
  iframe.style.height = "100%";
  iframe.style.border = "0";
  iframe.style.display = "block";
  return iframe;
}

export function useSandboxedComponent(
  entityType: EntityType,
  entityId: string,
  hasUiSource: boolean,
  props: PropsPayload,
  // eslint-disable-next-line @typescript-eslint/no-unused-vars -- threaded for Req 8/9; must NOT alter v1 isolation
  mode: SandboxMode = "untrusted",
  readOnly = false,
  captureMode = false,
  /**
   * The deployment generation this frame presents (F2-D2), from the automation list.
   * Sent as `?generation=`: the server answers 409 once another generation is active,
   * so a superseded UI is never loaded as the current one. A change rebuilds the frame.
   * Null or absent for panels and for automations without deployment history.
   */
  generation: number | null = null,
): UseSandboxedComponentResult {
  const containerRef = useRef<HTMLDivElement | null>(null);
  const [status, setStatus] = useState<SandboxStatus>(hasUiSource ? "loading" : "idle");
  const [error, setError] = useState<string | null>(null);

  const [fireNotices, setFireNotices] = useState<FireNotice[]>([]);
  const dismissFire = useCallback((sequence: number) => {
    setFireNotices(current => current.filter(item => item.sequence !== sequence));
  }, []);

  const paused = status === "paused";
  const resume = () => setStatus(current => current === "paused" ? "loading" : current);

  // Read the current permission when granting the frame its port.
  const readOnlyRef = useRef(readOnly);
  readOnlyRef.current = readOnly;

  // Live frame id for prop-patch forwarding; null when no frame is active.
  const frameIdRef = useRef<string | null>(null);
  // Keep the latest props in a ref so the init payload is always current.
  const propsRef = useRef<PropsPayload>(props);
  propsRef.current = props;

  useEffect(() => {
    if (!hasUiSource || !entityId) {
      setStatus("idle");
      setError(null);
      return;
    }

    // Reacquiring on a live update would displace another panel indefinitely.
    if (paused) return;

    const request = new AbortController();
    const { signal } = request;
    const frameId = nextFrameId(entityId);
    let iframe: HTMLIFrameElement | null = null;
    let handshakeTimer: ReturnType<typeof setTimeout> | null = null;

    setStatus("loading");
    setError(null);

    /** Window-level listener: handshake (carries no port yet) + fatal errors. */
    const onWindowMessage = (event: MessageEvent) => {
      if (!iframe || event.source !== iframe.contentWindow) return;
      const data = event.data;

      if (isRpcHandshake(data)) {
        if (handshakeTimer) {
          clearTimeout(handshakeTimer);
          handshakeTimer = null;
        }
        completeHandshake();
        return;
      }

      if (isRpcFatal(data)) {
        fail(data.message);
      }
    };

    let fireCount = 0;
    const beginFire = () => {
      const sequence = ++fireCount;
      setFireNotices(current => {
        const next: FireNotice[] = [{ sequence, state: "pending" }, ...current];
        if (next.length <= MAX_FIRE_NOTICES) return next;
        return [...next.slice(0, MAX_FIRE_NOTICES), { sequence: 0, state: "overflow" }];
      });
      return (outcome: FireOutcome) => {
        if (outcome === "completed") dismissFire(sequence);
        else setFireNotices(current => current.map(item => item.sequence === sequence ? { sequence, state: outcome } : item));
      };
    };

    /** After the frame says it's ready: transfer a port, register, and init. */
    const completeHandshake = () => {
      if (signal.aborted || !iframe) return;

      const channel = new MessageChannel();
      const hostPort = channel.port1;
      const framePort = channel.port2;

      // A repeated handshake replaces the old grant and its pending notices.
      if (frameIdRef.current === frameId) setFireNotices([]);
      sandboxBroker.register({ frameId, entityType, entityId, port: hostPort, readOnly: readOnlyRef.current, beginFire });

      // Hand the frame its dedicated port via an ack (opaque origin → targetOrigin "*").
      const ack: RpcAck = { channel: RPC_CHANNEL, kind: "ack" };
      iframe.contentWindow?.postMessage(ack, "*", [framePort]);

      // Post the inert module source + initial props over the host port.
      const init: RpcInit = {
        channel: RPC_CHANNEL,
        kind: "init",
        entityType,
        moduleSource: moduleSourceRef.current,
        props: propsRef.current,
        presentation: { captureMode },
      };
      hostPort.postMessage(init);

      // Track in the pool; eviction tears this frame down (Req 7.3).
      sandboxPool.acquire(frameId, () => {
        teardown();
        setStatus("paused");
      });
      frameIdRef.current = frameId;

      if (!signal.aborted) setStatus("ready");
    };

    const fail = (message: string) => {
      if (signal.aborted) return;
      setError(message);
      setStatus("error");
      teardown();
    };

    const teardown = () => {
      if (signal.aborted) return;
      request.abort();
      if (handshakeTimer) {
        clearTimeout(handshakeTimer);
        handshakeTimer = null;
      }
      window.removeEventListener("message", onWindowMessage);
      sandboxBroker.unregister(frameId);
      setFireNotices([]);
      sandboxPool.release(frameId);
      if (iframe && iframe.parentNode) {
        iframe.parentNode.removeChild(iframe);
      }
      iframe = null;
      if (frameIdRef.current === frameId) frameIdRef.current = null;
    };

    const moduleSourceRef = { current: "" };

    // Fetch the compiled module (host holds the token; only text crosses into the frame).
    const presented = entityType === "automation" && generation !== null && Number.isInteger(generation) && generation > 0
      ? `?generation=${generation}`
      : "";
    const moduleUrl =
      entityType === "automation"
        ? `${API_URL}/api/automations/${entityId}/ui-module${presented}`
        : `${API_URL}/api/panels/${entityId}/ui-module`;

    async function loadModule() {
      try {
        const response = await authFetch(moduleUrl, { signal });
        if (signal.aborted) return;
        if (response.status === 409 && presented) {
          // Another generation became active after this pane read the list. The
          // pane refetches on the activation's invalidation and rebuilds the frame.
          fail("This automation's UI has changed. Reload to show the current version.");
          return;
        }
        if (!response.ok) {
          fail(`Failed to load UI module (${response.status})`);
          return;
        }
        moduleSourceRef.current = await response.text();
        if (signal.aborted) return;

        // Mount the iframe and begin listening for its handshake.
        window.addEventListener("message", onWindowMessage);
        iframe = createSandboxIframe();
        const container = containerRef.current;
        if (!container) {
          fail("Sandbox container not mounted");
          return;
        }
        container.appendChild(iframe);

        handshakeTimer = setTimeout(() => {
          fail("Sandbox failed to initialize (handshake timeout)");
        }, HANDSHAKE_TIMEOUT_MS);
      } catch (err) {
        if (signal.aborted) return;
        const message =
          err instanceof TypeError
            ? "Connection error — could not reach the server"
            : err instanceof Error
              ? err.message
              : "Failed to load UI module";
        fail(message);
      }
    }

    void loadModule();
    return teardown;
    // Re-create the frame when the target entity or its UI presence changes, or
    // when the read-only grant flips (e.g. permissions resolve after first
    // render) so the broker grant reflects the correct capability. Live prop
    // updates flow through sendPropsPatch, not a frame rebuild. A new deployment
    // generation is a new UI, so it rebuilds the frame too (F2-D2).
  }, [entityType, entityId, hasUiSource, readOnly, captureMode, generation, paused, dismissFire]);

  const sendPropsPatch = useCallback((patch: Partial<PropsPayload>) => {
    const frameId = frameIdRef.current;
    if (!frameId) return;
    sandboxBroker.emitProps(frameId, patch as Record<string, unknown>);
    sandboxPool.touch(frameId);
  }, []);

  return { status, error, resume, containerRef, sendPropsPatch, fireNotices, dismissFire };
}
