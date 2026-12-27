import { expect, it, vi } from "vitest";
import { isolateServer } from "../__test-helpers__/server-lifecycle.js";
import * as secrets from "../secrets/startup.js";
import * as access from "../access/service.js";
import { CommandHistoryStore } from "../automations/command-history-store.js";
import { ConnectorManager } from "../connectors/connector-manager.js";
import * as subscriptions from "../event-subscriptions/re-evaluation.js";
import * as rules from "../automations/stored-rule-registration.js";
import { TrustedEventDispatcher } from "../automations/trusted-event-dispatcher.js";

it("settles access, interrupted commands and local subscriptions before admitting new work", async () => {
  const { start, connect, listen } = isolateServer();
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

  await start();

  // The startup calls themselves run against the disposable installation.
  // The helper replaces the broker connection and uses a loopback HTTP port.
  const order = [open, verify, install, interrupted, bindHandlers, bindBroker, restore, reconcile, load, enable, connect, listen];
  for (const [i, step] of order.entries()) {
    expect(step).toHaveBeenCalledOnce();
    if (i > 0) expect(order[i - 1]).toHaveBeenCalledBefore(step);
  }
  expect(install.mock.calls[0][0]).toBe(verify.mock.results[0].value);
  expect(bindBroker.mock.calls[0][0]).toBe(connect.mock.instances[0]);
  expect(bindHandlers.mock.calls[0][0]).toBe(load.mock.calls[0][3]);
  expect(bindHandlers.mock.calls[0][1]).toBe(load.mock.calls[0][4]);
}, 15000);
