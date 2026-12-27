import { expect, it, vi } from "vitest";
import { AUTOMATION_EVENT, eventBus } from "../core/event-bus.js";
import { newEventMetadata } from "../core/event-metadata.js";
import { AUTOMATION_EVENT_SCHEMA, type AutomationEventEnvelopeV1 } from "../automations/automation-event-service.js";
import { config } from "../config.js";
import * as runtime from "../bootstrap/automation-runtime.js";
import { isolateServer, requestEventProducers } from "../__test-helpers__/server-lifecycle.js";
import * as secrets from "../secrets/startup.js";
import * as access from "../access/service.js";
import { CommandHistoryStore } from "../automations/command-history-store.js";
import { ConnectorManager } from "../connectors/connector-manager.js";
import * as subscriptions from "../event-subscriptions/re-evaluation.js";
import * as rules from "../automations/stored-rule-registration.js";
import { TrustedEventDispatcher } from "../automations/trusted-event-dispatcher.js";

it("settles access, interrupted commands and local subscriptions before admitting new work", async () => {
  const { start, connect, listen } = isolateServer();
  config.publicDemo = { ...config.publicDemo, enabled: false };
  const createRuntime = vi.spyOn(runtime, "createAutomationRuntime");
  const open = vi.spyOn(secrets, "startSecrets");
  const verify = vi.spyOn(access, "startMachineAccess");
  const install = vi.spyOn(access, "installMachineAccess");
  const interrupted = vi.spyOn(CommandHistoryStore.prototype, "reconcileInterrupted");
  const bindHandlers = vi.spyOn(ConnectorManager.prototype, "setRegistries");
  const bindBroker = vi.spyOn(ConnectorManager.prototype, "setMqttService");
  const restore = vi.spyOn(ConnectorManager.prototype, "restoreFromStore");
  const reconcile = vi.spyOn(subscriptions, "reconcileEventSubscriptions");
  const load = vi.spyOn(rules, "loadUiRules");
  const enable = vi.spyOn(TrustedEventDispatcher.prototype, "enable");

  const dispatch = vi.spyOn(TrustedEventDispatcher.prototype, "dispatch");
  const { port } = await start();

  // The startup calls themselves run against the disposable installation.
  // The helper replaces the broker connection and uses a loopback HTTP port.
  const order = [open, verify, install, interrupted, bindHandlers, bindBroker, restore, createRuntime, reconcile, load, enable, connect, listen];
  for (const [i, step] of order.entries()) {
    expect(step).toHaveBeenCalledOnce();
    if (i > 0) expect(order[i - 1]).toHaveBeenCalledBefore(step);
  }
  const result = createRuntime.mock.results[0];
  if (result.type !== "return") throw new Error("The runtime failed to start");
  const { engine, trustedEventDispatcher } = result.value;
  expect(load.mock.calls[0][0]).toBe(engine);
  expect(enable.mock.instances[0]).toBe(trustedEventDispatcher);
  expect(install.mock.calls[0][0]).toBe(verify.mock.results[0].value);
  expect(bindBroker.mock.calls[0][0]).toBe(connect.mock.instances[0]);
  expect(bindHandlers.mock.calls[0][0]).toBe(load.mock.calls[0][3]);
  expect(bindHandlers.mock.calls[0][1]).toBe(load.mock.calls[0][4]);

  // The engine consumes MQTT copies, but only a local emit may enter trusted dispatch.
  const envelope: AutomationEventEnvelopeV1 = {
    schema: AUTOMATION_EVENT_SCHEMA, name: "reading", payload: { level: 42 },
    meta: newEventMetadata({ kind: "automation", id: "tank" }, { ruleId: "tank", depth: 0 }),
  };
  expect(eventBus.emit(AUTOMATION_EVENT, { topic: "aeolus/events/tank/reading", envelope })).toBe(true);
  const response = await requestEventProducers(port);
  expect(dispatch).not.toHaveBeenCalled();
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ event: "reading", version: 1, producers: [] });
}, 15000);
