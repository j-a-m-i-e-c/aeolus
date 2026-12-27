/** The plan produced by {@link planAutomationBody}: which action indices the
 *  in-isolate `automation()` loop invokes, and the aggregate success. */
export interface AutomationBodyPlan {
  /** Indices of the actions the runner invokes, in invocation order. */
  invokedIndices: number[];
  /** `true` iff every invoked action succeeded. */
  aggregateSuccess: boolean;
}

/**
 * Pure fail-fast predicate mirrored by the in-isolate `automation()` loop
 * (Req 11.3): after awaiting an action, stop invoking further actions when that
 * action failed and the automation did not opt into continue-on-failure.
 *
 * Exported so Property 16 can be tested without a live isolate.
 */
export function shouldStopAfter(
  outcome: { success: boolean },
  continueOnFailure: boolean,
): boolean {
  return !continueOnFailure && !outcome.success;
}

/**
 * Pure model of the in-isolate `automation()` action loop (Req 11.3, 11.5).
 *
 * Given the ordered per-action outcomes and the `continueOnFailure` flag, it
 * returns which action indices the runner invokes (in order) and the aggregate
 * success. Actions are always invoked in order; when `continueOnFailure` is
 * `false` the loop stops immediately after the first failing action; when
 * `true` every action is invoked regardless of individual failures.
 *
 * The in-isolate loop in `sandbox-bootstrap.ts` is written to match this
 * function exactly, so this host-side helper is the testable unit for Property
 * 16 (isolated-vm is unavailable on the Windows dev box).
 */
export function planAutomationBody(
  outcomes: ReadonlyArray<{ success: boolean }>,
  continueOnFailure: boolean,
): AutomationBodyPlan {
  const invokedIndices: number[] = [];
  let aggregateSuccess = true;
  let index = 0;
  for (const outcome of outcomes) {
    invokedIndices.push(index);
    if (!outcome.success) {
      aggregateSuccess = false;
    }
    if (shouldStopAfter(outcome, continueOnFailure)) {
      break;
    }
    index += 1;
  }
  return { invokedIndices, aggregateSuccess };
}
