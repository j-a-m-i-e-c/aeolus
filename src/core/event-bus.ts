// src/core/event-bus.ts — Internal pub/sub event bus

import { EventEmitter } from "node:events";

/** Event type constants */
export const DEVICE_STATE_CHANGE = "device:state-change" as const;
export const WS_STATE_CHANGE = "ws:state-change" as const;
/** Dashboard-only timeout change. No new device observation or automation trigger. */
export const WS_DEVICE_REPORTING_CHANGED = "ws:device-reporting-changed" as const;
export const MQTT_RAW_MESSAGE = "mqtt:raw-message" as const;
export const AUTOMATION_FIRED = "automation:fired" as const;
/** Emitted when an Automation_Execution reaches an outcome, carrying its result (Req 6.2). */
export const AUTOMATION_COMPLETED = "automation:completed" as const;
export const AUTOMATION_STATE_CHANGE = "automation:state-change" as const;
export const DATA_STORE_WRITE = "data-store:write" as const;
export const DATA_STORE_COLLECTION_DELETED = "data-store:collection-deleted" as const;
export const MQTT_CONNECTION_STATE = "mqtt:connection-state" as const;
export const AUTOMATION_EXECUTION_COMPLETE = "automation:execution-complete" as const;
export const AUTOMATION_RULE_REGISTERED = "automation:rule-registered" as const;
export const AUTOMATION_RULE_UNREGISTERED = "automation:rule-unregistered" as const;
export const MQTT_MESSAGE_PROCESSED = "mqtt:message-processed" as const;
export const CONNECTOR_POLL = "connector:poll" as const;
export const CONNECTOR_ERROR = "connector:error" as const;
export const DATA_STORE_QUERY = "data-store:query" as const;
export const WS_CLIENT_CONNECT = "ws:client-connect" as const;
export const WS_CLIENT_DISCONNECT = "ws:client-disconnect" as const;
export const WS_BROADCAST = "ws:broadcast" as const;
export const MQTT_MESSAGE_PUBLISHED = "mqtt:message-published" as const;
/** A domain event emitted by an automation over the reserved Aeolus event namespace (phase-1 Req 6). */
export const AUTOMATION_EVENT = "automation:event" as const;
/**
 * A durable Shared State value actually changed (ADR-0016).
 *
 * Internal only. This is NOT an Automation Event: it carries latest-value
 * semantics, it is safely coalescible per bucket/key, and it is never published
 * to MQTT under any namespace. It is emitted only when the stored JSON moved,
 * so an identical write produces nothing at all.
 */
export const SHARED_STATE_CHANGE = "shared-state:change" as const;
/** Emitted after a command lifecycle transition is durably recorded (phase-1 Req 7.5). */
export const COMMAND_LIFECYCLE_TRANSITION = "command:lifecycle-transition" as const;
/** A document-like configuration resource changed after a successful commit. */
export const CONFIGURATION_INVALIDATED = "configuration:invalidated" as const;

/** Typed event bus instance used across the application */
/** A dashboard account was deleted, demoted or had its password changed (H3b): end its live sockets. */
export const USER_AUTHORITY_REDUCED = "auth:authority-reduced" as const;
/** F3-E2-C3: one declared emit's outcome, `{ outcome }` (no ids: low-cardinality metrics). */
export const DECLARED_EVENT_OUTCOME = "events:declared-outcome" as const;
/** F3-E2-C3: one trusted dispatch outcome for one subscription, `{ outcome }`. */
export const EVENT_DISPATCH_OUTCOME = "events:dispatch-outcome" as const;
/** F3-E1: an oversized message on the event namespace was dropped before decoding. */
export const AUTOMATION_EVENT_INGEST_OVERSIZE = "events:ingest-oversize" as const;
/** F3-E2-C4: an emit's broker copy could not be published, `{ kind: "declared" | "legacy" }`. */
export const EVENT_BROKER_COPY_FAILED = "events:broker-copy-failed" as const;
export const eventBus = new EventEmitter();
