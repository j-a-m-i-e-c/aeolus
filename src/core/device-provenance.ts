import {
  DERIVED_FIELDS, OPTIMISTIC_ECHO, OPTIMISTIC_FIELDS, RETAINED_REPLAY,
  type Device, type NormalizedEvent, type StateProvenance,
} from "./types.js";

export function isTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 && value <= 8.64e15;
}

/** Merge metadata at the same top-level granularity as Device.state. */
export function updateProvenance(device: Device, event: NormalizedEvent, now: number): void {
  const mqtt = device.integration === "mqtt";
  const remote = device.integration === "aeolus-remote";
  const optimistic = event[OPTIMISTIC_ECHO];
  const retained = event[RETAINED_REPLAY];
  const derived = new Set(event[DERIVED_FIELDS]);
  const fields = Object.keys(event.state);
  const receivedAt = mqtt && isTimestamp(event.timestamp) ? event.timestamp : now;
  const origin = mqtt ? "mqtt" : "connector";
  const sourceAt = !mqtt && !event.timestampInferred && isTimestamp(event.timestamp)
    ? event.timestamp : undefined;
  // The action router emits a full copy of the state for legacy consumers.
  // Only the fields targeted by the action are optimistic.
  const changed = optimistic ? event[OPTIMISTIC_FIELDS] ?? fields : fields;
  const map: Record<string, StateProvenance> = Object.assign(Object.create(null), device.stateProvenance);
  for (const key of changed) {
    if (!Object.hasOwn(event.state, key)) continue;
    if (optimistic) map[key] = { origin: "optimistic", receivedAt };
    else if (retained) map[key] = { origin: "retained", receivedAt };
    else if (derived.has(key)) map[key] = { origin: "derived", receivedAt };
    else if (remote && key === "data") {
      // A failed poll can keep the last good data or explicitly withdraw it.
      // Neither case represents a new sample.
      const { fetchedAt, sourceTime } = event.state;
      if (isTimestamp(fetchedAt)) {
        map[key] = { origin, receivedAt: fetchedAt, ...(isTimestamp(sourceTime) && { sourceAt: sourceTime }) };
      } else delete map[key];
    } else {
      map[key] = { origin, receivedAt, ...(sourceAt !== undefined && { sourceAt }) };
    }
  }
  device.stateProvenance = map;
  if (retained || optimistic || fields.length === 0) return;
  if (remote) {
    const { fetchedAt, lastAttemptAt } = event.state;
    if (isTimestamp(fetchedAt) && fetchedAt === lastAttemptAt) device.lastReportAt = fetchedAt;
  } else {
    device.lastReportAt = receivedAt;
  }
}

/** Bad optional metadata cannot invalidate an otherwise usable legacy device. */
export function readProvenance(raw: unknown, state: Device["state"]): Device["stateProvenance"] {
  if (typeof raw !== "string") return undefined;
  try {
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const result: Record<string, StateProvenance> = Object.create(null);
    for (const [key, entry] of Object.entries(parsed as Record<string, StateProvenance>)) {
      if (!Object.hasOwn(state, key) || !entry || !isTimestamp(entry.receivedAt)) continue;
      const { origin, receivedAt, sourceAt } = entry;
      if (!["mqtt", "retained", "connector", "derived", "optimistic"].includes(origin)) continue;
      result[key] = { origin, receivedAt, ...(isTimestamp(sourceAt) && { sourceAt }) };
    }
    return result;
  } catch {
    return undefined;
  }
}
