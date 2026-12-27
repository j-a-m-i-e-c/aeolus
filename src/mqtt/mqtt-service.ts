// src/mqtt/mqtt-service.ts — MQTT broker connection and message ingestion

import mqtt, { type MqttClient, type IPublishPacket } from "mqtt";
import type { EventEmitter } from "node:events";
import { isAckTopic } from "./command-routing.js";
import { parseTopic } from "./topic-parser.js";
import { DEVICE_STATE_CHANGE, MQTT_RAW_MESSAGE, MQTT_CONNECTION_STATE, MQTT_MESSAGE_PROCESSED, MQTT_MESSAGE_PUBLISHED, AUTOMATION_EVENT, AUTOMATION_EVENT_INGEST_OVERSIZE } from "../core/event-bus.js";
import { RETAINED_REPLAY, type NormalizedEvent } from "../core/types.js";
import { newEventMetadata } from "../core/event-metadata.js";
import { MAX_ENVELOPE_BYTES, parseAutomationEventEnvelope } from "../automations/automation-event-service.js";
import type { AckMessage } from "../automations/pending-command-tracker.js";
import type { DeviceRegistry } from "../core/device-registry.js";
import logger from "../logger.js";

export type MqttConnectionState = "disconnected" | "connecting" | "connected" | "waiting_retry";

/**
 * Strip any userinfo (`user[:password]@`) from a broker URL so credentials
 * embedded in the URL (e.g. `mqtt://user:pass@host:1883`) never reach logs.
 * The scheme, host, port and path are preserved. A URL without userinfo, or a
 * non-URL string, is returned with only the userinfo segment removed (a no-op
 * when there is none).
 */
export function redactBrokerUrl(url: string): string {
  return url.replace(/^([a-zA-Z][a-zA-Z0-9+.-]*:\/\/)[^/@]*@/, "$1***@");
}

/**
 * Sink for correlated command replies and observation state.
 *
 * Implemented by {@link PendingCommandTracker}; injected at composition so
 * MqttService has no hard dependency on the CommandService (mirrors
 * ActionRouter.setMqttService()).
 */
export interface AckRouter {
  route(message: AckMessage): void;
  observeState(deviceId: string, state: Record<string, unknown>): void;
}

export interface MqttServiceConfig {
  brokerUrl: string;
  topics: string[];
  baseRetryDelayMs: number;
  maxBackoffMs: number;
  /**
   * Response-topic space Aeolus subscribes to for device acknowledgements
   * (e.g. "aeolus/acks/#"). Messages on this space are routed to the
   * PendingCommandTracker rather than emitted as ordinary device state.
   */
  ackTopicFilter?: string;
  /** Topic leaf names that are raw-visible but excluded from device discovery. */
  discoveryIgnoredTopicSuffixes?: string[];
  /**
   * Reserved Automation Event topic space Aeolus subscribes to (e.g.
   * "aeolus/events/#"). Messages here are parsed as versioned automation-event
   * envelopes and emitted as AUTOMATION_EVENT — never treated as device state
   * and never passed through device discovery (phase-1 Req 6.7, 6.9).
   */
  automationEventTopicFilter?: string;
}

/** Optional collaborators injected at construction time. */
export interface MqttServiceDeps {
  /** Device registry for collision-safe ID resolution and command-topic observability. */
  deviceRegistry?: DeviceRegistry;
  /** Sink for correlated command replies and observation state. */
  ackRouter?: AckRouter;
}

/**
 * Resolve the correlation id for an incoming response-topic message.
 *
 * Precedence (Req 10.5–10.8): the MQTT 5 Correlation Data property wins when
 * present; otherwise the payload `correlationId` field is used; when neither is
 * present, returns `undefined` and the message matches no pending command.
 * Exported as a pure helper for property testing.
 */
export function resolveCorrelationId(
  correlationData?: Buffer | Uint8Array,
  payloadCorrelationId?: string,
): string | undefined {
  if (correlationData !== undefined && correlationData.length > 0) {
    return Buffer.from(correlationData).toString("utf8");
  }
  if (payloadCorrelationId !== undefined && payloadCorrelationId !== "") {
    return payloadCorrelationId;
  }
  return undefined;
}

const DEFAULT_CONFIG: Partial<MqttServiceConfig> = {
  baseRetryDelayMs: 1000,
  maxBackoffMs: 30000,
};

/**
 * Compute exponential backoff delay for a given attempt.
 * Returns min(baseDelayMs × 2^(attempt-1), maxDelayMs).
 * Exported for testing.
 */
export function computeRetryDelay(attempt: number, baseDelayMs: number, maxDelayMs: number): number {
  return Math.min(baseDelayMs * Math.pow(2, attempt - 1), maxDelayMs);
}

export class MqttService {
  private client: MqttClient | null = null;
  private config: MqttServiceConfig;
  private eventBus: EventEmitter;
  private connectionState: MqttConnectionState = "disconnected";
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  // All retries belong to one session. Once replaced, its callbacks must
  // never be able to revive the old connection or subscribe the new one.
  private session = new AbortController();
  private credentials: { username?: string; password?: string } | null = null;
  private ackRouter?: AckRouter;
  private deviceRegistry?: DeviceRegistry;
  /** Oversized messages dropped on the Automation Event namespace (F3-T7). */
  private oversizeEventsDropped = 0;
  private lastOversizeWarning = 0;

  /** How many oversized Automation Event messages have been dropped before parsing. */
  get droppedOversizeEvents(): number {
    return this.oversizeEventsDropped;
  }

  /**
   * Inject or replace the sink for correlated command replies / observation
   * state. Prefer passing via {@link MqttServiceDeps} at construction; this
   * setter remains for test ergonomics where the router is configured per-case.
   */
  setAckRouter(ackRouter: AckRouter): void {
    this.ackRouter = ackRouter;
  }

  /**
   * Inject or replace the device registry for collision-safe ID resolution and
   * command-topic observability. Prefer passing via {@link MqttServiceDeps} at
   * construction; this setter remains for test ergonomics.
   */
  setDeviceRegistry(registry: DeviceRegistry): void {
    this.deviceRegistry = registry;
  }

  constructor(
    config: Partial<MqttServiceConfig> & Pick<MqttServiceConfig, "brokerUrl" | "topics">,
    eventBus: EventEmitter,
    deps?: MqttServiceDeps,
  ) {
    this.config = { ...DEFAULT_CONFIG, ...config } as MqttServiceConfig;
    this.eventBus = eventBus;
    this.deviceRegistry = deps?.deviceRegistry;
    this.ackRouter = deps?.ackRouter;
  }

  private cancelSession(): void {
    this.session.abort(new Error("MQTT connection attempt cancelled"));
    if (this.reconnectTimer) clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
  }

  private beginSession({ forceClose = true } = {}): AbortSignal {
    this.cancelSession();
    if (forceClose) {
      this.client?.end(true);
      this.client = null;
    }
    this.session = new AbortController();
    this.reconnectAttempt = 0;
    return this.session.signal;
  }

  async connect(): Promise<void> {
    await this.attemptConnection(this.beginSession());
  }

  /**
   * Startup connect that never leaves the broker permanently down. Attempts one
   * connection; on success the disconnect handler owns future reconnection, on
   * failure it enters the same exponential-backoff reconnection loop in the
   * background (indefinite retries) and resolves — so application startup is
   * never blocked or aborted by an unavailable broker (e.g. a boot race where
   * the backend starts before Mosquitto is ready). Unlike {@link connect}, an
   * initial failure does not reject.
   */
  async connectWithRetry(): Promise<void> {
    const signal = this.beginSession();
    try {
      await this.attemptConnection(signal);
    } catch (err) {
      if (signal.aborted) return;
      logger.warn(
        { error: (err as Error).message, broker: redactBrokerUrl(this.config.brokerUrl) },
        "Initial MQTT connection failed — scheduling background reconnection",
      );
      this.startReconnectionLoop(signal);
    }
  }

  private attemptConnection(signal: AbortSignal): Promise<void> {
    this.setConnectionState("connecting");
    // State listeners run synchronously and may stop or replace this session.
    signal.throwIfAborted();

    return new Promise<void>((resolve, reject) => {
      const connectOptions: mqtt.IClientOptions = {
        reconnectPeriod: 0, // We handle reconnection ourselves
        protocolVersion: 5, // MQTT 5.0 — enables message expiry, user properties, etc.
      };

      if (this.credentials) {
        connectOptions.username = this.credentials.username;
        connectOptions.password = this.credentials.password;
      }

      const client = mqtt.connect(this.config.brokerUrl, connectOptions);
      this.client = client;

      const onConnect = () => {
        cleanup();
        this.reconnectAttempt = 0;
        this.setConnectionState("connected");
        if (signal.aborted) {
          reject(signal.reason);
          return;
        }
        this.subscribeToTopics();
        this.setupMessageHandler(client, signal);
        this.setupDisconnectHandler(client, signal);
        logger.info(
          { broker: redactBrokerUrl(this.config.brokerUrl), topics: this.config.topics },
          "Connected to MQTT broker"
        );
        resolve();
      };

      const onError = (err: Error) => {
        cleanup();
        client.end(true);
        if (this.client === client) {
          this.client = null;
          this.setConnectionState("disconnected");
        }
        reject(err);
      };

      // A broker can close before CONNACK without emitting an error.
      // Until connect succeeds the normal disconnect listener is absent.
      const onClose = () => onError(new Error("MQTT connection closed before acknowledgement"));
      const onCancel = () => {
        cleanup();
        reject(signal.reason);
      };
      const cleanup = () => {
        signal.removeEventListener("abort", onCancel);
        client.removeListener("connect", onConnect);
        client.removeListener("error", onError);
        client.removeListener("close", onClose);
      };

      signal.addEventListener("abort", onCancel, { once: true });
      client.on("connect", onConnect);
      client.on("error", onError);
      client.on("close", onClose);
    });
  }

  private startReconnectionLoop(signal: AbortSignal): void {
    if (signal.aborted) return;

    this.reconnectAttempt++;
    const delay = computeRetryDelay(
      this.reconnectAttempt,
      this.config.baseRetryDelayMs,
      this.config.maxBackoffMs
    );

    // Arm the retry before synchronous listeners run. A stop can clear it,
    // and a failed observer cannot leave a live session without a timer.
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      if (signal.aborted) return;
      void this.retryConnection(signal).catch((err) => {
        logger.error({ err }, "Unexpected MQTT retry failure");
      });
    }, delay);
    this.setConnectionState("waiting_retry");
    if (signal.aborted) return;
    logger.warn(
      { attempt: this.reconnectAttempt, delayMs: delay },
      `MQTT reconnection attempt ${this.reconnectAttempt} scheduled in ${delay}ms`
    );
  }

  private async retryConnection(signal: AbortSignal): Promise<void> {
    try {
      await this.attemptConnection(signal);
    } catch (err) {
      if (signal.aborted) return;
      logger.error(
        { attempt: this.reconnectAttempt, error: (err as Error).message },
        `MQTT reconnection attempt ${this.reconnectAttempt} failed`
      );
      this.startReconnectionLoop(signal);
      return;
    }
    if (signal.aborted) return;
    logger.info(
      { attempt: this.reconnectAttempt, broker: redactBrokerUrl(this.config.brokerUrl) },
      "MQTT reconnection successful"
    );
  }

  private subscribeToTopics(): void {
    if (!this.client) return;
    const topics = [...this.config.topics];
    // Also subscribe to the acknowledgement response-topic space when configured.
    if (this.config.ackTopicFilter && !topics.includes(this.config.ackTopicFilter)) {
      topics.push(this.config.ackTopicFilter);
    }
    // And the reserved Automation Event namespace when configured.
    if (this.config.automationEventTopicFilter && !topics.includes(this.config.automationEventTopicFilter)) {
      topics.push(this.config.automationEventTopicFilter);
    }
    for (const topic of topics) {
      this.client.subscribe(topic, (err) => {
        if (err) {
          logger.error({ topic, error: err.message }, "Failed to subscribe to topic");
        } else {
          logger.debug({ topic }, "Subscribed to MQTT topic");
        }
      });
    }
  }

  private setupMessageHandler(client: MqttClient, signal: AbortSignal): void {
    client.on("message", (topic: string, payload: Buffer, packet: IPublishPacket) => {
      if (signal.aborted || client !== this.client) return;
      logger.debug({ topic, payloadLength: payload.length }, "MQTT message received");
      this.handleMessage(topic, payload, packet);
    });
  }

  private setupDisconnectHandler(client: MqttClient, signal: AbortSignal): void {
    client.on("close", () => {
      if (!signal.aborted && this.client === client && this.connectionState === "connected") {
        logger.warn("MQTT connection lost, entering reconnection loop");
        this.setConnectionState("disconnected");
        this.startReconnectionLoop(signal);
      }
    });
  }

  private handleMessage(topic: string, payload: Buffer, packet?: IPublishPacket): void {
    const start = Date.now();
    // F3-T7: an Automation Event is at most MAX_ENVELOPE_BYTES. Anything larger on the
    // reserved namespace is dropped before the Buffer is decoded or parsed, so a broker
    // client cannot make the backend parse an arbitrarily large message.
    if (payload.length > MAX_ENVELOPE_BYTES && this.isAutomationEventTopic(topic)) {
      this.oversizeEventsDropped += 1;
      this.eventBus.emit(AUTOMATION_EVENT_INGEST_OVERSIZE, { bytes: payload.length });
      const now = Date.now();
      if (now - this.lastOversizeWarning >= 60_000) {
        this.lastOversizeWarning = now;
        logger.warn({ topic, bytes: payload.length, limit: MAX_ENVELOPE_BYTES, droppedSoFar: this.oversizeEventsDropped }, "Oversized automation event dropped before parsing");
      }
      this.eventBus.emit(MQTT_MESSAGE_PROCESSED, { topic, durationMs: Date.now() - start });
      return;
    }
    const raw = payload.toString();

    // Emit raw message for MQTT inspector
    this.eventBus.emit(MQTT_RAW_MESSAGE, { topic, payload: raw, timestamp: Date.now() });

    // Acknowledgement response-topic messages are routed to the tracker rather
    // than treated as ordinary device state (Req 10.5–10.8).
    if (this.isAckTopic(topic)) {
      this.handleAckMessage(topic, raw, packet);
      const ackDurationMs = Date.now() - start;
      this.eventBus.emit(MQTT_MESSAGE_PROCESSED, { topic, durationMs: ackDurationMs });
      return;
    }

    // Automation Event namespace: parse the versioned envelope and emit
    // AUTOMATION_EVENT. These topics stay raw-visible (emitted above) but never
    // become device state or Device Registry entries (Req 6.7, 6.9).
    if (this.isAutomationEventTopic(topic)) {
      this.handleAutomationEvent(topic, raw);
      const eventDurationMs = Date.now() - start;
      this.eventBus.emit(MQTT_MESSAGE_PROCESSED, { topic, durationMs: eventDurationMs });
      return;
    }

    if (this.isIgnoredDiscoveryTopic(topic)) {
      logger.debug({ topic }, "MQTT control-plane topic excluded from device discovery");
      const ignoredDurationMs = Date.now() - start;
      this.eventBus.emit(MQTT_MESSAGE_PROCESSED, { topic, durationMs: ignoredDurationMs });
      return;
    }

    const parsed = parseTopic(topic);
    if (!parsed) {
      logger.warn({ topic }, "Received message on unparseable topic");
      return;
    }

    let state: Record<string, unknown>;

    try {
      const jsonValue = JSON.parse(raw);
      if (typeof jsonValue === "object" && jsonValue !== null && !Array.isArray(jsonValue)) {
        state = jsonValue;
      } else {
        state = { value: jsonValue };
      }
    } catch {
      // Not JSON — try as number or plain string
      const num = Number(raw);
      if (!isNaN(num) && raw.trim().length > 0) {
        state = { value: num };
      } else if (raw.trim().length > 0) {
        state = { value: raw.trim() };
      } else {
        logger.warn({ topic, payload: raw }, "Received empty or unparseable payload");
        return;
      }
    }

    const deviceId = this.deviceRegistry?.resolveMqttDeviceId(topic, parsed.deviceId) ?? parsed.deviceId;
    const event: NormalizedEvent = {
      deviceId,
      deviceType: parsed.deviceType,
      state,
      topic,
      timestamp: Date.now(),
      name: parsed.name,
      ...(packet?.retain && { [RETAINED_REPLAY]: true as const }),
      // Additive provenance envelope (phase-1 Req 5). Legacy MQTT state carries
      // no Aeolus envelope, so we originate a fresh inbound event identity.
      meta: newEventMetadata({ kind: "mqtt-device", id: deviceId }),
    };

    this.eventBus.emit(DEVICE_STATE_CHANGE, event);

    // Retained state can hydrate the dashboard, but may predate the command.
    if (!packet?.retain) this.ackRouter?.observeState(event.deviceId, state);

    // Emit processing complete event for MetricsService histogram
    const durationMs = Date.now() - start;
    this.eventBus.emit(MQTT_MESSAGE_PROCESSED, { topic, durationMs });
  }

  /** True when `topic` falls within the configured ack response-topic space. */
  private isAckTopic(topic: string): boolean {
    return isAckTopic(topic, this.config.ackTopicFilter);
  }

  /** True when `topic` falls within the reserved Automation Event namespace. */
  private isAutomationEventTopic(topic: string): boolean {
    const filter = this.config.automationEventTopicFilter;
    if (!filter) return false;
    const prefix = filter.endsWith("/#") ? filter.slice(0, -1) : filter;
    return topic === prefix || topic.startsWith(prefix);
  }

  /**
   * Parse an Automation Event envelope and emit AUTOMATION_EVENT. A malformed
   * envelope is logged and dropped: it never creates a device or triggers a rule
   * (Req 6.9, §8 invalid-envelope policy).
   */
  private handleAutomationEvent(topic: string, raw: string): void {
    const envelope = parseAutomationEventEnvelope(raw);
    if (!envelope) {
      logger.debug({ topic }, "Malformed automation event envelope ignored");
      return;
    }
    this.eventBus.emit(AUTOMATION_EVENT, { topic, envelope });
  }

  /** True when the final topic level is excluded from automatic discovery. */
  private isIgnoredDiscoveryTopic(topic: string): boolean {
    const leaf = topic.split("/").filter(Boolean).at(-1)?.toLowerCase();
    return leaf !== undefined && this.config.discoveryIgnoredTopicSuffixes
      ?.some((suffix) => suffix.toLowerCase() === leaf) === true;
  }

  /**
   * Parse a response-topic message into an {@link AckMessage} and route it to
   * the tracker. Resolves the correlation id from the MQTT 5 Correlation Data
   * property when present, else the payload `correlationId`. Messages with no
   * resolvable correlation id are dropped for correlation (Req 10.8).
   */
  private handleAckMessage(topic: string, raw: string, packet?: IPublishPacket): void {
    if (!this.ackRouter) return;

    let payloadObject: Record<string, unknown> = {};
    try {
      const parsed = JSON.parse(raw);
      if (typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)) {
        payloadObject = parsed as Record<string, unknown>;
      }
    } catch {
      // Non-JSON ack payload — no payload correlation id available.
    }

    const correlationData = packet?.properties?.correlationData as Buffer | undefined;
    const payloadCorrelationId =
      typeof payloadObject.correlationId === "string" ? payloadObject.correlationId : undefined;
    const correlationId = resolveCorrelationId(correlationData, payloadCorrelationId);

    if (!correlationId) {
      logger.debug({ topic }, "Ack message carried no resolvable correlation id — ignored");
      return;
    }

    // A settled observation is only present when the device explicitly supplies
    // a dedicated `state` object on the ack channel. A plain `{ success: true }`
    // ack carries NO observation: treating the whole ack body as observed state
    // would mismatch an observed-tier predicate before the real sensor reports.
    // Keep acknowledgement and failure handling independent of the freshness
    // of any state attached to the reply.
    const explicitObservation =
      !packet?.retain &&
      typeof payloadObject.state === "object" &&
      payloadObject.state !== null &&
      !Array.isArray(payloadObject.state)
        ? (payloadObject.state as Record<string, unknown>)
        : undefined;

    const message: AckMessage = {
      correlationId,
      ...(typeof payloadObject.success === "boolean" ? { success: payloadObject.success } : {}),
      ...(typeof payloadObject.error === "string" ? { error: payloadObject.error } : {}),
      ...(typeof payloadObject.status === "string" ? { status: payloadObject.status } : {}),
      // The full parsed body, so the tracker can read a device-configured
      // acknowledgement indicator field (e.g. `ackIndicatorField: "result"`).
      payload: payloadObject,
      ...(explicitObservation ? { state: explicitObservation } : {}),
    };
    this.ackRouter.route(message);
  }

  disconnect(): Promise<void> {
    this.cancelSession();
    return this.closeClient();
  }

  private closeClient(signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      if (!this.client) {
        this.setConnectionState("disconnected");
        resolve();
        return;
      }
      const client = this.client;
      // The original end callback may be waiting indefinitely for PUBACK.
      // A superseding session releases its caller without forcing that close.
      const cancel = () => reject(signal?.reason);
      signal?.addEventListener("abort", cancel, { once: true });
      client.end(false, () => {
        signal?.removeEventListener("abort", cancel);
        if (this.client !== client) {
          resolve();
          return;
        }
        this.client = null;
        this.setConnectionState("disconnected");
        logger.info("Disconnected from MQTT broker");
        resolve();
      });
    });
  }

  /**
   * Set the credentials used for the next {@link connect}, without reconnecting.
   * Used at startup so the initial connect authenticates in secured modes. Pass
   * null to connect anonymously (open mode).
   */
  setCredentials(credentials: { username?: string; password?: string } | null): void {
    this.credentials = credentials;
  }

  /** Update connection credentials and reconnect to the broker. Pass null to connect without auth (open mode). */
  async reconnectWithCredentials(credentials: { username?: string; password?: string } | null): Promise<void> {
    // Own the graceful close too. A later stop or reconnect must win even
    // when the previous client takes longer to drain than its replacement.
    const signal = this.beginSession({ forceClose: false });
    await this.closeClient(signal);
    signal.throwIfAborted();
    this.credentials = credentials;
    await this.attemptConnection(signal);
  }

  isConnected(): boolean {
    // MQTT.js rejects new publishes while a graceful close waits for acknowledgements.
    return this.connectionState === "connected" && this.client !== null && !this.client.disconnecting;
  }

  getConnectionState(): MqttConnectionState {
    return this.connectionState;
  }

  /**
   * Publish a message to the MQTT broker. Commands expire after 30 seconds by default.
   *
   * The optional MQTT 5 Correlation Data and Response Topic properties are set
   * only when provided, so existing callers (and callers passing only
   * `messageExpiryInterval`) are unaffected.
   */
  publish(
    topic: string,
    payload: string,
    options?: {
      messageExpiryInterval?: number;
      correlationData?: Buffer;
      responseTopic?: string;
      retain?: boolean;
      qos?: 0 | 1 | 2;
    },
  ): void {
    if (!this.client || !this.isConnected()) {
      throw new Error("MQTT client not connected");
    }
    const properties: mqtt.IClientPublishOptions["properties"] = {
      messageExpiryInterval: options?.messageExpiryInterval ?? 30,
    };
    if (options?.correlationData !== undefined) {
      properties.correlationData = options.correlationData;
    }
    if (options?.responseTopic !== undefined) {
      properties.responseTopic = options.responseTopic;
    }
    // QoS defaults to 0 (unchanged behaviour) unless a device command profile
    // configures otherwise (phase-1 Req 2.8).
    this.client.publish(topic, payload, { retain: options?.retain ?? false, qos: options?.qos ?? 0, properties }, (err) => {
      if (err) {
        logger.error({ topic, error: err.message }, "Failed to publish MQTT message");
      } else {
        logger.debug({ topic, payloadLength: payload.length }, "MQTT message published");
        this.eventBus.emit(MQTT_MESSAGE_PUBLISHED, { topic });
      }
    });

    // Best-effort observability signal for raw publishes targeting a device
    // command topic (Req 2.13). Never blocks or rejects the publish above.
    this.emitCommandTopicSignal(topic);
  }

  /**
   * Best-effort, non-blocking observability signal (Req 2.13).
   * When a device registry is available and the publish topic parses to a device
   * ID that exists in the registry, emit a debug log indicating an unverified
   * device command was published outside the CommandService boundary.
   *
   * This produces NO Command_Result and NO lifecycleState (Req 2.12).
   * A signal failure never affects the publish — the entire check is swallowed.
   */
  private emitCommandTopicSignal(topic: string): void {
    try {
      if (!this.deviceRegistry) return;
      const parsed = parseTopic(topic);
      if (!parsed) return;
      if (this.deviceRegistry.getById(parsed.deviceId)) {
        logger.debug(
          { topic },
          `Unverified device command published to ${topic}`,
        );
      }
    } catch {
      // Intentionally swallowed — signal failures must never affect the publish.
    }
  }

  private setConnectionState(state: MqttConnectionState): void {
    const previous = this.connectionState;
    this.connectionState = state;
    if (previous !== state) {
      this.eventBus.emit(MQTT_CONNECTION_STATE, { previous, current: state });
      logger.debug({ previous, current: state }, "MQTT connection state changed");
    }
  }
}
