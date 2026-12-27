// src/connectors/action-router.ts — Action dispatch and validation for connector devices

import { failureMessage } from "../core/failure-message.js";
import type { DeviceRegistry } from "../core/device-registry.js";
import type { Device, Action, ActionResult } from "../core/types.js";
import type { CapabilityDescriptor, AcknowledgementCapability } from "./connector.interface.js";
import { CAPABILITY_ACTION_MAP, MQTT_COMMAND_DESCRIPTOR } from "./capability-action-map.js";
import type { ConnectorRegistry } from "./connector-registry.js";
import { encodeCommandPayload, resolveCommandTopic } from "../mqtt/command-routing.js";
import type { MqttService } from "../mqtt/mqtt-service.js";
import type { ManagedInstance } from "./connector-manager.js";
import logger from "../logger.js";

function isOlderReading(inventory: number, current: number | undefined): boolean {
  // A connector may report zero when the time of observation is unknown.
  return current !== undefined && Number.isFinite(inventory) && Number.isFinite(current) && inventory > 0 && inventory < current;
}

/**
 * Routes device actions to the correct connector and performs pre-flight
 * validation against each device's resolved Action_Catalog.
 *
 * Split out from {@link ConnectorManager} so connection lifecycle (enable /
 * disable / poll / restore) and action dispatch evolve independently. The
 * router reads the live instance map owned by the manager — it never mutates
 * connector lifecycle state.
 */
export class ActionRouter {
  private mqttService?: MqttService;

  constructor(
    private readonly instances: Map<string, ManagedInstance>,
    private readonly deviceRegistry: DeviceRegistry,
    private readonly registry: ConnectorRegistry,
    private readonly emitDeviceEvent: (device: Device, optimisticFields?: string[]) => void,
  ) {}

  /**
   * Set the MqttService dependency for MQTT command publishing.
   * Must be called before executeAction() is used with MQTT devices.
   */
  setMqttService(mqttService: MqttService): void {
    this.mqttService = mqttService;
  }

  /**
   * Resolve the connector instance that owns a device.
   *
   * When the device records a `connectorInstanceId`, that exact instance is the
   * owner: if it is not currently enabled we return `undefined` rather than
   * falling through to a same-type sibling, so a command is never misrouted to
   * an instance that does not own the device. Only when a device carries no
   * ownership (MQTT devices, or connector devices discovered before ownership
   * existed) do we fall back to the first enabled instance of the matching type.
   */
  private resolveOwningInstance(device: Device): ManagedInstance | undefined {
    if (device.connectorInstanceId) {
      return this.instances.get(device.connectorInstanceId);
    }
    for (const instance of this.instances.values()) {
      if (instance.record.connectorType === device.integration) return instance;
    }
    return undefined;
  }

  private async refreshAfterRename(instance: ManagedInstance, stillCurrent: () => boolean): Promise<void> {
    const { signal } = instance.poll.abort;
    const watch = this.deviceRegistry.watchRegistrations();
    // Stop tracking on disable even if a third-party discovery never settles.
    signal.addEventListener("abort", watch.stop, { once: true });
    try {
      const discovered = await instance.connector.discoverDevices(signal);
      for (const device of discovered) {
        if (signal.aborted || !stillCurrent()) break;
        // Recheck for every entry. Event listeners can change the next device.
        if (watch.changed(device.id)) continue;
        const current = this.deviceRegistry.getById(device.id);
        if (current && this.resolveOwningInstance(current) !== instance) continue;
        // Filter before publishing. Undoing a stale registry write afterwards
        // would still let the event reach automations.
        if (current && isOlderReading(device.lastSeen, watch.observedAt(device.id))) continue;
        // Keep legacy registrations stable, including the rename target. A
        // newly discovered device must be attributed to the discovering owner.
        const connectorInstanceId = current ? current.connectorInstanceId : instance.record.id;
        this.emitDeviceEvent({ ...device, connectorInstanceId });
      }
    } catch {
      // Optional inventory refresh cannot undo a successful rename.
      logger.warn({ instanceId: instance.record.id }, "Re-discovery after rename failed");
    } finally {
      signal.removeEventListener("abort", watch.stop);
      watch.stop();
    }
  }

  /**
   * Route an action to the correct connector based on the device's integration field.
   *
   * Returns an ActionResult — never throws. All error paths are captured and
   * returned as ActionResult { success: false, error: ... }.
   *
   * Pre-flight validation is performed when an Action_Catalog is available:
   * - Device not found → ActionResult { success: false }
   * - Action type not in catalog → ActionResult { success: false }
   * - Params fail schema → ActionResult { success: false }
   * - MQTT device → publish to command topic
   * - Connector device → delegate to Connector.execute()
   *
   * Requirements: 1.2, 1.3, 1.4, 5.1–5.6, 6.1–6.7
   */
  async executeAction(
    deviceId: string,
    action: Action,
    correlation?: { correlationId: string; responseTopic: string },
  ): Promise<ActionResult> {
    // Task 5.2 — device-not-found guard
    const device = this.deviceRegistry.getById(deviceId);
    if (!device) {
      return { success: false, error: `Device '${deviceId}' not found`, failureKind: "not_found" };
    }

    const owner = this.resolveOwningInstance(device);
    // Check ownership before choosing a transport. An existing MQTT row
    // can also carry an owner after connector discovery with the same id.
    if (owner?.updating || owner?.paused) {
      return { success: false, failureKind: "transport", error: "Connector settings unavailable. Command not sent." };
    }
    if (owner?.closing) {
      return { success: false, failureKind: "transport", error: "Owning connector is closing. Command not sent." };
    }

    // Task 5.3 — pre-flight validation
    const catalog = this.resolveActionCatalog(device);
    if (catalog !== undefined) {
      const descriptor = catalog.find((d) => d.type === action.type);
      if (!descriptor) {
        const supported = catalog.map((d) => d.type).join(", ");
        return {
          success: false,
          error: `Device '${deviceId}': unsupported action '${action.type}'. Supported: ${supported || "(none)"}`,
          failureKind: "unsupported",
        };
      }
      // Param schema validation (basic required-field check)
      const paramError = this.validateParams(deviceId, action.type, descriptor, action.params);
      if (paramError) {
        return { success: false, error: paramError, failureKind: "invalid_params" };
      }
    }

    // Task 5.4 — MQTT command publishing path
    if (device.integration === "mqtt") {
      return this.executeMqttAction(device, action, correlation);
    }

    // Task 5.5 — connector execute with try/catch, dispatched to the owning instance
    if (owner) {
      {
        const instance = owner;
        try {
          if (instance.connector.observationOnlyUpdates) {
            if (action.deviceId !== deviceId) {
              return { success: false, error: "Mismatched device target", failureKind: "invalid_params" };
            }
            await instance.connector.execute(action);
            return { success: true };
          }
          const registration = this.deviceRegistry.getRegistration(deviceId);
          const record = instance.record;
          const stillCurrent = () => !instance.closing && instance.record === record && registration !== undefined &&
            registration === this.deviceRegistry.getRegistration(deviceId);
          const connectorResult = await instance.connector.execute(action);

          // connectorResult is void from the interface, but cast to unknown for data field
          const data = connectorResult as unknown;
          const result: ActionResult = {
            success: true,
            ...(data !== undefined && data !== null
              ? { data: data as Record<string, unknown> }
              : {}),
          };

          // Preserve the issued outcome without updating or removing a
          // re-registered device, even if it has the same connector and name.
          if (!stillCurrent()) return result;

          // Handle special action types that modify the device list
          if (action.type === "delete") {
            this.deviceRegistry.remove(deviceId);
            logger.info({ deviceId }, "Device removed from registry after delete action");
            return { success: true };
          }

          if (action.type === "rename") {
            await this.refreshAfterRename(instance, stillCurrent);
            return { success: true };
          }

          // Emit immediate synthetic event with optimistic state update
          const current = this.deviceRegistry.getById(deviceId);
          if (!current) return result;
          // Emit the full snapshot as before, but identify precisely what this
          // action wrote. A command can write the same value that was already there.
          const patch = action.type === "toggle" ? { on: !device.state.on } : action.params ?? {};

          this.emitDeviceEvent({
            ...current,
            state: { ...current.state, ...patch },
            lastSeen: Date.now(),
          }, Object.keys(patch));

          logger.debug(
            { deviceId, actionType: action.type, integration: device.integration },
            "Immediate state event emitted after action execution",
          );

          return result;
        } catch (err) {
          return { success: false, error: failureMessage(err, "Command execution failed"), failureKind: "execution" };
        }
      }
    }

    // No owning instance is currently enabled. Distinguish a device whose
    // specific owner is disabled from one with no matching connector at all,
    // so the failure never implies a same-type sibling could have handled it.
    if (device.connectorInstanceId) {
      return {
        success: false,
        error: `Owning connector instance '${device.connectorInstanceId}' for device '${deviceId}' is not enabled`,
        failureKind: "transport",
      };
    }
    return {
      success: false,
      error: `No enabled connector found for device '${deviceId}' (integration: '${device.integration}')`,
      failureKind: "transport",
    };
  }

  /**
   * Return the action catalog for a device.
   * Used by GET /api/devices/:id/actions.
   * Returns an empty array when no catalog is derivable.
   * Requirements: 3.1–3.4
   */
  getActionCatalog(deviceId: string): CapabilityDescriptor[] {
    const device = this.deviceRegistry.getById(deviceId);
    if (!device) return [];
    return this.resolveActionCatalog(device) ?? [];
  }

  /**
   * Derive the Action_Catalog for a device.
   * Checks connector instance getActionCatalog(), then module-level getActionCatalog(),
   * then falls back to CAPABILITY_ACTION_MAP. Returns undefined when no catalog is available.
   */
  private resolveActionCatalog(device: Device): CapabilityDescriptor[] | undefined {
    // Ask the owning instance first, then its module-level catalog.
    const owner = this.resolveOwningInstance(device);
    if (owner?.closing) return undefined;
    if (owner) {
      if (owner.connector.getActionCatalog) {
        const catalog = owner.connector.getActionCatalog(device.id);
        if (catalog !== undefined) return catalog;
      }
      const mod = this.registry.getModule(owner.record.connectorType);
      if (mod?.getActionCatalog) {
        const catalog = mod.getActionCatalog(device);
        if (catalog !== undefined) return catalog;
      }
    }

    // MQTT devices always get the MQTT command descriptor
    if (device.integration === "mqtt") {
      const capabilityDescriptors = device.capabilities.flatMap(
        (cap) => CAPABILITY_ACTION_MAP[cap] ?? [],
      );
      return [...capabilityDescriptors, MQTT_COMMAND_DESCRIPTOR];
    }

    // Fall back to CAPABILITY_ACTION_MAP if device has capabilities
    if (device.capabilities.length > 0) {
      const descriptors = device.capabilities.flatMap(
        (cap) => CAPABILITY_ACTION_MAP[cap] ?? [],
      );
      return descriptors.length > 0 ? descriptors : undefined;
    }

    return undefined;
  }

  /**
   * Validate action params against the descriptor's param schema.
   * Returns an error string if validation fails, or undefined if valid.
   * Requirements: 6.2, 6.7
   */
  private validateParams(
    deviceId: string,
    actionType: string,
    descriptor: CapabilityDescriptor,
    params: Record<string, unknown>,
  ): string | undefined {
    const schema = descriptor.params as Record<string, unknown>;
    if (!schema || Object.keys(schema).length === 0) return undefined;

    const required = schema.required as string[] | undefined;
    if (required) {
      for (const field of required) {
        if (params[field] === undefined || params[field] === null) {
          return `Device '${deviceId}' action '${actionType}': invalid param '${field}': required field missing`;
        }
        // Range validation from properties schema
        const properties = schema.properties as Record<string, Record<string, unknown>> | undefined;
        if (properties?.[field]) {
          const fieldSchema = properties[field];
          const value = params[field];
          if (typeof value === "number") {
            if (fieldSchema.minimum !== undefined && value < (fieldSchema.minimum as number)) {
              return `Device '${deviceId}' action '${actionType}': invalid param '${field}': value ${value} is below minimum ${fieldSchema.minimum}`;
            }
            if (fieldSchema.maximum !== undefined && value > (fieldSchema.maximum as number)) {
              return `Device '${deviceId}' action '${actionType}': invalid param '${field}': value ${value} exceeds maximum ${fieldSchema.maximum}`;
            }
          }
        }
      }
    }

    return undefined;
  }

  /**
   * Return the acknowledgement capability declared for a device by its
   * connector, or undefined when none is declared.
   * Requirements: 9.1, 9.2
   */
  getAcknowledgementCapability(deviceId: string): AcknowledgementCapability | undefined {
    const device = this.deviceRegistry.getById(deviceId);
    if (!device) return undefined;

    const owner = this.resolveOwningInstance(device);
    if (owner?.closing) return undefined;

    // Generic MQTT devices declare acknowledgement capability through their
    // persisted MQTT command profile rather than a connector instance (phase-1
    // Req 2.4). Translate it into the shared AcknowledgementCapability contract
    // so CommandService / PendingCommandTracker resolve the acknowledged tier
    // through the same path as connector devices — no MQTT-only special case.
    if (device.integration === "mqtt") {
      const ack = device.mqttCommandProfile?.acknowledgement;
      if (!ack || ack.supported !== true) return undefined;
      return {
        supported: true,
        ...(ack.responseTopic ? { responseTopic: ack.responseTopic } : {}),
        ...(ack.ackIndicatorField ? { ackIndicatorField: ack.ackIndicatorField } : {}),
        ...(ack.ackIndicatorValues ? { ackIndicatorValues: ack.ackIndicatorValues } : {}),
      };
    }

    return owner?.connector.getAcknowledgementCapability?.(deviceId);
  }

  /**
   * Execute an action on an MQTT device by publishing to its command topic.
   *
   * When a {@link CommandEnvelope} correlation is supplied, the correlation id
   * and response topic are set as MQTT 5 properties AND mirrored into the JSON
   * payload so firmware reading either mechanism can reply (Req 10.1).
   * Requirements: 5.1–5.6, 10.1
   */
  private executeMqttAction(
    device: Device,
    action: Action,
    correlation?: { correlationId: string; responseTopic: string },
  ): ActionResult {
    if (!this.mqttService || !this.mqttService.isConnected()) {
      return { success: false, error: "MQTT broker not connected", failureKind: "transport" };
    }

    const { commandTopic } = resolveCommandTopic(device);
    const payload = encodeCommandPayload(action.params, correlation);

    // Honour a device-configured MQTT QoS for the command publish; default
    // behaviour is unchanged when no profile QoS is set (phase-1 Req 2.8).
    const qos = device.mqttCommandProfile?.qos;

    try {
      if (correlation) {
        this.mqttService.publish(commandTopic, payload, {
          correlationData: Buffer.from(correlation.correlationId, "utf8"),
          responseTopic: correlation.responseTopic,
          ...(qos !== undefined ? { qos } : {}),
        });
      } else if (qos !== undefined) {
        this.mqttService.publish(commandTopic, payload, { qos });
      } else {
        this.mqttService.publish(commandTopic, payload);
      }
      return { success: true };
    } catch (err) {
      return { success: false, error: failureMessage(err, "Command execution failed"), failureKind: "execution" };
    }
  }
}
