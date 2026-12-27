// src/api/routes/device.routes.property.test.ts
// Feature: unified-command-boundary — Property 6

import { describe, it, expect, beforeEach, vi } from "vitest";
import * as fc from "fast-check";
import express from "express";
import { createRouteServices, mockDeviceServices } from "../../__test-helpers__/route-services.js";
import { objectBody } from "../../__test-helpers__/route-request.js";
import { passThrough, passthroughGuard, permissiveResolver } from "../../__test-helpers__/route-permissions.js";
import request from "supertest";
import { createDeviceRoutes } from "./device.routes.js";
import { httpStatusForCommandResult } from "./command-status.js";
import { errorHandler } from "../middleware/error-handler.js";
import type { ActionResult, CommandLifecycleState } from "../../core/types.js";

// Mock logger — the route logs the outcome; we don't assert on it here.
vi.mock("../../logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// Pass-through auth so the property test focuses on route/result behavior.
vi.mock("../../auth/auth-middleware.js", () => ({
  authenticate: passThrough,
  requireAdmin: passThrough,
  requireTabPermission: passthroughGuard,
}));

const LIFECYCLE_STATES: CommandLifecycleState[] = [
  "REQUESTED",
  "DISPATCHED",
  "ACKNOWLEDGED",
  "OBSERVED",
  "FAILED",
  "TIMED_OUT",
  "STATE_MISMATCH",
];

/**
 * A valid action type — must contain at least one non-whitespace character to
 * pass the `validateAction` middleware (which rejects empty/whitespace-only types).
 */
const actionTypeArb: fc.Arbitrary<string> = fc
  .tuple(
    fc.stringOf(fc.char(), { maxLength: 10 }),
    fc.stringOf(
      fc.char().filter((c) => c.trim().length > 0),
      { minLength: 1, maxLength: 10 },
    ),
    fc.stringOf(fc.char(), { maxLength: 10 }),
  )
  .map(([a, b, c]) => `${a}${b}${c}`);

/**
 * A Command_Result as the CommandService would produce it: always a terminal
 * `lifecycleState`, and — when unsuccessful — a non-empty human-readable error.
 */
const commandResultArb: fc.Arbitrary<ActionResult> = fc
  .record({
    success: fc.boolean(),
    lifecycleState: fc.constantFrom(...LIFECYCLE_STATES),
    error: fc.string({ minLength: 1, maxLength: 60 }),
    data: fc.option(fc.dictionary(fc.string(), fc.string()), { nil: undefined }),
  })
  .map((r) => {
    // Successful results omit the error; failures always carry a non-empty one.
    if (r.success) {
      const { error: _drop, ...rest } = r;
      return rest;
    }
    return r;
  });

function buildApp() {
  const services = createRouteServices();
  const { registry, commands } = mockDeviceServices(services);
  registry.getById.mockReturnValue({
    id: "dev-1", name: "d", type: "light", state: {}, capabilities: [], integration: "hue", lastSeen: 1,
  });
  const app = express();
  app.use(express.json());
  app.use(
    "/api/devices",
    createDeviceRoutes(
      services.registry,
      services.commands,
      () => [],
      // Passthrough resource guard + permissive resolver: this property focuses
      // on the Command_Result contract, not resource authorization.
      passthroughGuard,
      permissiveResolver,
    ),
  );
  app.use(errorHandler);
  return { app, execute: commands.execute };
}

// The REST route returns the Command_Result truthfully as the body, with an
// expressive HTTP status derived purely from that result.
describe("REST route returns the Command_Result truthfully with an expressive status", () => {
  let app: express.Express;
  let execute: ReturnType<typeof buildApp>["execute"];

  beforeEach(() => {
    ({ app, execute } = buildApp());
  });

  it("responds with the mapped status and the unaltered Command_Result for any service outcome", async () => {
    await fc.assert(
      fc.asyncProperty(
        commandResultArb,
        actionTypeArb,
        async (result, actionType) => {
          execute.mockClear().mockResolvedValue(result);

          const res = await request(app)
            .post("/api/devices/dev-1/action")
            .send({ type: actionType, params: {} })
            .set("Content-Type", "application/json");

          const body = objectBody(res.body);
          // Status is the pure mapping of the outcome — success is always 200,
          // failures get an expressive 4xx/5xx (never a masked 200).
          expect(res.status).toBe(httpStatusForCommandResult(result));
          if (result.success) expect(res.status).toBe(200);
          // success is returned unaltered.
          expect(body.success).toBe(result.success);
          // lifecycleState is one of the defined values and preserved.
          expect(LIFECYCLE_STATES).toContain(body.lifecycleState);
          expect(body.lifecycleState).toBe(result.lifecycleState);
          // Failures carry a non-empty human-readable reason, unaltered.
          if (!result.success) {
            expect(typeof body.error).toBe("string");
            expect(body.error).not.toBe("");
            expect(body.error).toBe(result.error);
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it("submits the command to the CommandService normalized as device_action with a rest source", async () => {
    await fc.assert(
      fc.asyncProperty(
        commandResultArb,
        actionTypeArb,
        fc.dictionary(fc.string(), fc.string()),
        async (result, actionType, params) => {
          execute.mockClear().mockResolvedValue(result);

          await request(app)
            .post("/api/devices/dev-1/action")
            .send({ type: actionType, params })
            .set("Content-Type", "application/json");

          expect(execute).toHaveBeenCalledExactlyOnceWith(
            { type: "device_action", target: "dev-1", params: { actionType, ...params } },
            { kind: "rest", label: undefined },
          );
        },
      ),
      { numRuns: 200 },
    );
  });
});
