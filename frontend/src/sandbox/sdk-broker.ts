// frontend/src/sandbox/sdk-broker.ts — Host-side SDK broker for sandboxed custom UI components
//
// The broker owns one MessagePort per sandboxed frame. It validates every inbound
// message, scopes every privileged operation to the frame's immutable grant, and
// forwards state/props updates into the frame. It exposes NO token, NO authFetch,
// and NO generic-request function — the BrokerDeps functions are the entire
// privileged surface.

import {
  isRpcRequest,
  validateParams,
  RPC_CHANNEL,
  READ_ONLY_SDK_OPS,
  type EntityType,
  type SdkOp,
  type RpcRequest,
  type RpcResponse,
  type RpcEvent,
  type RpcErrorCode,
} from "./rpc-types";

// ─── Command result type ─────────────────────────────────────────────────────

// The `control` op's result is part of the RPC contract, so it lives with the
// protocol and is re-exported here for the host-side consumers that already
// import it from the broker.
export type { CommandResult } from "./rpc-types";
import type { CommandResult } from "./rpc-types";

// ─── Public interfaces ───────────────────────────────────────────────────────

/** Host-only status. No server data or frame-provided identifiers are forwarded. */
export type FireOutcome = "completed" | "failed" | "rejected" | "unknown";

/** Immutable capability grant for a single sandboxed frame. */
export interface FrameGrant {
  frameId: string;
  entityType: EntityType;
  /** The ONLY rule/panel id this frame may act on. Frame-supplied ids are ignored. */
  entityId: string;
  port: MessagePort;
  /**
   * When true, mutating ops (save/saveAndFire/fire/control/publish) are
   * neutralised — the broker returns without performing the effect. Used for
   * public-demo tabs the visitor holds only `read` on: the backend already
   * rejects these writes (they require `interact`), so this simply avoids firing
   * doomed requests from a shared public box. Reads/subscriptions are unaffected.
   */
  readOnly?: boolean;
  beginFire?: () => (outcome: FireOutcome) => void;
}

/**
 * Dependencies injected into the broker — each pre-bound on the host side.
 * These functions perform the actual privileged effects (authFetch calls,
 * store mutations, MQTT publish). The broker never holds a token or fetch ref.
 */
export interface BrokerDeps {
  /** Execute a device action — resolves with the structured Command_Result (including failures). */
  control: (entityId: string, deviceId: string, actionType: string, params?: Record<string, unknown>) => Promise<CommandResult>;
  /** Persist a state key-value pair for the entity. */
  save: (entityType: EntityType, entityId: string, key: string, value: unknown) => void;
  /** Persist state AND fire the logic tab. */
  saveAndFire: (entityType: EntityType, entityId: string, key: string, value: unknown) => void;
  /** Fire a named UI event with optional payload. */
  fire: (entityType: EntityType, entityId: string, eventName: string, payload?: Record<string, unknown>,
    report?: (outcome: FireOutcome) => void) => void;
  /** Publish an MQTT message. */
  publish: (topic: string, payload: string) => void;
  /** Read the latest cached state value for a key. */
  readState: (entityType: EntityType, entityId: string, key: string) => unknown;
  /** Subscribe to state changes for an entity; returns an unsubscribe function. */
  subscribeState: (entityType: EntityType, entityId: string, callback: (key: string, value: unknown) => void) => () => void;
  /** Read this entity's live command activity, newest first. */
  readCommands: (entityType: EntityType, entityId: string) => unknown[];
  /** Subscribe to command activity for an entity; returns an unsubscribe function. */
  subscribeCommands: (entityType: EntityType, entityId: string, callback: (commands: unknown[]) => void) => () => void;
}

// ─── Internal registration record ───────────────────────────────────────────

interface FrameRegistration {
  grant: FrameGrant;
  unsubscribeState: () => void;
  unsubscribeCommands: () => void;
  /** Handler reference for port.onmessage (needed for cleanup). */
  messageHandler: (event: MessageEvent) => void;
}

// ─── SdkBroker ───────────────────────────────────────────────────────────────

export class SdkBroker {
  private readonly deps: BrokerDeps;
  private readonly registrations = new Map<string, FrameRegistration>();

  constructor(deps: BrokerDeps) {
    this.deps = deps;
  }

  /** Register a frame with its immutable grant; wires the port's onmessage. */
  register(grant: FrameGrant): void {
    // If already registered (shouldn't happen), clean up first
    if (this.registrations.has(grant.frameId)) {
      this.unregister(grant.frameId);
    }

    const messageHandler = (event: MessageEvent) => {
      void this.handleMessage(grant, event.data);
    };

    grant.port.onmessage = messageHandler;

    // Subscribe to state changes for the granted entity and forward them
    const unsubscribeState = this.deps.subscribeState(
      grant.entityType,
      grant.entityId,
      (key: string, value: unknown) => {
        this.emitState(grant.frameId, key, value);
      },
    );

    // Subscribe to this entity's command activity and forward it. Wired here rather
    // than on request so a pane sees stages reached while it was mounted but before
    // it first asked — the live feed exists precisely for transitions the frame
    // would otherwise miss.
    const unsubscribeCommands = this.deps.subscribeCommands(
      grant.entityType,
      grant.entityId,
      (commands: unknown[]) => {
        this.emitCommands(grant.frameId, commands);
      },
    );

    this.registrations.set(grant.frameId, {
      grant,
      unsubscribeState,
      unsubscribeCommands,
      messageHandler,
    });
  }

  /** Tear down a frame: unsubscribe, reject pending, close port. */
  unregister(frameId: string): void {
    const registration = this.registrations.get(frameId);
    if (!registration) return;

    // Unsubscribe both store listeners before the port goes away, or a late store
    // update would postMessage into a closed port.
    registration.unsubscribeState();
    registration.unsubscribeCommands();

    // Close the port (detaches onmessage and releases resources)
    registration.grant.port.onmessage = null;
    registration.grant.port.close();

    // Remove from registry
    this.registrations.delete(frameId);
  }

  /** Push a state change into a frame (called by the store subscription). */
  private emitState(frameId: string, key: string, value: unknown): void {
    const registration = this.registrations.get(frameId);
    if (!registration) return;

    const event: RpcEvent = {
      channel: RPC_CHANNEL,
      kind: "event",
      event: "state",
      data: { key, value },
    };

    registration.grant.port.postMessage(event);
  }

  /**
   * Push this entity's command activity into a frame (called by the store
   * subscription). Sent whole rather than as a delta: the array is small and bounded,
   * and a frame that reconnected mid-command would otherwise hold a partial ladder it
   * has no way to repair.
   */
  private emitCommands(frameId: string, commands: unknown[]): void {
    const registration = this.registrations.get(frameId);
    if (!registration) return;

    const event: RpcEvent = {
      channel: RPC_CHANNEL,
      kind: "event",
      event: "commands",
      data: { commands },
    };

    registration.grant.port.postMessage(event);
  }

  /** Push a props patch into a frame (called when devices/history/enabled change). */
  emitProps(frameId: string, patch: Record<string, unknown>): void {
    const registration = this.registrations.get(frameId);
    if (!registration) return;

    const event: RpcEvent = {
      channel: RPC_CHANNEL,
      kind: "event",
      event: "props",
      data: patch,
    };

    registration.grant.port.postMessage(event);
  }

  /** Get the count of currently registered frames. */
  get size(): number {
    return this.registrations.size;
  }

  /** Check if a frame is registered. */
  has(frameId: string): boolean {
    return this.registrations.has(frameId);
  }

  // ─── Message handling ────────────────────────────────────────────────────

  /**
   * Validate and dispatch a single inbound message.
   * Pure enough to unit/property test with a fake port + spy deps.
   *
   * Algorithm:
   * 1. Structural validate (discard if invalid — no response sent).
   * 2. Validate params per-op schema → BAD_SCHEMA error if invalid.
   * 3. Execute the op via deps, ALWAYS using grant.entityId (never frame-supplied).
   * 4. Post exactly one RpcResponse echoing the request id.
   */
  async handleMessage(grant: FrameGrant, raw: unknown): Promise<void> {
    // Step 1: Structural validation — discard if not a valid request envelope
    if (!isRpcRequest(raw)) {
      return; // Silently discard (Req 4.4)
    }

    const request = raw as RpcRequest;

    // Step 2: Validate params against per-op schema
    const validation = validateParams(request.op, request.params);
    if (!validation.valid) {
      this.respond(grant.port, request.id, false, undefined, {
        code: "BAD_SCHEMA",
        message: validation.message || "Invalid params",
      });
      return;
    }

    // Step 3: Execute the op — ALWAYS scoped to grant.entityId
    try {
      const result = await this.executeOp(grant, request.op, request.params);
      // Step 4: Success response
      this.respond(grant.port, request.id, true, result);
    } catch (error) {
      // Step 4: Failure response
      const message = error instanceof Error ? error.message : "Operation failed";
      this.respond(grant.port, request.id, false, undefined, {
        code: "OP_FAILED",
        message,
      });
    }
  }

  /** Execute a validated op using deps, always scoped to the grant. */
  private async executeOp(
    grant: FrameGrant,
    op: SdkOp,
    params: Record<string, unknown>,
  ): Promise<unknown> {
    const { entityType, entityId } = grant;

    // Read-only grant: neutralise everything that is not a read. Reads and
    // subscriptions still work so the UI renders and updates from seeded/live state.
    //
    // Gated on the READ_ONLY_SDK_OPS allowlist rather than a denylist of mutating
    // ops: with a denylist, a new op added later is permitted by omission, and the
    // failure is silent. Here omission denies.
    if (grant.readOnly && !READ_ONLY_SDK_OPS.has(op)) {
      if (op === "control") {
        return { success: false, error: "Read-only in the public demo" } satisfies CommandResult;
      }
      return undefined;
    }

    switch (op) {
      case "read":
        return this.deps.readState(entityType, entityId, params.key as string);

      case "commands":
        // Scoped to the grant's entity, like every other op. A frame cannot ask for
        // another automation's activity because there is nowhere to put the request.
        return this.deps.readCommands(entityType, entityId);

      case "save":
        this.deps.save(entityType, entityId, params.key as string, params.value);
        return undefined;

      case "saveAndFire":
        this.deps.saveAndFire(entityType, entityId, params.key as string, params.value);
        return undefined;

      case "fire": {
        // Bind display feedback to this exact grant, even if a frame ID is reused.
        const active = () => this.registrations.get(grant.frameId)?.grant === grant;
        const report = entityType === "automation" && active() ? grant.beginFire?.() : undefined;
        this.deps.fire(
          entityType,
          entityId,
          params.eventName as string,
          params.payload as Record<string, unknown> | undefined,
          report && (outcome => { if (active()) report(outcome); }),
        );
        return undefined;
      }

      case "control":
        return await this.deps.control(
          entityId,
          params.deviceId as string,
          params.actionType as string,
          params.params as Record<string, unknown> | undefined,
        );

      case "publish":
        this.deps.publish(params.topic as string, params.payload as string);
        return undefined;

      case "subscribe":
        // Idempotent — subscription is already active from register()
        return undefined;

      default:
        // Should never reach here due to isRpcRequest validation, but defend
        throw new Error(`Unhandled op: ${op as string}`);
    }
  }

  /** Post a response to a frame's port. */
  private respond(
    port: MessagePort,
    id: string,
    ok: boolean,
    result?: unknown,
    error?: { code: RpcErrorCode; message: string },
  ): void {
    const response: RpcResponse = {
      channel: RPC_CHANNEL,
      kind: "response",
      id,
      ok,
      ...(ok ? { result } : { error }),
    };
    port.postMessage(response);
  }
}
