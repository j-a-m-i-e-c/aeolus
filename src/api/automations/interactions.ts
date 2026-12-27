// Shared by direct state changes and dashboard fire requests. Resource guards
// run in the router. Only an admin may supply a whole trigger context.
import type { EventEmitter } from "node:events";
import type { AutomationEngine } from "../../automations/automation-engine.js";
import type { AutomationStateStore } from "../../automations/automation-state-store.js";
import { AUTOMATION_STATE_CHANGE, DEVICE_STATE_CHANGE } from "../../core/event-bus.js";
import type { EventContext, NormalizedEvent } from "../../core/types.js";
import logger from "../../logger.js";
import { BadRequestError, ForbiddenError, NotFoundError } from "../middleware/error-handler.js";
import { AUTOMATION_STATE_KEY_MAX_LENGTH } from "../schemas/automation.schemas.js";

interface Dependencies {
  engine: Pick<AutomationEngine, "getRule" | "fire">;
  stateStore?: Pick<AutomationStateStore, "set" | "delete" | "getAll">;
  bus: EventEmitter;
}

export function createAutomationInteractions({ engine, stateStore, bus }: Dependencies) {
  function setState(id: string, key: string, value: unknown) {
    if (!stateStore) throw new BadRequestError("State store not available");
    const changed = stateStore.set(id, key, value);
    if (changed) bus.emit(AUTOMATION_STATE_CHANGE, { ruleId: id, key, value });
    return changed;
  }

  function deleteState(id: string, key: string) {
    if (stateStore?.delete(id, key)) {
      bus.emit(AUTOMATION_STATE_CHANGE, { ruleId: id, key, deleted: true });
    }
  }

  function prepareFire(id: string, topic: string, body: Record<string, unknown>, isAdmin: boolean): EventContext {
    // Keep the interaction order. A state write happens before dispatch, even
    // if the engine later rejects the run. An unchanged value still fires.
    if (body.stateSet && typeof body.stateSet === "object") {
      const stateSet = body.stateSet as Record<string, unknown>;
      const key = stateSet.key;
      if (typeof key !== "string" || key.trim() === "") {
        throw new BadRequestError("stateSet.key is required and must be a string");
      }
      if (key.length > AUTOMATION_STATE_KEY_MAX_LENGTH) {
        throw new BadRequestError(
          `stateSet.key exceeds the ${AUTOMATION_STATE_KEY_MAX_LENGTH}-character limit`,
        );
      }
      if (!Object.hasOwn(stateSet, "value")) throw new BadRequestError("stateSet.value is required");
      const value = stateSet.value;
      setState(id, key, value);
      return {
        topic: `ui/${id}/state-set`, deviceId: `ui-${id}`, state: { key, value }, timestamp: Date.now(),
      };
    }

    const eventName = typeof body.eventName === "string" ? body.eventName.trim() : "";
    if (eventName) {
      // With a named event, a field called context is ordinary payload data.
      const { eventName: _discarded, ...state } = body;
      return { topic: `ui/${id}/${eventName}`, deviceId: `ui-${id}`, state, timestamp: Date.now() };
    }

    if (body.context && typeof body.context === "object") {
      if (!isAdmin) throw new ForbiddenError("Arbitrary automation fire context requires admin access");
      const context = body.context as Partial<EventContext>;
      if (typeof context.topic !== "string" || context.topic.trim() === "") {
        throw new BadRequestError("context.topic is required for an admin context override");
      }
      return { topic: context.topic, deviceId: `ui-${id}`, state: context.state ?? {}, timestamp: Date.now() };
    }

    if (!isAdmin) throw new ForbiddenError("Manual automation fire without a named UI event requires admin access");
    return { topic, deviceId: "manual-fire", state: body, timestamp: Date.now() };
  }

  async function fire(id: string, body: Record<string, unknown>, isAdmin: boolean) {
    const rule = engine.getRule(id);
    if (!rule) throw new NotFoundError(`Automation rule ${id} not found or not enabled`);
    const context = prepareFire(id, rule.topic, body, isAdmin);
    const result = await engine.fire(id, context);
    logger.info({ ruleId: id, ruleName: rule.name }, "Automation rule manually fired");
    return result;
  }

  function trigger(name: string, payload: unknown) {
    const firedAt = Date.now();
    const event: NormalizedEvent = {
      deviceId: "service-trigger",
      deviceType: "sensor",
      state: { triggerName: name, payload, firedAt },
      topic: `service/trigger/${name}`,
      timestamp: firedAt,
      integration: "service",
    };
    bus.emit(DEVICE_STATE_CHANGE, event);
    logger.info({ triggerName: name }, "API trigger fired");
  }

  return {
    fire, trigger, setState, deleteState,
    getState: (id: string) => stateStore ? stateStore.getAll(id) : {},
  };
}
