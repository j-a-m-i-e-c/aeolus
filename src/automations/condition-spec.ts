import type { ConfirmOptions } from "../core/types.js";

/**
 * Numeric comparison operators supported in a {@link ConditionSpec}.
 */
const CONDITION_COMPARATORS: Record<string, (a: number, b: number) => boolean> = {
  eq: (a, b) => a === b,
  ne: (a, b) => a !== b,
  gt: (a, b) => a > b,
  gte: (a, b) => a >= b,
  lt: (a, b) => a < b,
  lte: (a, b) => a <= b,
};

/**
 * Declarative confirmation condition passed from a sandboxed automation to the
 * host. It is deliberately PLAIN DATA — a `{ field, op, value }` numeric
 * comparison, or an `{ all: [...] }` / `{ any: [...] }` combinator — because
 * isolated-vm does not transfer a live predicate FUNCTION across the isolate
 * boundary (a raw function argument throws "A non-transferable value was
 * passed"). The host reconstructs a native predicate from the spec via
 * {@link evaluateConditionSpec}, so the observed-tier condition is evaluated
 * entirely host-side with nothing but data crossing the boundary.
 *
 * `value` may be a boolean as well as a number. Most real actuators report their
 * commanded field as a boolean (`{ on: true }`, `{ sealed: false }`,
 * `{ active: true }`), so `{ field: "on", op: "eq", value: true }` is the most
 * natural way to express "confirm the switch actually reached ON".
 * {@link evaluateConditionSpec} compares numerically after coercion, and a
 * boolean coerces to 1/0 on BOTH sides, so the comparison is exact.
 */
export interface ConditionComparison {
  field: string;
  op: keyof typeof CONDITION_COMPARATORS;
  value: number | boolean;
}

/** True when `spec` is a structurally valid condition spec (recursively). */
export function isConditionSpec(spec: unknown): boolean {
  if (!spec || typeof spec !== "object") return false;
  const s = spec as Record<string, unknown>;
  // A mixed expression could silently ignore part of the requested proof.
  if ("all" in s || "any" in s) {
    if (("all" in s && "any" in s) || "field" in s || "op" in s || "value" in s) return false;
    const parts = "all" in s ? s.all : s.any;
    return Array.isArray(parts) && parts.length > 0 && parts.every(isConditionSpec);
  }
  return (
    typeof s.field === "string" && s.field.trim() !== "" &&
    typeof s.op === "string" &&
    Object.prototype.hasOwnProperty.call(CONDITION_COMPARATORS, s.op) &&
    (Number.isFinite(s.value) || typeof s.value === "boolean")
  );
}

/**
 * Evaluate a {@link ConditionSpec} against an observed device state. A missing
 * or non-numeric observed field yields `false` (the condition is simply not yet
 * satisfied), never a throw. Exported for unit testing without a live isolate.
 *
 * Both sides are coerced with `Number`, so a boolean observed field and/or a
 * boolean `value` compare as 1/0 — `{ field: "on", op: "eq", value: true }` is
 * satisfied by an observed `{ on: true }` and not by `{ on: false }`.
 */
export function evaluateConditionSpec(spec: unknown, state: Record<string, unknown>): boolean {
  if (!spec || typeof spec !== "object") return false;
  const s = spec as Record<string, unknown>;
  if (Array.isArray(s.all)) return s.all.every((sub) => evaluateConditionSpec(sub, state));
  if (Array.isArray(s.any)) return s.any.some((sub) => evaluateConditionSpec(sub, state));
  if (
    typeof s.field !== "string" ||
    typeof s.op !== "string" ||
    !Object.prototype.hasOwnProperty.call(CONDITION_COMPARATORS, s.op)
  ) {
    return false;
  }
  // Number(null), Number("") and Number([]) all produce a false zero.
  // Preserve boolean and numeric-string telemetry, including real zero.
  const reading = state[s.field];
  if (
    typeof reading !== "number" &&
    typeof reading !== "boolean" &&
    !(typeof reading === "string" && reading.trim() !== "")
  ) return false;
  if (typeof s.value !== "number" && typeof s.value !== "boolean") return false;
  const actual = Number(reading);
  const expected = Number(s.value);
  if (!Number.isFinite(actual) || !Number.isFinite(expected)) return false;
  return CONDITION_COMPARATORS[s.op](actual, expected);
}

/**
 * Build a host-side {@link ConfirmOptions} from the pieces threaded across the
 * isolate boundary by the `devices.action` / `devices.actionAll` wrappers.
 *
 * The confirmation predicate arrives as a declarative {@link ConditionSpec}
 * (plain data), NOT a function: isolated-vm cannot transfer a live function as
 * a call argument. The host reconstructs a native predicate that evaluates the
 * spec against the observed device state (see {@link evaluateConditionSpec}).
 * An absent or malformed spec yields `undefined`. Callers must reject malformed
 * input before dispatch, even if no explicit tier was requested.
 */
export function buildConfirmOptions(
  conditionSpec: unknown,
  confirmDeviceId?: string,
  confirmTimeoutMs?: number,
): ConfirmOptions | undefined {
  if (!isConditionSpec(conditionSpec)) return undefined;

  const predicate = (state: Record<string, unknown>): boolean =>
    evaluateConditionSpec(conditionSpec, state);

  return {
    condition: predicate,
    // The same spec the predicate was built from, carried along as evidence only.
    // The predicate stays the one decision path, so what an operator is shown can
    // never diverge from what was actually checked.
    conditionSpec: conditionSpec as Record<string, unknown>,
    ...(typeof confirmDeviceId === "string" ? { deviceId: confirmDeviceId } : {}),
    ...(typeof confirmTimeoutMs === "number" ? { timeoutMs: confirmTimeoutMs } : {}),
  };
}

/** Validate a shared observation contract once, before any single or bulk dispatch. */
export function scriptConfirmation(
  spec: unknown, deviceId: string | undefined, timeoutMs: number | undefined, tier: unknown,
): { ok: true; confirm: ConfirmOptions | undefined } | { ok: false; error: string } {
  const confirm = buildConfirmOptions(spec, deviceId, timeoutMs);
  if (spec !== undefined && !confirm) return { ok: false, error: "Invalid observation condition" };
  if (tier === "observed" && !confirm) return { ok: false, error: "The observed tier requires a valid condition" };
  return { ok: true, confirm };
}
