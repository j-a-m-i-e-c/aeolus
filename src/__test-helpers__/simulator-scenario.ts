import { pino } from "pino";
import { onTestFinished } from "vitest";
import { SimulatorDeviceRegistry } from "../simulator/device-registry.js";
import { FaultController } from "../simulator/fault-controller.js";
import type { SimulatedState, SimulatorScenario } from "../simulator/types.js";

/** Exercise scenario models with real state controllers and no broker connection. */
export function bindSimulatorScenario(scenario: SimulatorScenario, maxDelayMs = 0) {
  const logger = pino({ enabled: false });
  const devices = new SimulatorDeviceRegistry({ logger, maxDelayMs, publish: () => undefined });
  const faults = new FaultController({ logger, maxDelayMs });
  for (const device of scenario.devices) devices.register(device);
  onTestFinished(async () => {
    await scenario.dispose?.();
    await devices.dispose();
  });

  function fire(name: string) {
    return scenario.stimuli[name]({
      stimulus: {
        name, payload: {}, receivedAt: 1,
        meta: { eventId: "event-1", timestamp: 1, source: { kind: "automation" } },
      },
      devices, faults, logger,
    });
  }

  function command(key: string, topic: string, params: SimulatedState) {
    const model = devices.getModel(key);
    if (!model?.onCommand) throw new Error(`No command handler for ${key}`);
    return model.onCommand({ topic, params, rawPayload: {}, receivedAt: 0 });
  }

  return { devices, fire, command };
}
