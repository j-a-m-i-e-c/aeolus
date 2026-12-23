import type { Device } from "../core/types.js";

export const ACK_TOPIC_BASE = "aeolus/acks";
export const ACK_TOPIC_FILTER = `${ACK_TOPIC_BASE}/#`;

/** Match the exact prefix used by acknowledgement ingestion. */
export function isAckTopic(topic: string, filter?: string): boolean {
  if (!filter) return false;
  return topic.startsWith(filter.endsWith("/#") ? filter.slice(0, -1) : filter);
}

/** Keep the existing last-segment replacement, even for a bare device topic. */
export function resolveCommandTopic(device: Device) {
  if (device.commandTopic != null) return { commandTopic: device.commandTopic, source: "device" };
  if (typeof device.state.commandTopic === "string") {
    return { commandTopic: device.state.commandTopic, source: "telemetry" };
  }
  const topic = device.topic ?? (typeof device.state.topic === "string" ? device.state.topic : undefined);
  return topic
    ? { commandTopic: topic.split("/").slice(0, -1).concat("set").join("/"), source: "state-topic" }
    : { commandTopic: `${device.id}/set`, source: "id" };
}

/** The same JSON envelope and raw string handling for dispatch and preview. */
export function encodeCommandPayload(
  params: Record<string, unknown>,
  correlation?: { correlationId: string; responseTopic: string },
): string {
  const { payload } = params;
  if (correlation) {
    const base = typeof payload === "object" && payload !== null ? payload : params;
    return JSON.stringify({
      ...base,
      correlationId: correlation.correlationId,
      responseTopic: correlation.responseTopic,
    });
  }
  if (payload === undefined) return JSON.stringify(params);
  return typeof payload === "string" ? payload : JSON.stringify(payload);
}
