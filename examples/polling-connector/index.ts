// Simulated transport only. The sole import is the SDK contract.
import type { Definition, SwitchAction } from "@aeolus/connector-sdk";

export function example(send?: (instanceId: string, action: SwitchAction) => Promise<void>): Definition {
  return {
    metadata: {
      id: "example", displayName: "Example", icon: "plug",
      description: "Simulated meter and plug", supportedDeviceTypes: ["sensor", "plug"],
    },
    fields: [
      { id: "name", label: "Plug name", required: true, type: "text" },
      { id: "token", label: "Token", required: true, type: "password" },
    ],
    validate({ name, token }) {
      return typeof name === "string" && name.trim() && typeof token === "string" && token.trim()
        ? [] : ["Provide a name and token"];
    },
    create({ instanceId, config }) {
      let name = String(config.name);
      let connected = false;
      let lastSeen = 0;
      return {
        async connect() { connected = true; },
        health: () => ({ status: connected ? "connected" : "disconnected", lastSeen }),
        update(next) { name = String(next.name); },
        async discover(signal) {
          signal.throwIfAborted();
          if (!connected) throw new Error("Disconnected");
          lastSeen = Date.now();
          return [
            {
              key: "meter", name: "Meter", type: "sensor", state: { watts: 0 },
              observedAt: lastSeen, access: "read",
            },
            {
              key: "plug:1", name, type: "plug", state: { on: false },
              observedAt: lastSeen,
              ...(send ? {
                access: "control" as const, actions: ["on", "off"] as const,
                execute: (action: SwitchAction) => send(instanceId, action),
              } : { access: "read" as const }),
            },
          ];
        },
        async disconnect() { connected = false; },
        async dispose() { connected = false; },
      };
    },
  };
}

// The private image has no transport, so both simulated devices are read-only.
export default example();
