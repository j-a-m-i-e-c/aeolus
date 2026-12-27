import type { Device } from "../../store/device-store";

// Remote timestamps describe one observation. Its other state keys are
// transport diagnostics, including a lastKnown copy which can outlive access.
export function readingFields(device: Device) {
  return device.integration === "aeolus-remote" ? ["data"] : Object.keys(device.state);
}

export function duration(seconds: number) {
  if (seconds < 60) return seconds + "s";
  if (seconds < 3600) return Math.floor(seconds / 60) + "m";
  if (seconds < 86400) return Math.floor(seconds / 3600) + "h";
  return Math.floor(seconds / 86400) + "d";
}

function valid(time: number | undefined): time is number {
  return time !== undefined && Number.isSafeInteger(time) && time > 0;
}

// Never infer a field's age from lastSeen, lastReportAt or a sibling field.
// Keep the basis visible even when only the local receipt time is known.
export function readingAge(device: Device, field: string, now: number): { label: string; seconds?: number } {
  const { state, stateProvenance } = device;
  const remote = device.integration === "aeolus-remote";
  if (!Object.hasOwn(state, field) || state[field] == null || (remote && field !== "data")) {
    return { label: "Reading unavailable" };
  }
  if (!stateProvenance || !Object.hasOwn(stateProvenance, field)) return { label: "Age unknown" };
  const { origin, sourceAt, receivedAt } = stateProvenance[field];
  if (origin === "retained") return { label: "Retained MQTT replay · age unknown" };
  if (origin === "optimistic") return { label: "Command preview · unconfirmed" };
  if (origin === "derived") return { label: "Derived value · reading age unknown" };
  if ((origin !== "mqtt" && origin !== "connector") || !valid(receivedAt) || receivedAt > now) {
    return { label: "Age unknown" };
  }
  const elapsed = (time: number) => Math.floor((now - time) / 1000);
  const receipt = `${remote ? "Fetched" : "Received"} ${duration(elapsed(receivedAt))} ago`;
  if (sourceAt === undefined) return { label: `${receipt} · sample time unknown`, seconds: elapsed(receivedAt) };
  if (!valid(sourceAt) || sourceAt > receivedAt) return { label: `${receipt} · check source clock` };
  return { label: `Sampled ${duration(elapsed(sourceAt))} ago · ${receipt}`, seconds: elapsed(sourceAt) };
}
