import type { Definition, Reading, SwitchAction } from "../connector-sdk/index.js";
import type { Device } from "../core/types.js";
import type { ConnectorModule } from "./connector.interface.js";
import { CAPABILITY_ACTION_MAP } from "./capability-action-map.js";

interface Target {
  actions: Set<SwitchAction>;
  send: (action: SwitchAction) => Promise<void>;
}

const switches = CAPABILITY_ACTION_MAP["on/off"];

/** Explicit opt-in only. No scanning, registration or transport here. */
export function adaptPollingConnector(definition: Definition): ConnectorModule {
  const { metadata } = definition;
  if (!metadata.id.trim() || metadata.id === "mqtt") throw new Error("Invalid SDK type");
  return {
    metadata: {
      ...metadata, supportedDeviceTypes: [...metadata.supportedDeviceTypes],
      multiInstance: true, requiresSetup: false,
    },
    configSchema: definition.fields.map(field => ({ ...field })),
    validateConfig: config => definition.validate(structuredClone(config)),
    createConnector(config, context) {
      const instanceId = context?.instanceId;
      if (!instanceId?.trim()) throw new Error("Missing SDK instance id");
      const prefix = ["sdk", metadata.id, instanceId].map(encodeURIComponent).join(":");
      const session = definition.create({ instanceId, config: structuredClone(config) });
      let targets = new Map<string, Target>();
      let pending: AbortController | undefined;
      let stopped = false;
      let disposed = false;

      function invalidate() {
        pending?.abort();
        targets.clear();
      }

      return {
        observationOnlyUpdates: true,
        connect() {
          if (stopped) throw new Error("Instance stopped");
          return session.connect();
        },
        getHealthStatus() {
          const { status, lastSeen } = session.health();
          return { status, lastSeen };
        },
        onConfigUpdate(next) {
          if (stopped) throw new Error("Instance stopped");
          invalidate();
          return session.update(structuredClone(next));
        },
        async discoverDevices(parent) {
          if (stopped) throw new Error("Instance stopped");
          pending?.abort();
          const controller = pending = new AbortController();
          const signal = parent ? AbortSignal.any([controller.signal, parent]) : controller.signal;
          try {
            signal.throwIfAborted();
            const readings = await session.discover(signal);
            signal.throwIfAborted();
            const seen = new Set<string>();
            const next = new Map<string, Target>();
            const devices = readings.map((reading: Reading): Device => {
              const { key, name, type, state, observedAt } = reading;
              if (!key.trim() || seen.has(key)) throw new Error("Invalid or duplicate device key");
              seen.add(key);
              if (!Number.isSafeInteger(observedAt) || observedAt <= 0) {
                throw new Error("Missing sample timestamp");
              }
              const id = prefix + ":" + encodeURIComponent(key);
              if (reading.access === "control") {
                const actions = new Set(reading.actions);
                if (!actions.size || typeof reading.execute !== "function" ||
                    [...actions].some(a => !switches.some(d => d.type === a))) {
                  throw new Error("Invalid switch catalogue");
                }
                next.set(id, { actions, send: reading.execute.bind(reading) });
              }
              return {
                id, name, type, state: structuredClone(state), lastSeen: observedAt,
                capabilities: next.has(id) ? ["on/off"] : [],
                integration: metadata.id, connectorInstanceId: instanceId,
              };
            });
            targets = next;
            return devices;
          } catch (error) {
            if (controller === pending) targets.clear();
            throw error;
          }
        },
        getActionCatalog(id) {
          const target = targets.get(id);
          return target ? structuredClone(switches.filter(d => target.actions.has(d.type as SwitchAction))) : [];
        },
        async execute({ deviceId, type, params }) {
          const target = targets.get(deviceId);
          const action = type as SwitchAction;
          if (!target?.actions.has(action)) throw new Error("Unsupported SDK action");
          if (!params || Array.isArray(params) || typeof params !== "object" || Object.keys(params).length) {
            throw new Error("Switch commands accept no parameters");
          }
          await target.send(action);
        },
        async disconnect() {
          if (stopped) return;
          stopped = true;
          invalidate();
          await session.disconnect();
        },
        async dispose() {
          if (disposed) return;
          disposed = stopped = true;
          invalidate();
          await session.dispose();
        },
      };
    },
  };
}
