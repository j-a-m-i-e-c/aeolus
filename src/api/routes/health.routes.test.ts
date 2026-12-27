// src/api/routes/health.routes.test.ts — Tests for health routes branches

import { describe, it, expect, beforeEach, vi } from "vitest";
import express from "express";
import { createRouteServices } from "../../__test-helpers__/route-services.js";
import { request, objectBody } from "../../__test-helpers__/route-request.js";
import { createHealthRoutes } from "./health.routes.js";

vi.mock("../../logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

describe("health.routes", () => {
  let services: ReturnType<typeof createRouteServices>;

  beforeEach(() => {
    services = createRouteServices();
  });

  it("returns 'connected' when mqtt is connected", async () => {
    vi.spyOn(services.mqtt, "isConnected").mockReturnValue(true);
    vi.spyOn(services.registry, "size", "get").mockReturnValue(5);
    vi.spyOn(services.engine, "ruleCount", "get").mockReturnValue(3);
    const app = express();
    app.use("/api/health", createHealthRoutes(
      services.mqtt, services.registry, services.engine,
      Date.now() - 10000,
    ));

    const res = await request(app, "GET", "/api/health");
    expect(res.status).toBe(200);
    const body = objectBody(res.body);
    expect(body.mqtt).toBe("connected");
    expect(body.deviceCount).toBe(5);
    expect(body.ruleCount).toBe(3);
    expect(body.uptime).toBeGreaterThanOrEqual(0);
  });

  it("returns 'disconnected' when mqtt is not connected", async () => {
    const app = express();
    app.use("/api/health", createHealthRoutes(
      services.mqtt, services.registry, services.engine,
      Date.now(),
    ));

    const res = await request(app, "GET", "/api/health");
    expect(res.status).toBe(200);
    expect(objectBody(res.body).mqtt).toBe("disconnected");
    expect(res.body).not.toHaveProperty("e2e");
  });

  it("reports the E2E marker only when the installation is configured as disposable", async () => {
    vi.spyOn(services.mqtt, "isConnected").mockReturnValue(true);
    const app = express();
    app.use("/api/health", createHealthRoutes(
      services.mqtt, services.registry, services.engine,
      Date.now(),
      { e2eDisposable: true },
    ));
    const res = await request(app, "GET", "/api/health?e2e=false");
    expect(objectBody(res.body).e2e).toBe(true);

    const plain = express();
    plain.use("/api/health", createHealthRoutes(
      services.mqtt, services.registry, services.engine,
      Date.now(),
      { e2eDisposable: false },
    ));
    // The marker cannot be requested: a query string does not add it.
    expect((await request(plain, "GET", "/api/health?e2e=true")).body).not.toHaveProperty("e2e");
  });
});
