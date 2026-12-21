// src/automations/execution-context.ts
// phase-1-runtime-foundations Task 7 — narrow, read-only active-execution context.
//
// Carries the active automation execution identity and its triggering causation
// across the async execution chain via AsyncLocalStorage. CommandService reads
// it through the ExecutionContextProvider boundary (design §2.3) to stamp
// commands with executionId/causationId WITHOUT coupling to the automation
// runtime. Commands issued outside an automation see `undefined`.

import { AsyncLocalStorage } from "node:async_hooks";

import type { EventMetadata, TriggerProvenance } from "../core/types.js";

/** The path that started an execution, as the host saw it (F3-E2-C3, application-events §7.3). */
export type TriggerPath = "trusted-event" | "cron" | "shared-state" | "fire" | "device-state" | "connector" | "service-trigger" | "broker-event";

export interface TriggerOrigin {
  provenance: TriggerProvenance;
  path: TriggerPath;
}

/** Host-held record of a trusted delivery, for the consumer's own commands and emits. */
export interface TrustedEventContext {
  subscriptionId: string;
  eventId: string;
  traceId: string;
  depth: number;
  producer: { automationId: string; deploymentGeneration?: number };
  causeProvenance: TriggerProvenance;
}
import type { EventContracts } from "./event-contracts.js";

/** The active automation execution context, when a command runs inside one. */
export interface ActiveExecutionContext {
  executionId: string;
  /** Triggering event id (causation) so emitted commands/events link back. */
  causationId?: string;
  /** Authoring automation rule id. */
  automationId?: string;
  /**
   * Full metadata of the triggering event, when the trigger carried one. Used
   * to propagate the trace id and enforce the bounded causal depth of emitted
   * Automation Events (phase-1 Req 6.15).
   */
  triggerMeta?: EventMetadata;
  /**
   * The subject this execution fired on, from `EventContext.topic`.
   *
   * Carried separately from {@link triggerMeta} because it is available for every
   * execution, where metadata is not: the manual/operator fire path builds a
   * context without one. It is therefore the only trigger fact a command can rely
   * on having, which is why command provenance records it rather than deriving a
   * trigger from `triggerMeta` alone (showcase-cleanup §2.7).
   */
  triggerTopic?: string;
  /**
   * The deployment generation the execution's Logic came from (F2-D2). Fixed when the
   * execution starts, so one still running after a newer generation is activated keeps
   * its own in evidence.
   */
  deploymentGeneration?: number;
  /**
   * The event contracts of that same generation (F3-E1). A declared event is validated
   * against these, never against a newer generation activated meanwhile.
   */
  eventContracts?: EventContracts;
  /**
   * The activation instance that registered this execution's rule (F3-E1). Fixed when
   * the execution starts. Ephemeral and in memory only: never part of evidence.
   */
  activationId?: number;
  /** How this execution's trigger arrived (F3-E2-C3). Absent only outside the engine. */
  triggerOrigin?: TriggerOrigin;
  /** Present only for an execution started by a trusted delivery (F3-E2-C3). */
  trustedEvent?: TrustedEventContext;
}

const store = new AsyncLocalStorage<ActiveExecutionContext>();

/** Run `fn` with `ctx` as the active execution context. */
export function runInExecutionContext<T>(ctx: ActiveExecutionContext, fn: () => T): T {
  return store.run(ctx, fn);
}

/** The active execution context, or undefined outside any automation execution. */
export function currentExecutionContext(): ActiveExecutionContext | undefined {
  return store.getStore();
}
