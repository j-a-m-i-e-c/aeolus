// src/automations/sandbox.ts — Secure isolated-vm sandbox for user-authored automation scripts

import type { CommandService } from "./command-service.js";
import type { AutomationScopeResolver, AuthorizationScope } from "./automation-scope-resolver.js";
import { scriptConfirmation } from "./condition-spec.js";
import { BOOTSTRAP_SCRIPT } from "./sandbox-bootstrap.js";
import {
  dispatchScriptAction, rejectedDispatch, resolveScriptTier, toPlainJson, transferableReceipt,
} from "./sandbox-commands.js";
import { completedBeforeDeadline } from "./completion-deadline.js";
import type { CommandResultCollector } from "./command-result-collector.js";
import type { AutomationEventService } from "./automation-event-service.js";
import type { CommandHistoryStore } from "./command-history-store.js";
import {
  currentExecutionContext,
  runInExecutionContext,
  type ActiveExecutionContext,
} from "./execution-context.js";
import type { AutomationStateStore } from "./automation-state-store.js";
import { reportingSnapshot } from "../core/device-reporting.js";
import type { DeviceRegistry } from "../core/device-registry.js";
import type { DataStore } from "../data-store/data-store.js";
import type {
  SharedStateStoreContract,
  SharedStateWriteContext,
} from "../shared-state/shared-state-types.js";
import type { Device, ActionResult, BulkActionResult, EventMetadata, TrustedEventDelivery } from "../core/types.js";
import logger from "../logger.js";
import type { AutomationNetworking } from "../security/automation-networking.js";
import { OutboundAddressError, requestPublicHttp, resolveOutboundTimeoutMs } from "../security/outbound-http.js";
import { loggableUrl } from "../log-safety.js";

// Preserve the original host API for existing callers.
export { planAutomationBody, shouldStopAfter, type AutomationBodyPlan } from "./automation-body-plan.js";
export { evaluateConditionSpec, isConditionSpec, type ConditionComparison } from "./condition-spec.js";
export {
  describeTierValue, dispatchScriptAction, resolveScriptTier, toPlainJson, type ScriptTierResolution,
} from "./sandbox-commands.js";

// isolated-vm is a native addon that requires C++ compilation.
// On Windows dev machines it may not compile — graceful fallback logs a warning.
// The actual build happens in Docker on the Raspberry Pi (ARM64).
let ivm: typeof import("isolated-vm") | null = null;
try {
  const mod = await import("isolated-vm");
  // Handle CJS/ESM interop — the module may expose Isolate on .default or directly
  ivm = (mod.default ?? mod) as typeof import("isolated-vm");
} catch {
  logger.warn("isolated-vm not available — sandbox execution disabled (expected on Windows dev)");
}

/** Categorized cause of a sandbox execution failure. */
export type SandboxFailureReason = "runtime" | "timeout" | "memory" | "unavailable";

/**
 * Discriminated result of a single sandbox execution.
 *
 * `Sandbox.execute()` resolves this for every outcome and never rejects, so the
 * AutomationEngine can act on the true outcome rather than assuming success.
 */
export type SandboxExecutionResult =
  | { success: true; dataWriteFailed?: true }
  | { success: false; error: string; reason: SandboxFailureReason; completionTimedOut?: true; dataWriteFailed?: true };

/**
 * Classify a thrown isolate error into a failure reason, honoring chronological
 * precedence (Req 1.8 — report the first-detected condition):
 *   1. timeout — the error message carries the isolated-vm timeout signature
 *   2. memory  — the isolate was torn down (wasDisposed) or the message carries
 *                a memory/allocation/disposed signature
 *   3. runtime — any other thrown error (user throw, TypeError, etc.)
 *
 * Preserve the underlying message (Req 1.5) when it is readable text.
 * Exported for property/unit testing without a live isolate.
 */
export function classifySandboxError(
  err: Error,
  isolateWasDisposed: boolean,
): { reason: Exclude<SandboxFailureReason, "unavailable">; error: string } {
  let message = "Sandbox error message unavailable";
  try {
    const diagnostic: unknown = err.message;
    if (typeof diagnostic === "string") message = diagnostic;
  } catch {
    // Failure reporting must not reject the run or expose the getter's error.
  }
  if (/timed out/i.test(message)) {
    return { reason: "timeout", error: message };
  }
  if (isolateWasDisposed || /memory limit|array buffer allocation failed|disposed/i.test(message)) {
    return { reason: "memory", error: message };
  }
  return { reason: "runtime", error: message };
}

/** Dependencies injected into the Sandbox. */
export interface SandboxDeps {
  commandService: CommandService;
  deviceRegistry: DeviceRegistry;
  stateStore?: AutomationStateStore;
  dataStore?: DataStore;
  /**
   * Durable current values shared between automations, backing the `shared.*`
   * sandbox global (ADR-0016).
   *
   * Independent of `dataStore`: Shared State is a core facility and stays
   * available when historical Collections are disabled. When absent, `shared` is
   * not exposed at all rather than exposed as a silent no-op.
   */
  sharedStateStore?: SharedStateStoreContract;
  collector?: CommandResultCollector;
  /** A persisted state change. Undefined signals deletion and null is a stored value. */
  onStateChange?: (ruleId: string, key: string, value: unknown) => void;
  /**
   * Safe automation-to-automation event emitter (phase-1 Req 6). Backs the
   * `events.emit()` sandbox global. Available to scoped automations (it never
   * grants arbitrary MQTT publish). When absent, `events.emit()` is not exposed.
   */
  automationEventService?: AutomationEventService;
  /**
   * Resolves the executing automation's authorization scope by rule id. When a
   * scoped scope is returned, the sandbox injects only the owning tab's devices
   * and confines Data Store access to that tab's collections (refusing shared
   * buckets). When absent, or when the scope is unrestricted, the full inventory
   * and Data Store surface are exposed as before.
   */
  scopeResolver?: AutomationScopeResolver;
  /** Only the host can resolve a project’s current LAN permission. */
  networking?: Pick<AutomationNetworking, "request">;
  /**
   * Durable command history, backing `devices.commandEvidence()` and
   * `devices.executionEvidence()` (ADR-0011).
   *
   * Read-only from the sandbox's point of view, and scoped by the store itself to
   * commands the executing rule issued. Narrowed to the two rule-scoped readers so
   * the unscoped `get`/`list` cannot be reached from here even by mistake. When
   * absent, neither accessor is exposed rather than silently returning nothing.
   */
  commandHistoryStore?: Pick<CommandHistoryStore, "getForRule" | "listForExecution">;
  /**
   * Package device-role bindings (F1), backing `roles.device(name)`. Resolves only for the
   * executing rule, and only while the bound device can still fill the role. A binding is
   * configuration, not authority: devices.* and the CommandService decide what may be
   * commanded. When absent, `roles` is not exposed.
   */
  roleBindings?: { resolve(ruleId: string, role: string): string | undefined };
}

/** Context describing the event that triggered the automation. */
export interface SandboxContext {
  topic: string;
  deviceId: string;
  state: Record<string, unknown>;
  timestamp: number;
  /** Optional additive provenance/causation envelope (phase-1 Req 5). */
  meta?: EventMetadata;
  /** A trusted delivery (F3-E2-C3). Set only by the engine's trusted dispatch path. */
  event?: TrustedEventDelivery;
}

/** Memory limit in MB for each V8 isolate. */
const ISOLATE_MEMORY_MB = 32;

/** Execution timeout in milliseconds — guards synchronous CPU work in the isolate. */
const EXECUTION_TIMEOUT_MS = 5000;

/**
 * Completion budget (ms) for draining in-flight device-action promises after the
 * script body returns (Req 11.7). This is deliberately SEPARATE from
 * {@link EXECUTION_TIMEOUT_MS} — that timeout bounds synchronous CPU work inside
 * the isolate, whereas this budget bounds the asynchronous settling of dispatched
 * commands (which wait on connectors/MQTT and, when confirmation is requested,
 * on device acknowledgement/observation).
 *
 * Sized at 6× the per-action confirmation default (DEFAULT_CONFIRM_TIMEOUT_MS =
 * 5000 ms) so a script that dispatches several sequentially-awaited confirmed
 * actions can complete, while still guaranteeing that an action which never
 * settles cannot make `execute()` hang indefinitely.
 */
export const ACTION_DRAIN_BUDGET_MS = 30_000;

/** A timeout ends the wait. It cannot revoke work already handed to a device. */
function completionTimeout(previousError?: string): SandboxExecutionResult {
  const message = "Automation completion timed out. A device may still act. Check device state before retrying.";
  return {
    success: false,
    reason: "timeout",
    completionTimedOut: true,
    error: previousError ? message + " " + previousError : message,
  };
}

function registerInFlight(inFlight: Set<Promise<unknown>>, promise: Promise<unknown>): void {
  inFlight.add(promise);
  const remove = () => inFlight.delete(promise);
  void promise.then(remove, remove);
}

/**
 * Executes compiled JavaScript in a secure V8 isolate via `isolated-vm`.
 *
 * Each execution creates a fresh isolate with a 32 MB memory limit and
 * 5-second timeout. The sandbox exposes `devices`, `mqtt`, `log`, and
 * `context`, bounded HTTP/state helpers and any configured optional capabilities as globals — Node.js APIs remain inaccessible.
 *
 * Errors are always caught, logged with the rule ID, and never propagated.
 */
export class Sandbox {
  private commandService: CommandService;
  private deviceRegistry: DeviceRegistry;
  private stateStore?: AutomationStateStore;
  private dataStore?: DataStore;
  private sharedStateStore?: SharedStateStoreContract;
  private collector?: CommandResultCollector;
  private onStateChange?: (ruleId: string, key: string, value: unknown) => void;
  private scopeResolver?: AutomationScopeResolver;
  private networking?: SandboxDeps["networking"];
  private automationEventService?: AutomationEventService;
  private commandHistoryStore?: Pick<CommandHistoryStore, "getForRule" | "listForExecution">;
  private roleBindings?: SandboxDeps["roleBindings"];

  constructor(deps: SandboxDeps) {
    this.roleBindings = deps.roleBindings;
    this.commandService = deps.commandService;
    this.deviceRegistry = deps.deviceRegistry;
    this.stateStore = deps.stateStore;
    this.dataStore = deps.dataStore;
    this.sharedStateStore = deps.sharedStateStore;
    this.collector = deps.collector;
    this.onStateChange = deps.onStateChange;
    this.scopeResolver = deps.scopeResolver;
    this.networking = deps.networking;
    this.automationEventService = deps.automationEventService;
    this.commandHistoryStore = deps.commandHistoryStore;
  }

  /**
   * Execute compiled JS in an isolated V8 context.
   *
   * Resolves a {@link SandboxExecutionResult} for every outcome and never
   * rejects (Req 1.7). Runtime errors, the 5 s CPU limit, the 30 s completion
   * deadline and the 32 MB memory limit each produce a classified failure.
   * An unavailable isolated-vm runtime maps to `reason: "unavailable"`.
   *
   * After the synchronous script body returns, a TWO-STAGE, budget-bounded
   * completion wait closes the await gap (Req 11.1, 11.2, 11.7): stage 1 awaits
   * the `automation()` body promise deterministically (bridged via
   * `__awaitAutomations`), then stage 2 drains any imperative device-action
   * stragglers. A single shared deadline bounds the total async wait to
   * {@link ACTION_DRAIN_BUDGET_MS}. The deterministic body await is necessary
   * because the size-based in-flight drain alone can exit early: between two
   * sequential automation actions the in-flight set is momentarily empty (the
   * action-N+1 registration race).
   */
  async execute(
    compiledJs: string,
    context: SandboxContext,
    ruleId: string,
  ): Promise<SandboxExecutionResult> {
    if (!ivm) {
      logger.error({ ruleId }, "Sandbox execution skipped — isolated-vm not available");
      return {
        success: false,
        reason: "unavailable",
        error: "Sandbox execution unavailable — isolated-vm is not installed",
      };
    }

    let isolate: InstanceType<(typeof ivm)["Isolate"]> | null = null;

    // Tracks every device-action promise dispatched during this execution so the
    // await gap can be closed before resolving (Req 11.1, 11.2). Held locally so
    // it is scoped to this single execution/isolate.
    const inFlight = new Set<Promise<unknown>>();
    // Refusals belong to this execution, even if the author catches a required
    // write failure or a later write succeeds. Never log collection data.
    const warning: { dataWriteFailed?: true } = {};
    const refuseWrite = (): false => {
      if (!warning.dataWriteFailed) logger.warn({ ruleId }, "[sandbox] db.write failed");
      warning.dataWriteFailed = true;
      return false;
    };
    let completionDeadline: number | undefined;
    let outcome: SandboxExecutionResult;

    try {
      isolate = new ivm.Isolate({ memoryLimit: ISOLATE_MEMORY_MB });
      const ivmContext = await isolate.createContext();
      const jail = ivmContext.global;

      // Block forbidden globals
      await this.blockForbiddenGlobals(jail);

      // Resolve the automation's authorization scope once for this execution.
      // Unrestricted (or no resolver wired) exposes the full inventory and Data
      // Store surface; scoped confines device injection and Data Store access to
      // the owning tab. Device-action dispatch is independently re-checked in the
      // CommandService, so this injection filtering is defense in depth.
      const scope: AuthorizationScope = this.scopeResolver
        ? this.scopeResolver.resolve(ruleId)
        : { kind: "unrestricted" };

      // Capture the active execution context HERE, on the host stack, where the
      // AsyncLocalStorage set by AutomationEngine.executeScriptRule() is still
      // in scope. The context does NOT survive a host callback invoked from
      // inside the isolate (isolated-vm crosses a native boundary that
      // async_hooks does not track), so events.emit — which runs during
      // script.run() and reads the source rule id from this context — would
      // otherwise see `undefined` and refuse. We re-establish it in the emit
      // callback below.
      //
      // The device-action callbacks are invoked the same way and are NOT exempt:
      // a promise chain created inside an isolate-invoked callback inherits that
      // callback's empty context, not the engine's. Without re-establishing it,
      // CommandService stamps no executionId/causationId on commands issued by
      // authored Logic.
      const executionContext = currentExecutionContext();

      // The collector keeps its own AsyncLocalStorage, and it is lost across the
      // same boundary: pushCurrent() resolves no executionId there and is
      // documented to no-op, so every script-issued Command_Result would be
      // dropped and assembleExecutionResult() would see an empty list. Capture
      // the id on the host stack and attribute explicitly instead.
      const collectorExecutionId = this.collector?.context.getStore();

      // Set raw data and references on the global scope
      await this.setDevicesRefs(jail, ruleId, inFlight, scope, executionContext, collectorExecutionId);
      await this.setMqttRefs(jail, ruleId);
      await this.setEventsRefs(jail, executionContext);
      await this.setLogRefs(jail, ruleId);
      await this.setContextData(jail, context);
      await this.setRolesRefs(jail, ruleId, scope);
      await this.setHttpRefs(jail, ruleId, scope);
      await this.setStateRefs(jail, ruleId, executionContext);
      await this.setSharedStateRefs(jail, ruleId, scope, executionContext);
      await this.setDataStoreRefs(jail, ruleId, scope, refuseWrite);

      // Run bootstrap to wire up the clean API from the raw refs
      const bootstrap = await isolate.compileScript(BOOTSTRAP_SCRIPT);
      await bootstrap.run(ivmContext);

      // Compile and run user script with timeout
      const script = await isolate.compileScript(compiledJs);
      await script.run(ivmContext, { timeout: EXECUTION_TIMEOUT_MS });

      // An isolated classic script returns before async Logic finishes. Share
      // one monotonic deadline across the body and any unawaited commands.
      completionDeadline = performance.now() + ACTION_DRAIN_BUDGET_MS;
      const ref = await ivmContext.global.get("__awaitAutomations", { reference: true });
      try {
        let failure: ReturnType<typeof classifySandboxError> | undefined;
        const bodies = (ref.apply(undefined, [], { result: { promise: true } }) as Promise<unknown>)
          .catch((err: unknown) => {
            const cause = err instanceof Error ? err : new Error(typeof err === "string" ? err : "automation() body rejected");
            failure = classifySandboxError(cause, isolate?.isDisposed ?? false);
          });
        const completed = await completedBeforeDeadline(bodies, inFlight, completionDeadline);
        if (!completed) outcome = completionTimeout(failure?.error);
        else if (failure) outcome = { success: false, ...failure };
        else outcome = { success: true };
      } finally {
        ref.release();
      }
    } catch (err) {
      const wasDisposed = isolate?.isDisposed ?? false;
      // Logic can throw any value, including null. Don't stringify arbitrary
      // payloads into logs or history, or lose the failure during classification.
      const cause = err instanceof Error ? err : new Error("Script threw a non-Error value");
      const { reason, error } = classifySandboxError(cause, wasDisposed);
      logger.error(
        { ruleId, reason, error },
        `Sandbox execution error for rule ${ruleId}`,
      );
      outcome = { success: false, reason, error };
    } finally {
      if (isolate) {
        try {
          isolate.dispose();
        } catch {
          // Isolate may already be disposed after OOM
        }
      }
    }

    // Top-level Logic can throw before reaching the normal wait. The isolate is
    // already disposed, so only issued commands can settle. Never start a second
    // budget if the normal completion wait already started.
    if (!outcome.success && completionDeadline === undefined && inFlight.size > 0) {
      const deadline = performance.now() + ACTION_DRAIN_BUDGET_MS;
      if (!await completedBeforeDeadline(Promise.resolve(), inFlight, deadline)) {
        outcome = completionTimeout(outcome.error);
      }
    }
    return { ...outcome, ...warning };
  }

  /**
   * Block access to dangerous Node.js globals by setting them to undefined.
   * `require`, `process`, `fs`, `child_process`, `eval`, `Function`, `global`
   */
  private async blockForbiddenGlobals(jail: IvmGlobal): Promise<void> {
    const forbidden = [
      "require", "process", "fs", "child_process",
      "eval", "Function", "global",
    ];
    for (const name of forbidden) {
      await jail.set(name, undefined);
    }
  }

  /**
   * Set device data and action reference on the jail for the bootstrap script.
   */
  private async setDevicesRefs(
    jail: IvmGlobal,
    ruleId: string,
    inFlight: Set<Promise<unknown>>,
    scope: AuthorizationScope = { kind: "unrestricted" },
    executionContext?: ActiveExecutionContext,
    collectorExecutionId?: string,
  ): Promise<void> {
    if (!ivm) return;

    // A scoped automation sees only the devices its owning tab exposes; an
    // unrestricted one sees the full inventory. A scoped automation whose owning
    // tab is gone has an empty device set (fail-closed).
    const allDevices =
      scope.kind === "scoped"
        ? this.deviceRegistry.getAll().filter((d) => scope.deviceIds.has(d.id))
        : this.deviceRegistry.getAll();
    const now = Date.now();
    const serialized = JSON.parse(JSON.stringify(allDevices.map(d => reportingSnapshot(d, now)))) as Device[];

    // Copy device list into isolate
    await jail.set("__devicesData", new ivm.ExternalCopy(serialized).copyInto());

    // Copy device map for get() lookups
    const devicesMap: Record<string, Device> = {};
    for (const d of serialized) {
      devicesMap[d.id] = d;
    }
    await jail.set("__devicesMap", new ivm.ExternalCopy(devicesMap).copyInto());

    // Host-side callback for devices.action() — returns ActionResult
    // Requirements: 1.5, 1.6, 9.1
    const commandService = this.commandService;
    const collector = this.collector;

    // Reserve on the host before dispatch. The isolate boundary does not
    // preserve the collector's AsyncLocalStorage context.
    const reserve = () => collector?.reserve(collectorExecutionId);

    /** Run a dispatch inside the captured execution context so commands are stamped. */
    const inContext = <T>(fn: () => T): T =>
      executionContext !== undefined ? runInExecutionContext(executionContext, fn) : fn();

    await jail.set(
      "__actionRef",
      new ivm.Reference(function (
        deviceId: string,
        actionType: string,
        paramsJson?: string,
        conditionJson?: string,
        confirmDeviceId?: string,
        confirmTimeoutMs?: number,
        perCallTier?: unknown,
        intentLabel?: unknown,
        observedLabel?: unknown,
      ) {
        // Resolve with a TRANSFERABLE copy, exactly as http.get/state.get do.
        // Returning the bare ActionResult made the isolate receive a Reference to
        // it (Reference.apply falls back to reference semantics), so the script
        // saw `success`/`error`/`lifecycleState` as undefined and could never act
        // on a command outcome. See toPlainJson().
        // The host returns a transfer handle. Only the script gets the plain receipt.
        const copyOut = (result: ActionResult) =>
          ivm ? new ivm.ExternalCopy(transferableReceipt(result)).copyInto() : result;
        const record = reserve();
        const run = (async () => {
          try {
            // params and the confirm condition cross the isolate boundary as JSON
            // strings (isolated-vm transfers only primitives as call arguments);
            // parse them back to their object forms here.
            const params =
              typeof paramsJson === "string"
                ? (JSON.parse(paramsJson) as Record<string, unknown>)
                : undefined;
            const conditionSpec: unknown = typeof conditionJson === "string" ? JSON.parse(conditionJson) : undefined;
            const check = scriptConfirmation(conditionSpec, confirmDeviceId, confirmTimeoutMs, perCallTier);
            if (!check.ok) {
              const refusal: ActionResult = {
                success: false, error: check.error, lifecycleState: "FAILED", failureKind: "invalid_params",
              };
              record?.(refusal);
              return copyOut(refusal);
            }
            const { confirm } = check;
            // Completion-tier gate (Req 5.1–5.5): fail-on-invalid before dispatch,
            // otherwise dispatch with this call's tier (undefined ⇒ the highest
            // tier this device can prove).
            const result = await inContext(() => dispatchScriptAction(
              commandService,
              { type: "device_action", target: deviceId, params: { actionType, ...(params ?? {}) } },
              ruleId,
              confirm,
              perCallTier,
              // Passed through as-is; the boundary sanitises and bounds it. Anything
              // that is not a usable string is dropped there rather than here, so
              // there is one rule about author text instead of two.
              { intent: intentLabel as string | undefined, observedLabel: observedLabel as string | undefined },
            ));
            // Push the UNCOPIED Command_Result into the collector for the running
            // executionId (Req 2.4, 4.3, 5.3). Host bookkeeping keeps the real
            // object; only the value handed back to the isolate is copied.
            record?.(result);
            return copyOut(result);
          } catch (err) {
            // CommandService is specified never to throw, but preserve execution
            // truth even if an unexpected host error violates that contract.
            const failure = rejectedDispatch(err, "single", record);
            record?.(failure);
            return copyOut(failure);
          }
        })();
        // Track the promise so Sandbox.execute() can drain it before resolving,
        // closing the await gap (Req 11.1, 11.2).
        registerInFlight(inFlight, run);
        return run;
      }),
    );

    // Host-side callback for devices.actionAll() — returns BulkActionResult.
    // The isolate evaluates the author predicate over its scope-filtered snapshot
    // and transfers only matched IDs + JSON data. The host re-validates every ID
    // against the same scoped inventory before dispatching.
    const scopedInventory: Device[] = allDevices;  // already scope-filtered above
    const scopedById = new Map(scopedInventory.map((device) => [device.id, device]));
    await jail.set(
      "__actionAllRef",
      new ivm.Reference(function (
        matchedIdsJson: string,
        actionType: string,
        paramsJson?: string,
        conditionJson?: string,
        confirmDeviceId?: string,
        confirmTimeoutMs?: number,
        perCallTier?: unknown,
        preflightError?: string,
      ) {
        const copyOut = (bulk: BulkActionResult) => {
          const copy = { ...bulk, results: bulk.results.map(transferableReceipt) };
          return ivm ? new ivm.ExternalCopy(copy).copyInto() : bulk;
        };
        const fail = (
          error: string,
          failureKind: ActionResult["failureKind"] = "invalid_params",
        ) => {
          // A whole-call actionAll failure has no per-device result array, but it
          // is still a genuine command failure for the Automation execution.
          // Push one synthetic CommandResult so assembleExecutionResult() cannot
          // accidentally report success merely because dispatch never began.
          reserve()?.({ success: false, error, failureKind });
          return copyOut({ total: 0, succeeded: 0, failed: 0, results: [], error });
        };

        const run = (async () => {
          if (preflightError !== undefined) {
            return fail(preflightError || "Bulk command preparation failed", "execution");
          }
          const tier = resolveScriptTier(perCallTier);
          if (!tier.ok) return fail(tier.error);

          let matchedIds: string[];
          let params: Record<string, unknown> | undefined;
          let conditionSpec: unknown;
          try {
            const parsedIds: unknown = JSON.parse(matchedIdsJson);
            if (!Array.isArray(parsedIds) || !parsedIds.every((id) => typeof id === "string")) {
              return fail("Invalid devices.actionAll() matched device list");
            }
            matchedIds = [...new Set(parsedIds)];
            params = typeof paramsJson === "string" ? JSON.parse(paramsJson) as Record<string, unknown> : undefined;
            conditionSpec = typeof conditionJson === "string" ? JSON.parse(conditionJson) : undefined;
          } catch (err) {
            return fail(`Invalid devices.actionAll() arguments: ${(err as Error).message}`);
          }

          const check = scriptConfirmation(conditionSpec, confirmDeviceId, confirmTimeoutMs, tier.chosen);
          if (!check.ok) return fail(check.error);
          const { confirm } = check;

          const matched: Device[] = [];
          for (const id of matchedIds) {
            const device = scopedById.get(id);
            if (!device) return fail(`Device '${id}' is outside this automation's scope`, "unauthorized");
            matched.push(device);
          }
          if (matched.length === 0) return copyOut({ total: 0, succeeded: 0, failed: 0, results: [] });

          const dispatches = matched.map(async (device) => {
            const record = reserve();
            let result: ActionResult;
            try {
              result = await inContext(() => commandService.execute(
                { type: "device_action", target: device.id, params: { actionType, ...(params ?? {}) } },
                ruleId,
                confirm,
                tier.chosen,
              ));
            } catch (err) {
              // A rejected dispatch must keep its position alongside successes.
              result = rejectedDispatch(err, "bulk", record);
            }
            record?.(result);
            return { deviceId: device.id, ...result };
          });
          const results = await Promise.all(dispatches).catch((err: unknown) => {
            // Reject to Logic immediately, but keep the other issued commands
            // in the run's existing completion wait so their receipts can arrive.
            registerInFlight(inFlight, Promise.allSettled(dispatches));
            throw err;
          });
          const succeeded = results.filter((result) => result.success).length;
          const failed = results.length - succeeded;
          return copyOut({ total: results.length, succeeded, failed, results });
        })();
        registerInFlight(inFlight, run);
        return run;
      }),
    );
  }

  /**
   * Set MQTT publish reference on the jail for the bootstrap script.
   */
  private async setMqttRefs(jail: IvmGlobal, ruleId: string): Promise<void> {
    if (!ivm) return;

    const commandService = this.commandService;
    await jail.set(
      "__mqttPublishRef",
      new ivm.Reference(function (topic: string, payload: string) {
        // Fire-and-forget — publish is synchronous from the script's perspective
        void commandService.execute(
          { type: "publish", target: topic, params: { payload } },
          ruleId,
        );
      }),
    );
  }

  /**
   * Set the Automation Event emit reference on the jail (phase-1 Req 6.3, 6.4).
   * Only wired when an AutomationEventService is available. The source rule and
   * causal metadata are resolved host-side from the active execution context, so
   * user script supplies only the event name and payload. Scoped automations may
   * use this; it never grants arbitrary MQTT publish authority.
   */
  private async setEventsRefs(
    jail: IvmGlobal,
    executionContext: ActiveExecutionContext | undefined,
  ): Promise<void> {
    if (!ivm) return;
    const service = this.automationEventService;
    if (!service) return;
    const alive = executionContext?.automationId ? this.aliveCheck(executionContext.automationId) : () => true;
    await jail.set(
      "__eventsEmitRef",
      new ivm.Reference(function (name: unknown, payloadJson: unknown) {
        if (!alive()) {
          logger.warn({ ruleId: executionContext?.automationId, name }, "[sandbox] events.emit refused: the automation has been deleted");
          return { published: false, error: "This automation has been deleted" };
        }
        // The payload crosses the boundary as a JSON string (isolated-vm transfers
        // only primitives as call arguments); parse it back before emitting.
        const payload: unknown = typeof payloadJson === "string" ? JSON.parse(payloadJson) : payloadJson;
        // Re-establish the execution context captured on the host stack: this
        // callback is invoked synchronously from inside the isolate, where the
        // ambient AsyncLocalStorage context is not preserved. Without this,
        // service.emit() resolves no source rule id and refuses the event.
        return executionContext !== undefined
          ? runInExecutionContext(executionContext, () => service.emit(name, payload))
          : service.emit(name, payload);
      }),
    );
  }

  /**
   * Set log references on the jail for the bootstrap script.
   */
  private async setLogRefs(jail: IvmGlobal, ruleId: string): Promise<void> {
    if (!ivm) return;

    await jail.set(
      "__logInfoRef",
      new ivm.Reference(function (message: string) {
        logger.info({ ruleId }, `[script] ${message}`);
      }),
    );
    await jail.set(
      "__logWarnRef",
      new ivm.Reference(function (message: string) {
        logger.warn({ ruleId }, `[script] ${message}`);
      }),
    );
    await jail.set(
      "__logErrorRef",
      new ivm.Reference(function (message: string) {
        logger.error({ ruleId }, `[script] ${message}`);
      }),
    );
  }

  /**
   * Set the frozen context object data on the jail for the bootstrap script.
   */
  /**
   * Set the `roles.device()` reference (F1). The rule id is the executing one, never a
   * script argument. A scoped automation gets undefined for a device its tab does not
   * expose, as `devices.get()` does.
   */
  private async setRolesRefs(jail: IvmGlobal, ruleId: string, scope: AuthorizationScope): Promise<void> {
    if (!ivm) return;
    const bindings = this.roleBindings;
    if (!bindings) return;
    await jail.set(
      "__rolesDeviceRef",
      new ivm.Reference(function (name: unknown): string | undefined {
        if (typeof name !== "string" || name.length > 32) return undefined;
        const deviceId = bindings.resolve(ruleId, name);
        if (deviceId === undefined) return undefined;
        if (scope.kind === "scoped" && !scope.deviceIds.has(deviceId)) return undefined;
        return deviceId;
      }),
    );
  }

  private async setContextData(jail: IvmGlobal, context: SandboxContext): Promise<void> {
    if (!ivm) return;
    await jail.set("__contextData", new ivm.ExternalCopy(context).copyInto());
  }

  /**
   * F2-T1/T2: a check that the automation still exists, evaluated at each host write.
   * An execution still running when its automation is deleted keeps no authority: its
   * state, Shared State, Data Store, event and HTTP writes are refused. Device actions
   * are refused in CommandService. Always true with no resolver (tests).
   */
  private aliveCheck(ruleId: string): () => boolean {
    const resolver = this.scopeResolver;
    return () => !resolver?.exists || resolver.exists(ruleId);
  }

  private async setHttpRefs(jail: IvmGlobal, ruleId: string, scope: AuthorizationScope): Promise<void> {
    const runtime = ivm;
    if (!runtime) return;
    const alive = this.aliveCheck(ruleId);

    const request = async (
      method: "GET" | "POST",
      url: string,
      headersJson: string,
      body?: string,
      timeoutMs?: unknown,
    ): Promise<unknown> => {
      if (!alive()) {
        logger.warn({ ruleId, method }, "[sandbox] outbound HTTP refused: the automation has been deleted");
        return new runtime.ExternalCopy({ status: 0, body: "This automation has been deleted" }).copyInto();
      }
      try {
        const headers = JSON.parse(headersJson) as Record<string, string>;
        const options = {
          method,
          headers,
          body: method === "POST" && body ? body : undefined,
          // Author-requested, so bounded here: default 10 s, clamped to 1–25 s.
          timeoutMs: resolveOutboundTimeoutMs(timeoutMs),
        };
        // The isolate supplies neither the rule identity nor any destination policy.
        const response = this.networking && scope.kind === "unrestricted"
          ? await this.networking.request(ruleId, url, options)
          : await requestPublicHttp(url, options);
        return new runtime.ExternalCopy({ status: response.status, body: response.body }).copyInto();
      } catch (err) {
        let message = (err as Error).message;
        if (err instanceof OutboundAddressError) {
          message = this.networking
            ? "Request blocked. Only saved, admin-controlled projects can use local HTTP. Use a public HTTP or HTTPS address here."
            : "Request blocked. Local HTTP is unavailable on this installation, including in the public demo. Use a public HTTP or HTTPS address.";
        }
        logger.warn(
          // Origin and path only: an author may put a token in the query string.
          { ruleId, method, url: loggableUrl(url), error: message },
          "[sandbox] outbound HTTP request refused or failed",
        );
        return new runtime.ExternalCopy({ status: 0, body: message }).copyInto();
      }
    };

    await jail.set(
      "__httpGetRef",
      new runtime.Reference((url: string, headersJson: string, timeoutMs: unknown) =>
        request("GET", url, headersJson, undefined, timeoutMs)),
    );
    await jail.set(
      "__httpPostRef",
      new runtime.Reference((url: string, headersJson: string, body: string, timeoutMs: unknown) =>
        request("POST", url, headersJson, body, timeoutMs)),
    );
  }
  /**
   * Set state store references on the jail for the bootstrap script.
   * Provides `state.get(key)`, `state.set(key, value)`, `state.getAll()`, and `state.delete(key)`.
   */
  private async setStateRefs(
    jail: IvmGlobal,
    ruleId: string,
    executionContext?: ActiveExecutionContext,
  ): Promise<void> {
    if (!ivm) return;

    const stateStore = this.stateStore;
    const onStateChange = this.onStateChange;
    const alive = this.aliveCheck(ruleId);

    // Host-side callback for devices.commandEvidence(commandId). Exposed only when
    // a history store is present, so an author gets `undefined` for the function
    // rather than a function that always answers nothing.
    if (this.commandHistoryStore) {
      const historyStore = this.commandHistoryStore;
      await jail.set(
        "__commandEvidenceRef",
        new ivm.Reference(function (commandId: string) {
          // The store applies the scope: an automation reads back only commands it
          // issued. A command belonging to another rule is indistinguishable from
          // one that does not exist.
          const evidence = historyStore.getForRule(commandId, ruleId);
          if (!evidence) return undefined;
          return new ivm.ExternalCopy(toPlainJson(evidence)).copyInto();
        }),
      );

      // Host-side callback for devices.executionEvidence(executionId?).
      //
      // The execution id is resolved HERE, on the host, rather than accepted from the
      // isolate. Authored Logic has no way to learn its own execution id, so requiring
      // one would make the common case unusable and push authors back to hand-rolled
      // bookkeeping — which is the thing §2.7 exists to replace. An explicit id is
      // still honoured for reading back an earlier execution, and is scoped by rule
      // either way.
      //
      // It comes from the context captured on the host stack, NOT from
      // currentExecutionContext(): this callback is invoked from inside the isolate,
      // across a native boundary that async_hooks does not track, so the ALS store is
      // empty here. Reading it live would make this silently answer nothing for every
      // running execution — which is exactly what it did until a real-isolate test
      // said so.
      const active = executionContext?.executionId;
      await jail.set(
        "__executionEvidenceRef",
        new ivm.Reference(function (executionId?: string) {
          const wanted = executionId && executionId !== "" ? executionId : active;
          if (!wanted) return undefined;

          const commands = historyStore.listForExecution(wanted, ruleId);
          if (commands.length === 0) return undefined;

          // The group's trigger is read off the members rather than off the live
          // context: every command in an execution was stamped from the same
          // trigger, so the record is the same answer with the added property of
          // still being true when this group is read back later.
          const first = commands[0]!;
          const group = {
            executionId: wanted,
            ...(first.triggerKind !== undefined ? { triggerKind: first.triggerKind } : {}),
            ...(first.triggerId !== undefined ? { triggerId: first.triggerId } : {}),
            ...(first.triggerTopic !== undefined ? { triggerTopic: first.triggerTopic } : {}),
            commands,
          };
          return new ivm.ExternalCopy(toPlainJson(group)).copyInto();
        }),
      );
    }

    // Host-side callback for state.get(key)
    await jail.set(
      "__stateGetRef",
      new ivm.Reference(function (key: string) {
        if (!stateStore) return undefined;
        const value = stateStore.get(ruleId, key);
        if (value === undefined) return undefined;
        return new ivm.ExternalCopy(value).copyInto();
      }),
    );

    // Host-side callback for state.set(key, jsonValue)
    await jail.set(
      "__stateSetRef",
      new ivm.Reference(function (key: string, jsonValue: string) {
        if (!stateStore) return;
        if (!alive()) {
          logger.warn({ ruleId, key }, "[sandbox] state.set refused: the automation has been deleted");
          return;
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(jsonValue);
        } catch (err) {
          logger.warn({ ruleId, key, error: (err as Error).message }, "Cannot parse state value from sandbox");
          return;
        }
        // Broadcast only when the persisted representation actually moved. A
        // projection that recomputes the same value every tick is the normal
        // shape of authored Logic, and telling every dashboard client about a
        // write that changed nothing is pure noise.
        const changed = stateStore.set(ruleId, key, parsed);
        if (changed && onStateChange) {
          onStateChange(ruleId, key, parsed);
        }
      }),
    );

    // Host-side callback for state.getAll()
    await jail.set(
      "__stateGetAllRef",
      new ivm.Reference(function () {
        if (!stateStore) return new ivm.ExternalCopy({}).copyInto();
        const all = stateStore.getAll(ruleId);
        return new ivm.ExternalCopy(all).copyInto();
      }),
    );

    // Host-side callback for state.delete(key)
    await jail.set(
      "__stateDeleteRef",
      new ivm.Reference(function (key: string) {
        if (!stateStore) return;
        if (!alive()) return;
        if (stateStore.delete(ruleId, key)) {
          onStateChange?.(ruleId, key, undefined);
        }
      }),
    );
  }

  /**
   * Set Shared State references on the jail for the bootstrap script.
   * Provides `shared.get()`, `shared.set()` and `shared.delete()` (ADR-0016).
   *
   * Wired whenever a SharedStateStore is present, INDEPENDENTLY of whether the
   * historical Data Store is enabled. Shared State is a core state facility: an
   * automation keeping a handful of durable shared current values must not have to
   * wait for an operator to configure historical storage limits first.
   *
   * Scoped automations are refused, matching the boundary the bucket API has always
   * enforced. There is no bucket-to-tab ownership model, so a scoped automation
   * cannot be granted a slice of Shared State without inferring authority from a
   * matching string prefix — which is not authority. Until an explicit ownership
   * model exists, global Shared State stays unrestricted/admin-authored territory.
   */
  private async setSharedStateRefs(
    jail: IvmGlobal,
    ruleId: string,
    scope: AuthorizationScope = { kind: "unrestricted" },
    executionContext?: ActiveExecutionContext,
  ): Promise<void> {
    if (!ivm) return;

    const sharedState = this.sharedStateStore;
    if (!sharedState) return;
    const alive = this.aliveCheck(ruleId);

    const scoped = scope.kind === "scoped";

    // Provenance is captured on the HOST stack. These callbacks are invoked from
    // inside the isolate across a native boundary that async_hooks does not
    // track, so reading the AsyncLocalStorage inside them would find it empty and
    // every automation write would look sourceless.
    const writeContext = (): SharedStateWriteContext => ({
      source: {
        kind: "automation",
        id: ruleId,
        ...(executionContext?.executionId ? { executionId: executionContext.executionId } : {}),
      },
      ...(executionContext?.triggerMeta?.traceId
        ? { traceId: executionContext.triggerMeta.traceId }
        : {}),
      ...(executionContext?.executionId ? { causationId: executionContext.executionId } : {}),
      // One deeper than the change that triggered this execution, so a
      // shared-state → shared-state chain terminates instead of running forever.
      depth: (executionContext?.triggerMeta?.depth ?? 0) + 1,
    });

    await jail.set(
      "__sharedGetRef",
      new ivm.Reference(function (bucket: string, key: string) {
        if (scoped) {
          logger.warn(
            { ruleId },
            "[sandbox] shared.get refused — global Shared State is not available to scoped automations",
          );
          return undefined;
        }
        try {
          const result = sharedState.get(bucket, key);
          // Crosses as JSON text: isolated-vm transfers only primitives, and
          // `undefined` distinguishes "not set" from a stored null.
          return result === undefined ? undefined : JSON.stringify(result);
        } catch (err) {
          logger.error({ ruleId, error: (err as Error).message }, "[sandbox] shared.get failed");
          return undefined;
        }
      }),
    );

    await jail.set(
      "__sharedSetRef",
      new ivm.Reference(function (bucket: string, key: string, valueJson: string) {
        if (scoped) {
          logger.warn(
            { ruleId },
            "[sandbox] shared.set refused — global Shared State is not available to scoped automations",
          );
          return false;
        }
        if (!alive()) {
          logger.warn({ ruleId, bucket, key }, "[sandbox] shared.set refused: the automation has been deleted");
          return false;
        }
        try {
          const value: unknown = JSON.parse(valueJson);
          // Returns whether anything changed, so authored Logic can tell a real
          // update from a no-op rewrite of the value already held.
          return sharedState.set(bucket, key, value, writeContext());
        } catch (err) {
          // A refused bound (oversized value, invalid name) is logged as an error
          // rather than swallowed: the producer believes it published a snapshot,
          // and a silent drop would leave consumers on a stale value.
          logger.error(
            { ruleId, bucket, key, error: (err as Error).message },
            "[sandbox] shared.set failed",
          );
          return false;
        }
      }),
    );

    await jail.set(
      "__sharedDeleteRef",
      new ivm.Reference(function (bucket: string, key: string) {
        if (scoped) {
          logger.warn(
            { ruleId },
            "[sandbox] shared.delete refused — global Shared State is not available to scoped automations",
          );
          return false;
        }
        if (!alive()) return false;
        try {
          return sharedState.delete(bucket, key, writeContext());
        } catch (err) {
          logger.error({ ruleId, error: (err as Error).message }, "[sandbox] shared.delete failed");
          return false;
        }
      }),
    );
  }

  /**
   * Set Data Store references on the jail for the bootstrap script.
   * Provides `db.write()`, `db.query()`, `db.get()`, `db.set()`, `db.delete()`, `db.collections()`
   * via host-side callbacks. Only wired when dataStore is provided and enabled.
   *
   * `db.get/set/delete` are the DEPRECATED bucket aliases. They now delegate to
   * Shared State (ADR-0016) and remain only so existing authored Logic keeps
   * working; new code uses `shared.*`, which does not depend on historical Data
   * Store enablement.
   */
  private async setDataStoreRefs(
    jail: IvmGlobal,
    ruleId: string,
    scope: AuthorizationScope,
    refuseWrite: () => false,
  ): Promise<void> {
    if (!ivm) return;

    const dataStore = this.dataStore;

    const alive = this.aliveCheck(ruleId);
    // Only wire references when DataStore is provided and enabled
    if (!dataStore || !dataStore.isEnabled()) return;

    // Scope gating: a scoped automation may read/write only the collections its
    // owning tab surfaces, and may not use the shared key-value buckets (which
    // have no per-tab ownership model). An unrestricted automation is unconfined.
    const scoped = scope.kind === "scoped";
    const allowedCollections: ReadonlySet<string> =
      scope.kind === "scoped" ? scope.collections : new Set<string>();
    const collectionAllowed = (collection: string): boolean =>
      !scoped || allowedCollections.has(collection);

    // Host-side callback for db.write(collection, payloadJson, optionsJson)
    await jail.set(
      "__dbWriteRef",
      new ivm.Reference(function (collection: unknown, payloadJson: unknown, optionsJson: unknown): boolean {
        try {
          if (!alive() || typeof collection !== "string" || !collectionAllowed(collection) ||
              typeof payloadJson !== "string" || typeof optionsJson !== "string") {
            return refuseWrite();
          }
          dataStore.write(collection, JSON.parse(payloadJson), JSON.parse(optionsJson));
          return true;
        } catch {
          return refuseWrite();
        }
      }),
    );

    // Host-side callback for db.query(collection, optionsJson)
    await jail.set(
      "__dbQueryRef",
      new ivm.Reference(function (collection: string, optionsJson: string) {
        if (!collectionAllowed(collection)) {
          logger.warn(
            { ruleId, collection },
            "[sandbox] db.query refused — collection outside automation scope",
          );
          return JSON.stringify({ records: [], total: 0 });
        }
        try {
          const options = JSON.parse(optionsJson);
          const result = dataStore.query(collection, options);
          return JSON.stringify(result);
        } catch (err) {
          logger.error({ ruleId, error: (err as Error).message }, "[sandbox] db.query failed");
          return JSON.stringify({ records: [], total: 0 });
        }
      }),
    );

    // Host-side callback for db.get(bucket, key) — DEPRECATED Shared State alias.
    await jail.set(
      "__dbGetRef",
      new ivm.Reference(function (bucket: string, key: string) {
        if (scoped) {
          logger.warn({ ruleId }, "[sandbox] db.get refused — global Shared State is not available to scoped automations");
          return undefined;
        }
        try {
          const result = dataStore.get(bucket, key);
          return result === undefined ? undefined : JSON.stringify(result);
        } catch (err) {
          logger.error({ ruleId, error: (err as Error).message }, "[sandbox] db.get failed");
          return undefined;
        }
      }),
    );

    // Host-side callback for db.set(bucket, key, valueJson) — DEPRECATED Shared
    // State alias. Returns whether anything changed, so the alias tells the same
    // truth as `shared.set()` rather than implying every call did work.
    await jail.set(
      "__dbSetRef",
      new ivm.Reference(function (bucket: string, key: string, valueJson: string) {
        if (scoped) {
          logger.warn({ ruleId }, "[sandbox] db.set refused — global Shared State is not available to scoped automations");
          return false;
        }
        if (!alive()) return false;
        try {
          const value: unknown = JSON.parse(valueJson);
          return dataStore.set(bucket, key, value);
        } catch (err) {
          logger.error({ ruleId, bucket, key, error: (err as Error).message }, "[sandbox] db.set failed");
          return false;
        }
      }),
    );

    // Host-side callback for db.delete(bucket, key) — DEPRECATED Shared State alias.
    await jail.set(
      "__dbDeleteRef",
      new ivm.Reference(function (bucket: string, key: string) {
        if (scoped) {
          logger.warn({ ruleId }, "[sandbox] db.delete refused — global Shared State is not available to scoped automations");
          return false;
        }
        if (!alive()) return false;
        try {
          return dataStore.delete(bucket, key);
        } catch (err) {
          logger.error({ ruleId, error: (err as Error).message }, "[sandbox] db.delete failed");
          return false;
        }
      }),
    );

    // Host-side callback for db.collections()
    await jail.set(
      "__dbCollectionsRef",
      new ivm.Reference(function () {
        try {
          const result = dataStore.listCollections();
          // A scoped automation sees only the collections its owning tab surfaces.
          const visible = scoped
            ? result.filter((c) => allowedCollections.has(c.name))
            : result;
          return JSON.stringify(visible);
        } catch (err) {
          logger.error({ ruleId, error: (err as Error).message }, "[sandbox] db.collections failed");
          return JSON.stringify([]);
        }
      }),
    );
  }
}

/**
 * Minimal interface for the ivm context global object.
 *
 * The actual type is `ivm.Context["global"]` which returns a `Reference<Record<string, unknown>>`,
 * but since isolated-vm is conditionally imported (may not be available at compile time on all
 * platforms), we define the subset of the API we actually use. All our sandbox methods only call
 * `jail.set(key, value)` to inject references and data into the isolate.
 */
interface IvmGlobal {
  /** Set a named property on the isolate's global object. */
  set(key: string, value: unknown): Promise<void>;
}
