import { expect, it, vi } from "vitest";
import { isolateServer, requestEventProducers } from "../__test-helpers__/server-lifecycle.js";
import * as routes from "../api/routes/event-subscription.routes.js";
import * as events from "../automations/automation-event-service.js";
import { TrustedEventDispatcher } from "../automations/trusted-event-dispatcher.js";
import { config } from "../config.js";

it("wires one local dispatcher to the event service and refuses subscription access in the public demo", async () => {
  const { start } = isolateServer();
  config.publicDemo = { ...config.publicDemo, enabled: true };
  const service = vi.spyOn(events, "AutomationEventService");
  const enable = vi.spyOn(TrustedEventDispatcher.prototype, "enable");
  const diagnostics = vi.spyOn(TrustedEventDispatcher.prototype, "diagnostics");
  const subscriptionRoutes = vi.spyOn(routes, "createEventSubscriptionRoutes");

  const { port } = await start();

  expect(service).toHaveBeenCalledOnce();
  expect(enable).toHaveBeenCalledOnce();
  expect(service.mock.calls[0][0].dispatcher).toBe(enable.mock.instances[0]);
  // The router only gets a diagnostic reader for that same instance.
  expect(subscriptionRoutes).toHaveBeenCalledOnce();
  const options = subscriptionRoutes.mock.calls[0][0];
  expect(Object.values(options)).not.toContain(enable.mock.instances[0]);
  expect(options.diagnostics?.("unseen")).toBeNull();
  expect(diagnostics).toHaveBeenCalledWith("unseen");
  expect(diagnostics.mock.instances[0]).toBe(enable.mock.instances[0]);

  const response = await requestEventProducers(port);
  expect(response.status).toBe(403);
  expect(await response.json()).toMatchObject({ error: "Event subscriptions are not available in the public demo" });
}, 15000);
