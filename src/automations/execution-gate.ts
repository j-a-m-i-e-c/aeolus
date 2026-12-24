// src/automations/execution-gate.ts — Concurrency gate for automation rule executions

import { randomUUID } from "node:crypto";

/**
 * Configuration for the execution gate's capacity limits.
 */
export interface GateConfig {
  /** Maximum number of concurrently active executions (default: 10). */
  maxActive: number;
  /** Maximum queue depth per rule before excess triggers are dropped (default: 3). */
  maxQueuePerRule: number;
}

/**
 * A request to execute an automation rule's action.
 *
 * The `execute` thunk is called when the gate admits the request. The gate does
 * not inspect successful results. Escaped failures are reported without retry.
 */
export interface ExecutionRequest {
  ruleId: string;
  deviceId: string;
  topic: string;
  /**
   * Optional key for keep-latest coalescing. When an execution with the same
   * key is active, the gate retains at most one pending request and replaces
   * that pending request with the newest state. Discrete events omit this key.
   */
  coalesceKey?: string;
  /** Thunk called when the request is admitted. */
  execute: () => Promise<unknown>;
  /** Settle a waiting caller if the admitted thunk throws or rejects. */
  onError?: (error: unknown) => void;
  /**
   * Checked when a queued request is about to start: false means the source it was
   * submitted for has been replaced, disabled or deleted (F2-D2), and it is dropped
   * instead of running superseded code. Absent means always current.
   */
  isCurrent?: () => boolean;
  /** Called once if the request is dropped as superseded, so a waiting caller settles. */
  onSuperseded?: () => void;
  /**
   * The caller counts and reports a queue-full drop itself (the trusted event dispatcher,
   * whose warnings are limited to one a minute), so `onDrop` is not called for it.
   */
  reportsOwnDrops?: boolean;
}

/** Whether a rule's running executions finished within a drain's time limit. */
export interface IdleResult {
  idle: boolean;
  /** Executions of the rule still running when the wait ended (0 when idle). */
  running: number;
}

/**
 * The synchronous decision returned by `submit()`.
 */
export type AdmitResult =
  | { status: "admitted"; handle: string }
  | { status: "queued" }
  | { status: "coalesced" }
  | { status: "dropped"; reason: "queue_full" | "stopped" }
  | { status: "suppressed"; reason: "duplicate" };

/**
 * Snapshot of the gate's current utilization for observability.
 */
export interface GateStats {
  activeCount: number;
  /** Rule ID → current queue length. */
  queueDepths: Record<string, number>;
}

/**
 * Optional dependency hooks (logging / metrics). Following the same pattern as
 * `PendingCommandTrackerDeps` — no direct logger import.
 */
export interface ExecutionGateDeps {
  /** Observe failed queue eligibility checks and failures that escape execution. */
  onError?: (ruleId: string, error: unknown) => void;
  onDrop?: (ruleId: string, deviceId: string, topic: string) => void;
  onSuppress?: (ruleId: string, deviceId: string, topic: string) => void;
  /** A queued request was dropped because its source is no longer current. */
  onSupersede?: (ruleId: string, deviceId: string, topic: string) => void;
}

/** Internal bookkeeping for a queued execution. */
interface QueuedEntry {
  request: ExecutionRequest;
  dedupKey: string;
  enqueuedAt: number;
}

/**
 * Pure concurrency-control gate that sits between rule-match evaluation and
 * execution dispatch. Enforces a global active-execution cap, per-rule bounded
 * FIFO queues among runnable requests, drop-on-overflow, and duplicate suppression.
 *
 * The gate is in-memory only — queued/active state is lost on process restart.
 */
export class ExecutionGate {
  private closed = false;
  private readonly config: GateConfig;
  private readonly deps: ExecutionGateDeps;

  /** handle → metadata for currently active executions. */
  private readonly activeSet = new Map<string, { ruleId: string; dedupKey: string; coalesceKey?: string }>();
  /** ruleId → FIFO queue of pending executions. */
  private readonly queues = new Map<string, QueuedEntry[]>();
  /** Set of dedup keys currently active or queued. */
  private readonly dedupKeys = new Set<string>();
  /** ruleId → callers waiting for the rule to have no running execution. */
  private readonly idleWaiters = new Map<string, Array<() => void>>();

  constructor(config?: Partial<GateConfig>, deps: ExecutionGateDeps = {}) {
    this.config = {
      maxActive: config?.maxActive ?? 10,
      maxQueuePerRule: config?.maxQueuePerRule ?? 3,
    };
    this.deps = deps;
  }

  /**
   * Synchronous decision: admit, queue, drop, or suppress an execution request.
   *
   * Admitted thunks start immediately. The gate releases their slot on
   * success, synchronous throw or rejection.
   */
  submit(request: ExecutionRequest): AdmitResult {
    if (this.closed) return { status: "dropped", reason: "stopped" };
    const dedupKey = `${request.ruleId}:${request.deviceId}:${request.topic}`;
    const queue = this.queues.get(request.ruleId) ?? [];

    if (request.coalesceKey) {
      // If a matching state-driven execution is already pending, replace its
      // thunk with the newest state while keeping its original queue position.
      const pending = queue.find((entry) => entry.request.coalesceKey === request.coalesceKey);
      if (pending) {
        pending.request = request;
        return { status: "coalesced" };
      }

      // Preserve per-source serialization. If A is active and B/C/D arrive,
      // only the newest pending request survives, so execution becomes A -> D.
      const sameKeyActive = Array.from(this.activeSet.values()).some(
        (entry) => entry.coalesceKey === request.coalesceKey,
      );
      if (sameKeyActive) {
        if (queue.length >= this.config.maxQueuePerRule) {
          return this.dropFullQueue(request);
        }
        this.dedupKeys.add(dedupKey);
        queue.push({ request, dedupKey, enqueuedAt: Date.now() });
        this.queues.set(request.ruleId, queue);
        return { status: "queued" };
      }
    } else if (this.dedupKeys.has(dedupKey)) {
      // Discrete/manual requests retain the existing duplicate suppression.
      void this.notifySafely(() => this.deps.onSuppress?.(request.ruleId, request.deviceId, request.topic));
      return { status: "suppressed", reason: "duplicate" };
    }

    // Active capacity available — admit immediately.
    if (this.activeSet.size < this.config.maxActive) {
      return this.admit(request, dedupKey);
    }

    // At capacity — attempt to queue under the rule's limit.
    if (queue.length >= this.config.maxQueuePerRule) {
      return this.dropFullQueue(request);
    }

    this.dedupKeys.add(dedupKey);
    queue.push({ request, dedupKey, enqueuedAt: Date.now() });
    this.queues.set(request.ruleId, queue);
    return { status: "queued" };
  }

  /**
   * Signal that an active execution has completed. Idempotent — a second call
   * with the same handle is a no-op.
   *
   * After freeing the slot, drains the oldest runnable entry until the active
   * cap is reached or every remaining key is already active.
   */
  complete(handle: string): void {
    const entry = this.activeSet.get(handle);
    if (!entry) return; // idempotent / stale handle

    this.activeSet.delete(handle);
    this.dedupKeys.delete(entry.dedupKey);

    // Drain queued executions whose keys are free.
    this.drain();

    if (this.activeCount(entry.ruleId) === 0) {
      const waiters = this.idleWaiters.get(entry.ruleId);
      this.idleWaiters.delete(entry.ruleId);
      for (const wake of waiters ?? []) wake();
    }
  }

  /** Executions of `ruleId` running now. */
  activeCount(ruleId: string): number {
    let count = 0;
    for (const entry of this.activeSet.values()) if (entry.ruleId === ruleId) count += 1;
    return count;
  }

  get stopped(): boolean {
    return this.closed;
  }

  /** Close admission before any cancellation hook runs. Already active actions finish normally. */
  stop(): void {
    if (this.closed) return;
    this.closed = true;
    for (const ruleId of this.queues.keys()) this.purge(ruleId);
  }

  /**
   * Drop every queued request for `ruleId` (F2-D2: its source was replaced, disabled or
   * deleted). Running executions are not touched. Returns how many were dropped.
   */
  purge(ruleId: string): number {
    const queue = this.queues.get(ruleId);
    if (!queue) return 0;
    this.queues.delete(ruleId);
    for (const entry of queue) this.supersede(entry);
    return queue.length;
  }

  /**
   * Resolve once `ruleId` has no running execution, or after `timeoutMs` with how many
   * are still running. Never rejects. Queued requests are not counted; purge them first.
   */
  waitForIdle(ruleId: string, timeoutMs: number): Promise<IdleResult> {
    if (this.activeCount(ruleId) === 0) return Promise.resolve({ idle: true, running: 0 });
    return new Promise((resolve) => {
      let settled = false;
      const wake = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ idle: true, running: 0 });
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        const waiters = this.idleWaiters.get(ruleId)?.filter((w) => w !== wake);
        if (waiters?.length) this.idleWaiters.set(ruleId, waiters);
        else this.idleWaiters.delete(ruleId);
        resolve({ idle: false, running: this.activeCount(ruleId) });
      }, Math.max(0, timeoutMs));
      const list = this.idleWaiters.get(ruleId) ?? [];
      list.push(wake);
      this.idleWaiters.set(ruleId, list);
    });
  }

  /**
   * Return current utilization snapshot for health/metrics.
   */
  stats(): GateStats {
    const queueDepths: Record<string, number> = {};
    for (const [ruleId, queue] of this.queues) {
      if (queue.length > 0) {
        queueDepths[ruleId] = queue.length;
      }
    }
    return {
      activeCount: this.activeSet.size,
      queueDepths,
    };
  }

  // ─── Private Helpers ───────────────────────────────────────────────────────

  /**
   * Admit a request: generate a handle, register in the active set and dedup
   * registry, fire the thunk (wrapped to guarantee slot release).
   */
  private admit(request: ExecutionRequest, dedupKey: string): { status: "admitted"; handle: string } {
    const handle = randomUUID();
    this.activeSet.set(handle, { ruleId: request.ruleId, dedupKey, coalesceKey: request.coalesceKey });
    this.dedupKeys.add(dedupKey);

    void this.run(handle, request);

    return { status: "admitted", handle };
  }

  private async run(handle: string, request: ExecutionRequest): Promise<void> {
    try {
      await request.execute();
    } catch (error) {
      // A synchronous throw during promotion must unwind before we drain again.
      await Promise.resolve();
      void this.notifySafely(() => request.onError?.(error));
      void this.notifySafely(() => this.deps.onError?.(request.ruleId, error));
    } finally {
      this.complete(handle);
    }
  }

  private dropFullQueue(request: ExecutionRequest): AdmitResult {
    if (!request.reportsOwnDrops) {
      void this.notifySafely(() => this.deps.onDrop?.(request.ruleId, request.deviceId, request.topic));
    }
    return { status: "dropped", reason: "queue_full" };
  }

  // Hooks may return any value, including a promise whose rejection we own.
  private async notifySafely(notify: () => unknown): Promise<void> {
    try {
      await notify();
    } catch {
      // A failing hook must not block the other hook or the next execution.
    }
  }

  /**
   * Promote the oldest runnable entry across all rules. Recheck the active
   * keys after each promotion, including when the thunk submits more work.
   */
  private drain(): void {
    while (!this.closed && this.activeSet.size < this.config.maxActive) {
      const oldest = this.findOldestRunnable();
      if (!oldest) break;

      const { entry, ruleId, index } = oldest;
      const queue = this.queues.get(ruleId)!;
      queue.splice(index, 1);

      // Clean up empty queues from the map.
      if (queue.length === 0) {
        this.queues.delete(ruleId);
      }

      // Never start a queued action without a successful recheck. A recheck
      // can itself initiate shutdown after we removed this entry from the queue.
      let current = true;
      try {
        if (entry.request.isCurrent) current = entry.request.isCurrent() === true;
      } catch (error) {
        current = false;
        void this.notifySafely(() => this.deps.onError?.(ruleId, error));
      }
      if (!current || this.closed) {
        this.supersede(entry);
        continue;
      }

      // The dedup key is already in the set from when it was enqueued.
      // Admit it as active now.
      const handle = randomUUID();
      this.activeSet.set(handle, {
        ruleId: entry.request.ruleId,
        dedupKey: entry.dedupKey,
        coalesceKey: entry.request.coalesceKey,
      });

      void this.run(handle, entry.request);
    }
  }

  /** Drop a queued entry as superseded: free its dedup key and settle its caller. */
  private supersede(entry: QueuedEntry): void {
    this.dedupKeys.delete(entry.dedupKey);
    const { ruleId, deviceId, topic } = entry.request;
    // A failing observer must not strand a waiting caller or interrupt a purge.
    void this.notifySafely(() => this.deps.onSupersede?.(ruleId, deviceId, topic));
    void this.notifySafely(() => entry.request.onSuperseded?.());
  }

  /**
   * A slot freed by B does not make another A runnable while A is active.
   * Skip blocked entries in place so they retain their age and can coalesce.
   */
  private findOldestRunnable(): { entry: QueuedEntry; ruleId: string; index: number } | undefined {
    if (!this.queues.size) return undefined;
    const activeKeys = new Set(Array.from(this.activeSet.values(), (entry) => entry.coalesceKey));
    let oldest: { entry: QueuedEntry; ruleId: string; index: number } | undefined;

    for (const [ruleId, queue] of this.queues) {
      for (let i = 0; i < queue.length; i++) {
        const key = queue[i].request.coalesceKey;
        if (key && activeKeys.has(key)) continue;
        if (!oldest || queue[i].enqueuedAt < oldest.entry.enqueuedAt) {
          oldest = { entry: queue[i], ruleId, index: i };
        }
      }
    }

    return oldest;
  }
}
