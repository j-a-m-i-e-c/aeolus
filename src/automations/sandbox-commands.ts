// Host-side command handling. The sandbox retains execution context, scoping,
// receipt reservations and all native references.
import type { ActionResult, ConfirmOptions } from "../core/types.js";
import type { CommandIntent, ConfirmationTier } from "./command-lifecycle.js";
import type { CommandService, ActionDescriptor } from "./command-service.js";
import { isConfirmationTier } from "./completion-tier.js";

/**
 * Outcome of the script-path completion-tier gate for a single command, computed
 * before any dispatch. Exported so the gate can be property-tested without a
 * native isolated-vm build (Windows dev has no isolate).
 */
export type ScriptTierResolution =
  | { ok: true; chosen: ConfirmationTier | undefined }
  | { ok: false; error: string };

/**
 * Safely render an arbitrary (possibly malformed) tier value for an error
 * message. Plain `String(value)` throws for objects whose `toString`/`valueOf`
 * do not yield a primitive, so fall back to the object tag in that case.
 */
export function describeTierValue(value: unknown): string {
  try {
    return String(value);
  } catch {
    return Object.prototype.toString.call(value);
  }
}

/**
 * Apply the completion-tier gate for one script-issued command (Req 5.1–5.5):
 *
 * - a per-call tier that is defined but not a valid `ConfirmationTier` fails
 *   validation, so the command is never dispatched (Req 5.5);
 * - `undefined` means "omit `requiredTier`", so the boundary selects the highest
 *   tier the TARGET DEVICE can actually prove (Req 5.3).
 *
 * The per-call tier is the only place an automation states a tier. There is no
 * rule-level default: one automation may command many devices with different
 * acknowledgement capabilities, so a single value spanning the whole rule could
 * only ever be an aspiration that the boundary silently clamped per device.
 *
 * No ceiling is consulted here. The `CommandService` boundary clamps the supplied
 * tier against the device's live capability and never reports a tier it did not
 * reach, so this gate only hard-fails on a *malformed* value.
 */
export function resolveScriptTier(perCallTier: unknown): ScriptTierResolution {
  if (perCallTier !== undefined && !isConfirmationTier(perCallTier)) {
    return { ok: false, error: `Invalid completion tier '${describeTierValue(perCallTier)}'` };
  }
  // Already proven to be a valid tier or absent by the guard above.
  return { ok: true, chosen: perCallTier as ConfirmationTier | undefined };
}

// JSON cloning can remove fields or replace the whole value via toJSON.
type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };

/**
 * Reduce a host value to structured-clone-safe plain JSON.
 *
 * Needed because a host callback's return value must be TRANSFERABLE. A bare
 * object is not: `Reference.apply()` defaults to `FallbackReference` semantics
 * (see isolated-vm's own typings — `Options extends FallbackReference ?
 * Reference<Result>`), so the isolate receives a `Reference` to the value rather
 * than the value. A `Reference` is truthy and has none of the expected
 * properties, so `result.success` reads as `undefined` and every
 * `if (result.success)` in user Logic silently takes the failure branch while
 * `result.error` and `result.lifecycleState` report nothing at all.
 *
 * An `ActionResult`'s `data` comes from a device handler and may carry values
 * `ExternalCopy` cannot clone, which would reject the transfer and throw inside
 * the script. JSON drops functions and symbols, but cannot represent a
 * cycle or BigInt. Command receipts need the fallback below in that case.
 */
export function toPlainJson(value: unknown): JsonValue {
  try {
    return JSON.parse(JSON.stringify(value ?? null));
  } catch {
    return null;
  }
}

// Serialize each receipt independently. A connector payload that JSON cannot
// encode must not erase the failure flag, command identity or sibling results.
// The collector keeps the original object, including the connector data.
export function transferableReceipt(result: ActionResult) {
  const copy = toPlainJson(result);
  if (copy !== null) return copy;
  const { data: _data, ...report } = result;
  return toPlainJson(report);
}

/**
 * Body of the `devices.action()` host callback, extracted so the completion-tier
 * gate can be property-tested without a live isolate. Validates the tier and,
 * on an invalid value, returns a failing {@link ActionResult} WITHOUT calling
 * `execute` (Req 5.5); otherwise dispatches through the {@link CommandService}
 * with the per-call tier (`undefined` ⇒ highest-available for that device).
 */
export async function dispatchScriptAction(
  commandService: Pick<CommandService, "execute">,
  descriptor: ActionDescriptor,
  ruleId: string,
  confirm: ConfirmOptions | undefined,
  perCallTier: unknown,
  intent?: CommandIntent,
): Promise<ActionResult> {
  const tier = resolveScriptTier(perCallTier);
  if (!tier.ok) {
    return { success: false, error: tier.error, lifecycleState: "FAILED" };
  }
  return commandService.execute(descriptor, ruleId, confirm, tier.chosen, intent);
}

// A broken CommandService can reject even while its diagnostic is unreadable.
// Keep those calls rejected in Logic. Resolving them as ordinary ActionResults
// could let code after the await issue a second command.
export function rejectedDispatch(
  reason: unknown,
  kind: "single" | "bulk",
  record: ((result: ActionResult) => void) | undefined,
): ActionResult {
  const fallback = "Command execution failed";
  const reject = (): never => {
    record?.({ success: false, failureKind: "execution", error: fallback });
    throw new Error(fallback);
  };
  if (kind === "single" && reason == null) return reject();

  try {
    // Preserve the two existing result formats, including actionAll's
    // ordinary failed result for a rejection without an Error.
    const error = kind === "single"
      ? `Unexpected error in devices.action(): ${(reason as Error).message}`
      : reason instanceof Error ? reason.message : fallback;
    return { success: false, failureKind: "execution", error };
  } catch {
    return reject();
  }
}
