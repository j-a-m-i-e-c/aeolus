import { asRecord, asText } from "./primitives";

function utc(value: unknown): string | undefined {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) return;
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return;
  return date.toISOString().replace("T", " ").replace("Z", " UTC");
}

/** Stage order describes the lifecycle. Receipt order comes only from the tracker. */
export function evidenceTiming(transitions: unknown) {
  if (!Array.isArray(transitions)) return;
  const lines: string[] = [];
  let early = false;
  for (const item of transitions) {
    const transition = asRecord(item);
    if (!transition) continue;
    const state = asText(transition.toState);
    const details = asRecord(transition.details);
    if (state === "DISPATCHED") {
      const recorded = utc(transition.timestamp);
      if (details?.dispatchInferred === true) lines.push("Dispatch inferred from a reply.");
      lines.push(recorded ? `Dispatch recorded at ${recorded}.` : "Dispatch record time unknown.");
      continue;
    }
    const received = utc(details?.evidenceReceivedAt);
    const label = state === "ACKNOWLEDGED" ? "Acknowledgement"
      : state === "OBSERVED" || state === "STATE_MISMATCH" ? "Reading"
      : state === "FAILED" && received ? "Evidence" : undefined;
    if (!label) continue;
    if (!received) {
      lines.push(`${label} receipt time unknown.`);
      continue;
    }
    const phase = details?.dispatchPhaseAtReceipt;
    if (phase === "pending") early = true;
    const order = phase === "pending" ? "while Aeolus was awaiting the dispatch result"
      : phase === "completed" ? "after Aeolus processed a successful dispatch result"
      : "dispatch order unknown";
    lines.push(`${label} received at ${received}, ${order}.`);
  }
  if (lines.length > 0) return { early, lines };
}
