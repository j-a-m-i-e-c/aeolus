import type { Device } from "../../core/types.js";
import {
  ACK_TOPIC_BASE, ACK_TOPIC_FILTER, encodeCommandPayload, isAckTopic, resolveCommandTopic,
} from "../../mqtt/command-routing.js";

// Illustrative inputs for the REST device action. Never include live state or
// previous commands in the sample payloads.
const examples = [
  { action: "toggle", params: { actionType: "toggle" } },
  { action: "brightness", params: { actionType: "brightness", brightness: 50 } },
  { action: "command", params: { actionType: "command", payload: { on: true } } },
];

export function previewMqttCommand(device: Device, visible: Device[], actions: string[]) {
  const route = resolveCommandTopic(device);
  const ack = device.mqttCommandProfile?.acknowledgement;
  const reply = ack?.supported === true
    ? { correlationId: "<generated>", responseTopic: ack.responseTopic || `${ACK_TOPIC_BASE}/${device.id}` }
    : undefined;
  return {
    ...route,
    qos: device.mqttCommandProfile?.qos ?? 0,
    sharedWithVisibleDevice: visible.some((other) =>
      other.id !== device.id && other.integration === "mqtt"
      && resolveCommandTopic(other).commandTopic === route.commandTopic),
    examples: examples
      .filter(({ action }) => actions.includes(action))
      .map(({ action, params }) => ({ action, payload: encodeCommandPayload(params, reply) })),
    acknowledgement: reply ? {
      responseTopic: reply.responseTopic,
      filter: ACK_TOPIC_FILTER,
      matchesFilter: isAckTopic(reply.responseTopic, ACK_TOPIC_FILTER),
    } : null,
  };
}
