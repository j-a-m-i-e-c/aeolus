// src/project-deployments/activation-service.ts — the one place that decides what source
// an automation runs (F2-D2, ADR-0028).
//
// Every path that changes what runs goes through here: create, install, source,
// trigger and metadata saves, enable, disable, delete and startup.
//
//   commit()     inside the save's own transaction, after the save has written the
//                projection (compiled columns and file tree): record the deployment
//                (D1 capture, quota and all) and point `active_deployment_id` at it.
//                Pointer and projection therefore commit together or not at all.
//   reconcile()  after commit, synchronously: unregister (stopping the timer and
//                dropping queued requests for the old source), verify that what is
//                stored matches the active deployment, and register it. Idempotent.
//                A failure leaves the automation unregistered with a visible
//                "active source not running" status: no fallback to an older source,
//                no retry loop. The status is runtime only; deployment rows never change.
//   startup()    the same for every automation, with no fire and no replay.
//   drain()      stop new work, drop queued work, and wait for running executions to
//                finish, with an explicit timeout result.
//   beginRestore()  F2-D3: hold the automation for one restore. While the lease is held,
//                every other activation (a save, a metadata change, an enable, a second
//                restore) is refused with 409 `restore-in-progress`, and a reconcile from
//                any other path registers nothing. The lease drains, commits the restored
//                deployment inside the restore's transaction, and on release reconciles:
//                the restored source if it committed, otherwise the active one again, so
//                no paused state outlives a failed restore.
//
// Running executions are never cancelled: they finish on the source they started with
// (5 s of CPU, 30 s for async completion) and keep its generation in evidence.
import type { Database as DatabaseType } from "better-sqlite3";
import type { AutomationEngine } from "../automations/automation-engine.js";
import { ConflictError } from "../api/middleware/error-handler.js";
import { encodeDeployment, readDeploymentContent, type DeploymentContent } from "./deployment-content.js";
import { eventContractsFromFiles, type EventContracts } from "../automations/event-contracts.js";
import { AutomationProjectCompileError } from "../automations/project-compile-error.js";
import type { CaptureOptions, CaptureResult, DeploymentStore } from "./deployment-store.js";
import logger from "../logger.js";

/** Long enough for an execution's 5 s CPU and 30 s completion budgets, with margin. */
export const DEFAULT_DRAIN_TIMEOUT_MS = 40_000;
export const MAX_DRAIN_TIMEOUT_MS = 120_000;

export type NotRunningReason =
  | "no-active-deployment"
  | "active-deployment-missing"
  | "projection-mismatch"
  | "registration-failed"
  | "cron-not-started";

/** `restoring`: held by a restore (F2-D3), released when the restore ends either way. */
export type PauseReason = "draining" | "drained" | "drain-timeout" | "restoring";

/** Another activation path met a restore in progress: `409`, `details.reason: "restore-in-progress"`. */
export class RestoreInProgressError extends ConflictError {
  readonly reason = "restore-in-progress" as const;
  constructor() {
    super("This automation is being restored to an earlier version. Try again when the restore has finished.");
    this.name = "RestoreInProgressError";
    this.details = { reason: this.reason };
  }
}

/** One restore's hold on an automation (F2-D3). Always `end()` it, in a `finally`. */
export interface RestoreLease {
  readonly automationId: string;
  /**
   * For an enabled automation: stop intake, drop queued requests and wait for running
   * executions, up to `timeoutMs` (default 40 s, at most 120 s). A disabled one has
   * nothing to drain. Intake stays stopped until `end()`.
   */
  drain(timeoutMs?: number): Promise<{ idle: true } | { idle: false; running: number; timeoutMs: number }>;
  /** Inside the restore's transaction, after it wrote the projection: record and activate. */
  commit(capture: CaptureOptions): CaptureResult | null;
  /**
   * Release the automation. When the restore drained it or committed, reconcile: the
   * restored deployment if it committed, else the active one again. Idempotent.
   */
  end(): RuntimeStatus | null;
}

export type RuntimeStatus =
  | { state: "running"; generation: number | null; since: number }
  | { state: "stopped"; generation: number | null; since: number }
  /** Enabled, but its active source is not running. Fails closed until fixed. */
  | { state: "not-running"; generation: number | null; reason: NotRunningReason; message: string; since: number }
  /** Intake stopped by a drain until the next activation, enable, resume or restart. */
  | { state: "paused"; generation: number | null; reason: PauseReason; running: number; since: number };

/** Whether an execution may emit a declared event now (F3-E1), or why not. */
export type EmissionEligibility =
  | { ok: true }
  | { ok: false; reason: "superseded" | "disabled" | "paused" | "not-running" };

/** What a registration carries besides the row and its generation (F3-E1). */
export interface RegistrationExtras {
  /** The event contracts of exactly the content that was verified. */
  eventContracts: EventContracts | null;
  /**
   * A new identity for this registration, different from every earlier one even of the
   * same generation. Stamped on the rule, so each execution carries the one it started under.
   */
  activationId: number;
}

/** The run asking to emit: what its execution context captured when it started. */
export interface EmittingRun {
  generation?: number;
  activationId?: number;
}

export type DrainResult =
  | { ok: true; running: 0 }
  | { ok: false; reason: "not-found"; running: 0 }
  | { ok: false; reason: "drain-timeout"; running: number; timeoutMs: number };

/** The stored row the registrar builds a rule from. */
export interface ActivationRow {
  id: string;
  rule_type: string | null;
  enabled: number;
  active_deployment_id?: string | null;
  trigger_type?: string | null;
  cron_expression?: string | null;
}

export interface ActivationServiceDeps<Row extends ActivationRow> {
  db: DatabaseType;
  engine: Pick<AutomationEngine, "unregister" | "getRule" | "hasCronTimer" | "waitForIdle" | "runningCount">;
  /** Absent: no history (a test composition); runs as before D2, without verification. */
  deployments?: Pick<DeploymentStore, "capture">;
  /**
   * Build and register the engine rule for a stored row and its active generation, with
   * the event contracts of exactly the content that was verified (F3-E1).
   */
  register: (row: Row, generation: number | undefined, extras: RegistrationExtras) => void;
  now?: () => number;
}

const MESSAGES: Record<NotRunningReason, string> = {
  "no-active-deployment": "Active source not running: this automation has no active deployment.",
  "active-deployment-missing": "Active source not running: its active deployment record is missing.",
  "projection-mismatch": "Active source not running: the stored source does not match its active deployment, so it was not started.",
  "registration-failed": "Active source not running: it could not be registered.",
  "cron-not-started": "Active source not running: its schedule could not be started.",
};

export function createActivationService<Row extends ActivationRow>(deps: ActivationServiceDeps<Row>) {
  const { db, engine } = deps;
  const now = deps.now ?? Date.now;
  const statuses = new Map<string, RuntimeStatus>();
  /** Automations held by a restore (F2-D3), each by its one lease. In memory: a restart releases them. */
  const restores = new Map<string, RestoreLease>();
  /**
   * The activation instance of each automation's latest successful registration (F3-E1).
   * In memory and ephemeral: it identifies one registration, so an execution that outlived
   * it (across a disable and enable, a drain and resume, or a failed restore) cannot pass
   * as current. It is consulted only while the status is `running`, and that status is set
   * only together with a new instance, so an entry left from before a stop or pause is
   * never used.
   */
  const instances = new Map<string, number>();
  let lastActivationId = 0;

  let pointer: boolean | undefined;
  const hasPointer = () => (pointer ??= (db.prepare("PRAGMA table_info(automation_rules)").all() as Array<{ name: string }>).some((c) => c.name === "active_deployment_id"));
  /** Deployment tracking is on: history wired and migration 027 applied. */
  const tracking = () => deps.deployments !== undefined && hasPointer();

  const rowOf = (id: string) => db.prepare("SELECT * FROM automation_rules WHERE id = ?").get(id) as Row | undefined;

  function set(id: string, status: RuntimeStatus): RuntimeStatus {
    statuses.set(id, status);
    return status;
  }

  function fail(id: string, reason: NotRunningReason, generation: number | null, detail?: string): RuntimeStatus {
    engine.unregister(id);
    const message = detail ? `${MESSAGES[reason]} ${detail}` : MESSAGES[reason];
    logger.error({ automationId: id, reason, generation, detail }, "Active source not running");
    return set(id, { state: "not-running", generation, reason, message, since: now() });
  }

  type Verified = { ok: true; generation: number; content: DeploymentContent } | { ok: false; reason: NotRunningReason; generation: number | null };

  /** The stored projection must be exactly the active deployment's content. */
  function verify(row: Row): Verified {
    if (!row.active_deployment_id) return { ok: false, reason: "no-active-deployment", generation: null };
    const active = db.prepare("SELECT generation, fingerprint FROM project_deployments WHERE id = ? AND automation_id = ?")
      .get(row.active_deployment_id, row.id) as { generation: number; fingerprint: string } | undefined;
    if (!active) return { ok: false, reason: "active-deployment-missing", generation: null };
    const content = readDeploymentContent(db, row.id);
    if (!content || encodeDeployment(content).fingerprint !== active.fingerprint) {
      return { ok: false, reason: "projection-mismatch", generation: active.generation };
    }
    return { ok: true, generation: active.generation, content };
  }

  /** The event contracts of `content`, or the reason they cannot be used. */
  function contractsOf(content: DeploymentContent | null): { ok: true; contracts: EventContracts | null } | { ok: false; detail: string } {
    if (!content) return { ok: true, contracts: null };
    try {
      return { ok: true, contracts: eventContractsFromFiles(content.project.files) };
    } catch (error) {
      const message = error instanceof AutomationProjectCompileError ? error.details.map((d) => `${d.path} ${d.message}`).join("; ") : (error as Error).message;
      return { ok: false, detail: `Its event contracts are invalid: ${message}` };
    }
  }

  function generationOf(row: Row): number | null {
    if (!hasPointer() || !row.active_deployment_id) return null;
    return (db.prepare("SELECT generation FROM project_deployments WHERE id = ?").get(row.active_deployment_id) as { generation: number } | undefined)?.generation ?? null;
  }

  function reconcile(id: string): RuntimeStatus | null {
    const row = rowOf(id);
    if (!row) {
      engine.unregister(id);
      statuses.delete(id);
      instances.delete(id);
      return null;
    }
    // A restore holds it: nothing registers until the restore ends and reconciles itself.
    if (restores.has(id)) return statuses.get(id) ?? null;
    engine.unregister(id);
    if (row.enabled !== 1) return set(id, { state: "stopped", generation: generationOf(row), since: now() });

    let generation: number | undefined;
    let content: DeploymentContent | null = null;
    if (row.rule_type === "script" && tracking()) {
      const verified = verify(row);
      if (!verified.ok) return fail(id, verified.reason, verified.generation);
      generation = verified.generation;
      content = verified.content;
    } else if (row.rule_type === "script") {
      content = readDeploymentContent(db, id);
    }
    // Contracts come from the content just verified, so a rule and its contracts always
    // belong to one generation. Unreadable contracts fail closed, like any registration.
    const contracts = contractsOf(content);
    if (!contracts.ok) return fail(id, "registration-failed", generation ?? null, contracts.detail);
    const activationId = ++lastActivationId;
    try {
      deps.register(row, generation, { eventContracts: contracts.contracts, activationId });
    } catch (error) {
      return fail(id, "registration-failed", generation ?? null, error instanceof Error ? error.message : String(error));
    }
    const rule = engine.getRule(id);
    if (!rule) return fail(id, "registration-failed", generation ?? null, "The engine did not register it.");
    if (rule.triggerType === "cron" && rule.cronExpression && !engine.hasCronTimer(id)) {
      return fail(id, "cron-not-started", generation ?? null);
    }
    instances.set(id, activationId);
    return set(id, { state: "running", generation: generation ?? null, since: now() });
  }

  /** At startup, give a script automation without a pointer one, when that is unambiguous. */
  function adoptPointer(row: Row): void {
    if (row.rule_type !== "script" || row.active_deployment_id) return;
    const newest = db.prepare("SELECT id, fingerprint FROM project_deployments WHERE automation_id = ? ORDER BY generation DESC LIMIT 1")
      .get(row.id) as { id: string; fingerprint: string } | undefined;
    try {
      db.transaction(() => {
        if (!newest) {
          // Created by a path that recorded no history (an older binary, a direct write):
          // its baseline is what it stores now, as migration 026 would have recorded.
          commit(row.id, { origin: "baseline", actor: "startup" });
          return;
        }
        const content = readDeploymentContent(db, row.id);
        if (content && encodeDeployment(content).fingerprint === newest.fingerprint) {
          db.prepare("UPDATE automation_rules SET active_deployment_id = ? WHERE id = ?").run(newest.id, row.id);
        }
        // Otherwise the stored source is not its newest deployment: left without a
        // pointer, so verification fails closed rather than guessing.
      })();
    } catch (error) {
      logger.error({ automationId: row.id, error: (error as Error).message }, "Could not record a baseline deployment at startup");
    }
  }

  function commitDeployment(id: string, capture: CaptureOptions): CaptureResult | null {
    if (!deps.deployments) return null;
    // The store moves the pointer before it applies retention, in the same transaction.
    return deps.deployments.capture(id, { ...capture, activate: true });
  }

  /** Every save path's commit. Thrown inside its transaction, a refusal rolls the save back. */
  function commit(id: string, capture: CaptureOptions): CaptureResult | null {
    if (restores.has(id)) throw new RestoreInProgressError();
    return commitDeployment(id, capture);
  }

  async function drainFor(id: string, row: Row, timeoutMs: number, reason: "draining" | "restoring"): Promise<{ idle: true } | { idle: false; running: number; timeoutMs: number }> {
    const limit = Math.min(Math.max(0, Math.floor(timeoutMs)), MAX_DRAIN_TIMEOUT_MS);
    const generation = generationOf(row);
    engine.unregister(id);
    set(id, { state: "paused", generation, reason, running: engine.runningCount(id), since: now() });
    const idle = await engine.waitForIdle(id, limit);
    if (idle.idle) {
      set(id, { state: "paused", generation, reason: reason === "restoring" ? "restoring" : "drained", running: 0, since: now() });
      return { idle: true };
    }
    logger.warn({ automationId: id, running: idle.running, timeoutMs: limit, reason }, "Drain timed out with executions still running");
    set(id, { state: "paused", generation, reason: reason === "restoring" ? "restoring" : "drain-timeout", running: idle.running, since: now() });
    return { idle: false, running: idle.running, timeoutMs: limit };
  }

  function beginRestore(id: string): RestoreLease {
    if (restores.has(id)) throw new RestoreInProgressError();
    let drained = false;
    let committed = false;
    let ended = false;
    const lease: RestoreLease = {
      automationId: id,
      async drain(timeoutMs = DEFAULT_DRAIN_TIMEOUT_MS) {
        if (ended) throw new Error("This restore has ended");
        const row = rowOf(id);
        if (!row || row.enabled !== 1) return { idle: true };
        drained = true;
        return drainFor(id, row, timeoutMs, "restoring");
      },
      commit(capture) {
        if (ended) throw new Error("This restore has ended");
        const result = commitDeployment(id, capture);
        committed = true;
        return result;
      },
      end() {
        if (ended) return statuses.get(id) ?? null;
        ended = true;
        restores.delete(id);
        // `committed` is set inside the transaction; reconcile reads what actually
        // committed, so a rolled-back restore reconciles the active deployment again.
        if (drained || committed) return reconcile(id);
        return statuses.get(id) ?? null;
      },
    };
    restores.set(id, lease);
    return lease;
  }

  return {
    /**
     * Inside the save's transaction, after the projection is written: record the
     * deployment and make it active. Null for an automation without history (a form rule).
     */
    commit,

    reconcile,

    /** Register every enabled automation from its verified active deployment. Fires nothing. */
    startup(): { running: number; notRunning: number; stopped: number } {
      const ids = (db.prepare("SELECT id FROM automation_rules ORDER BY created_at, id").all() as Array<{ id: string }>).map((r) => r.id);
      const counts = { running: 0, notRunning: 0, stopped: 0 };
      for (const id of ids) {
        const row = rowOf(id);
        if (row && tracking()) adoptPointer(row);
        const status = reconcile(id);
        if (status?.state === "running") counts.running += 1;
        else if (status?.state === "not-running") counts.notRunning += 1;
        else counts.stopped += 1;
      }
      logger.info(counts, "Automations reconciled at startup");
      return counts;
    },

    /**
     * Stop the automation taking new work, drop its queued requests, and wait for its
     * running executions to finish. Commands those executions already dispatched cannot
     * be cancelled or reversed. Intake stays stopped until the next reconcile (an
     * activation, enable, {@link resume} or restart). A timeout is reported, not hidden.
     */
    async drain(id: string, timeoutMs = DEFAULT_DRAIN_TIMEOUT_MS): Promise<DrainResult> {
      if (restores.has(id)) throw new RestoreInProgressError();
      const row = rowOf(id);
      if (!row) return { ok: false, reason: "not-found", running: 0 };
      const result = await drainFor(id, row, timeoutMs, "draining");
      return result.idle ? { ok: true, running: 0 } : { ok: false, reason: "drain-timeout", running: result.running, timeoutMs: result.timeoutMs };
    },

    /** Resume after a drain: reconcile from the active deployment. */
    resume(id: string): RuntimeStatus | null {
      if (restores.has(id)) throw new RestoreInProgressError();
      return reconcile(id);
    },

    /** Hold the automation for one restore (F2-D3). Throws RestoreInProgressError if one holds it. */
    beginRestore,

    /** Whether a restore holds the automation now. */
    restoring(id: string): boolean {
      return restores.has(id);
    },

    /**
     * Whether an execution of `id` may emit a declared event now (F3-E1). Only an execution
     * started under the activation that is running now may: same generation and same
     * activation instance. One still finishing after a newer generation was activated, or
     * after the automation was disabled, drained, held by a restore, deleted or left not
     * running, may not, and stays refused after the same generation is registered again.
     * Nothing is cancelled: the execution runs on, and only its declared emits are refused.
     */
    eventEmissionEligibility(id: string, run: EmittingRun): EmissionEligibility {
      if (restores.has(id)) return { ok: false, reason: "paused" };
      const status = statuses.get(id);
      if (!status || !rowOf(id)) return { ok: false, reason: "not-running" };
      if (status.state === "stopped") return { ok: false, reason: "disabled" };
      if (status.state === "paused") return { ok: false, reason: "paused" };
      if (status.state === "not-running") return { ok: false, reason: "not-running" };
      if ((status.generation ?? undefined) !== run.generation) return { ok: false, reason: "superseded" };
      // A later registration of the same generation supersedes this run too.
      const current = instances.get(id);
      if (current === undefined || current !== run.activationId) return { ok: false, reason: "superseded" };
      return { ok: true };
    },

    /** Executions of the automation running now. */
    runningCount(id: string): number {
      return engine.runningCount(id);
    },

    status(id: string): RuntimeStatus | null {
      return statuses.get(id) ?? null;
    },

    /** Each automation's active deployment generation. Empty without migration 027. */
    activeGenerations(): Map<string, number> {
      if (!hasPointer()) return new Map();
      const rows = db.prepare(`SELECT r.id AS id, d.generation AS generation FROM automation_rules r
        JOIN project_deployments d ON d.id = r.active_deployment_id`).all() as Array<{ id: string; generation: number }>;
      return new Map(rows.map((row) => [row.id, row.generation]));
    },

    activeGeneration(id: string): number | null {
      const row = rowOf(id);
      return row ? generationOf(row) : null;
    },
  };
}

export type ActivationService = ReturnType<typeof createActivationService<ActivationRow>>;
