// src/api/routes/connector.routes.test.ts — Unit tests for connector REST API routes

import { describe, it, expect, beforeEach, vi } from "vitest";
import express from "express";
import { createRouteServices } from "../../__test-helpers__/route-services.js";
import { passThrough } from "../../__test-helpers__/route-permissions.js";
import { request, objectBody, objectRows } from "../../__test-helpers__/route-request.js";
import { ConnectorConfigError } from "../../connectors/connector-config.js";
import { createConnectorRoutes } from "./connector.routes.js";
import { errorHandler } from "../middleware/error-handler.js";
import { ConnectorClosingError, ConnectorUpdateError } from "../../connectors/connector-manager.js";
import type { Connector, ConnectorModule, ConnectorInstanceInfo, ConnectorHealthStatus } from "../../connectors/connector.interface.js";

// Mock logger
vi.mock("../../logger.js", () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

// Mock auth middleware to pass through — these tests focus on connector route logic, not auth
vi.mock("../../auth/auth-middleware.js", () => ({
  authenticate: passThrough,
  requireAdmin: passThrough,
}));

function makeHealthStatus(overrides: Partial<ConnectorHealthStatus> = {}): ConnectorHealthStatus {
  return {
    status: "connected",
    lastSeen: Date.now(),
    ...overrides,
  };
}

function makeInstanceInfo(id: string, overrides: Partial<ConnectorInstanceInfo> = {}): ConnectorInstanceInfo {
  return {
    id,
    connectorType: "hue",
    displayName: "Philips Hue",
    icon: "lightbulb",
    config: { bridgeIp: "192.168.1.100", apiKey: "secret-key" },
    health: makeHealthStatus(),
    deviceCount: 3,
    enabled: true,
    ...overrides,
  };
}

function makeConnector(): Connector {
  return {
    connect: vi.fn(), disconnect: vi.fn(), dispose: vi.fn(),
    discoverDevices: vi.fn(), execute: vi.fn(), onConfigUpdate: vi.fn(),
    getHealthStatus: makeHealthStatus,
  };
}

function makeModule(id: string): ConnectorModule {
  return {
    metadata: {
      id,
      displayName: `Test ${id}`,
      icon: "plug",
      description: `Test connector ${id}`,
      supportedDeviceTypes: ["light"],
      requiresSetup: false,
    },
    configSchema: [
      { id: "host", label: "Host", type: "text", required: true },
      { id: "apiKey", label: "API Key", type: "password", required: true },
      { id: "timeout", label: "Timeout", type: "number", required: false, default: 5000 },
    ],
    createConnector: () => { throw new Error("This route should not construct a connector"); },
  };
}

describe("connector.routes", () => {
  let app: express.Express;
  let services: ReturnType<typeof createRouteServices>;

  beforeEach(() => {
    services = createRouteServices();
    const { manager, modules } = services;
    vi.spyOn(manager, "listEnabled").mockReturnValue([]);
    vi.spyOn(manager, "enable").mockResolvedValue("new-id-123");
    vi.spyOn(manager, "disable").mockResolvedValue(undefined);
    vi.spyOn(manager, "updateConfig").mockResolvedValue(undefined);
    vi.spyOn(manager, "getStatus").mockReturnValue(undefined);
    vi.spyOn(manager, "getSetupSteps").mockReturnValue([]);
    vi.spyOn(manager, "getConnectorInstance").mockReturnValue(undefined);
    vi.spyOn(manager, "executeSetupStep").mockResolvedValue({ success: true, message: "Done" });
    vi.spyOn(manager, "retry").mockResolvedValue(undefined);
    vi.spyOn(modules, "listAvailable").mockReturnValue([]);
    vi.spyOn(modules, "getModule").mockReturnValue(undefined);
    app = express();
    app.use(express.json());
    app.use("/api/connectors", createConnectorRoutes(manager, modules));
    app.use(errorHandler);
  });

  it.each([
    ["updateConfig", "PATCH", ""],
    ["retry", "POST", "/retry"],
    ["executeSetupStep", "POST", "/setup/pair"],
  ] as const)("reports a conflict when %s races a disable", async (method, verb, suffix) => {
    vi.mocked(services.manager[method]).mockRejectedValue(new ConnectorClosingError());
    const res = await request(app, verb, `/api/connectors/inst-1${suffix}`, {});
    expect(res.status).toBe(409);
    expect(res.body).toMatchObject({ error: expect.stringContaining("retry Disable") });
  });

  describe("GET /api/connectors/available", () => {
    it("should return empty array when no connectors discovered", async () => {
      const res = await request(app, "GET", "/api/connectors/available");
      expect(res.status).toBe(200);
      expect(res.body).toEqual([]);
    });

    it("should return discovered connector types with metadata and configSchema", async () => {
      const mod = makeModule("hue");
      vi.mocked(services.modules.listAvailable).mockReturnValue([
        { metadata: mod.metadata, configSchema: mod.configSchema },
      ]);

      const res = await request(app, "GET", "/api/connectors/available");
      expect(res.status).toBe(200);
      const body = objectRows(res.body);
      expect(body).toHaveLength(1);
      expect(objectBody(body[0].metadata).id).toBe("hue");
      expect(body[0].configSchema).toHaveLength(3);
    });
  });

  describe("GET /api/connectors", () => {
    it("should return empty array when no connectors enabled", async () => {
      const res = await request(app, "GET", "/api/connectors");
      expect(res.status).toBe(200);
      expect(res.body).toEqual([]);
    });

    it("should redact password fields in config", async () => {
      const mod = makeModule("hue");
      vi.mocked(services.modules.getModule).mockReturnValue(mod);
      vi.mocked(services.manager.listEnabled).mockReturnValue([
        makeInstanceInfo("inst-1", {
          connectorType: "hue",
          config: { host: "192.168.1.100", apiKey: "super-secret" },
        }),
      ]);

      const res = await request(app, "GET", "/api/connectors");
      expect(res.status).toBe(200);
      const body = objectRows(res.body);
      expect(body).toHaveLength(1);
      const config = objectBody(body[0].config);
      expect(config.host).toBe("192.168.1.100");
      expect(config.apiKey).toBe("********");
    });

    it("should not redact non-password fields", async () => {
      const mod = makeModule("kasa");
      // kasa module has no password fields
      mod.configSchema = [
        { id: "broadcastAddress", label: "Broadcast", type: "text", required: false },
      ];
      vi.mocked(services.modules.getModule).mockReturnValue(mod);
      vi.mocked(services.manager.listEnabled).mockReturnValue([
        makeInstanceInfo("inst-2", {
          connectorType: "kasa",
          config: { broadcastAddress: "255.255.255.255" },
        }),
      ]);

      const res = await request(app, "GET", "/api/connectors");
      const body = objectRows(res.body);
      expect(objectBody(body[0].config).broadcastAddress).toBe("255.255.255.255");
    });
  });

  describe("POST /api/connectors", () => {
    it("should return 404 when connector_type not in registry", async () => {
      const res = await request(app, "POST", "/api/connectors", {
        connector_type: "nonexistent",
        config: {},
      });
      expect(res.status).toBe(404);
    });

    it("should return 400 when required config fields are missing", async () => {
      const mod = makeModule("hue");
      vi.mocked(services.modules.getModule).mockReturnValue(mod);

      const res = await request(app, "POST", "/api/connectors", {
        connector_type: "hue",
        config: { timeout: 3000 },
      });
      expect(res.status).toBe(400);
      const body = objectBody(res.body);
      expect(body.error).toContain("host");
      expect(body.error).toContain("apiKey");
    });

    it("should enable connector when type exists and config is valid", async () => {
      const mod = makeModule("hue");
      vi.mocked(services.modules.getModule).mockReturnValue(mod);

      const res = await request(app, "POST", "/api/connectors", {
        connector_type: "hue",
        config: { host: "192.168.1.100", apiKey: "my-key" },
      });
      expect(res.status).toBe(200);
      const body = objectBody(res.body);
      expect(body.success).toBe(true);
      expect(body.id).toBe("new-id-123");
      expect(services.manager.enable).toHaveBeenCalledWith("hue", {
        host: "192.168.1.100",
        apiKey: "my-key",
      });
    });
  });

  describe("PATCH /api/connectors/:id", () => {
    it("should call updateConfig on the manager", async () => {
      const res = await request(app, "PATCH", "/api/connectors/inst-1", {
        config: { timeout: 10000 },
      });
      expect(res.status).toBe(200);
      expect(services.manager.updateConfig).toHaveBeenCalledWith("inst-1", { timeout: 10000 });
    });

    it.each([true, false])("reports whether the connector was paused after a failed save (%s)", async paused => {
      vi.mocked(services.manager.updateConfig).mockRejectedValueOnce(new ConnectorUpdateError(paused));
      const res = await request(app, "PATCH", "/api/connectors/inst-1", { config: { host: "changed" } });
      expect(res.status).toBe(500);
      expect(res.body).toEqual({ error: expect.stringContaining(paused ? "paused" : "previous settings") });
    });

    it("reports a refused config as 400 with its problems", async () => {
      vi.mocked(services.manager.updateConfig).mockRejectedValueOnce(new ConnectorConfigError(["apiKey: no secret is stored"]));
      const res = await request(app, "PATCH", "/api/connectors/inst-1", { config: { apiKey: "********" } });
      expect(res.status).toBe(400);
      expect(objectBody(res.body).error).toContain("apiKey: no secret is stored");
    });

    it("refuses a config that is not an object", async () => {
      const res = await request(app, "PATCH", "/api/connectors/inst-1", { config: ["x"] });
      expect(res.status).toBe(400);
      expect(services.manager.updateConfig).not.toHaveBeenCalled();
    });
  });

  describe("POST /api/connectors config errors", () => {
    it("reports a module's refusal as 400, and a non-object config too", async () => {
      vi.mocked(services.modules.getModule).mockReturnValue(makeModule("hue"));
      vi.mocked(services.manager.enable).mockRejectedValueOnce(new ConnectorConfigError(["baseUrl must use https or http"]));
      const res = await request(app, "POST", "/api/connectors", { connector_type: "hue", config: { host: "h", apiKey: "k" } });
      expect(res.status).toBe(400);
      expect(objectBody(res.body).error).toContain("baseUrl must use https or http");
      const bad = await request(app, "POST", "/api/connectors", { connector_type: "hue", config: "x" });
      expect(bad.status).toBe(400);
    });

    it("still reports other failures as server errors", async () => {
      vi.mocked(services.modules.getModule).mockReturnValue(makeModule("hue"));
      vi.mocked(services.manager.enable).mockRejectedValueOnce(new Error("disk full"));
      const res = await request(app, "POST", "/api/connectors", { connector_type: "hue", config: { host: "h", apiKey: "k" } });
      expect(res.status).toBe(500);
    });
  });

  describe("DELETE /api/connectors/:id", () => {
    it("should call disable on the manager", async () => {
      const res = await request(app, "DELETE", "/api/connectors/inst-1");
      expect(res.status).toBe(200);
      expect(services.manager.disable).toHaveBeenCalledWith("inst-1");
    });
  });

  describe("GET /api/connectors/:id/status", () => {
    it("should return 404 when instance not found", async () => {
      const res = await request(app, "GET", "/api/connectors/unknown/status");
      expect(res.status).toBe(404);
    });

    it("should return status when instance exists", async () => {
      const info = makeInstanceInfo("inst-1");
      vi.mocked(services.manager.getStatus).mockReturnValue(info);

      const res = await request(app, "GET", "/api/connectors/inst-1/status");
      expect(res.status).toBe(200);
      expect(objectBody(res.body).id).toBe("inst-1");
    });

    it("should redact password fields in the status config", async () => {
      const mod = makeModule("hue");
      vi.mocked(services.modules.getModule).mockReturnValue(mod);
      vi.mocked(services.manager.getStatus).mockReturnValue(
        makeInstanceInfo("inst-1", {
          connectorType: "hue",
          config: { host: "192.168.1.100", apiKey: "super-secret-bridge-key" },
        }),
      );

      const res = await request(app, "GET", "/api/connectors/inst-1/status");
      expect(res.status).toBe(200);
      const body = objectBody(res.body);
      const config = objectBody(body.config);
      expect(config.host).toBe("192.168.1.100");
      expect(config.apiKey).toBe("********");
      // The raw secret must never appear anywhere in the serialized payload.
      expect(JSON.stringify(body)).not.toContain("super-secret-bridge-key");
    });
  });

  describe("POST /api/connectors/:id/setup/:stepId", () => {
    it("should delegate to executeSetupStep", async () => {
      const res = await request(app, "POST", "/api/connectors/inst-1/setup/discover-bridges", {
        bridgeIp: "192.168.1.100",
      });
      expect(res.status).toBe(200);
      expect(objectBody(res.body).success).toBe(true);
      expect(services.manager.executeSetupStep).toHaveBeenCalledWith(
        "inst-1",
        "discover-bridges",
        { bridgeIp: "192.168.1.100" },
      );
    });
  });

  describe("POST /api/connectors/:id/retry", () => {
    it("should delegate to retry", async () => {
      const res = await request(app, "POST", "/api/connectors/inst-1/retry");
      expect(res.status).toBe(200);
      expect(services.manager.retry).toHaveBeenCalledWith("inst-1");
    });
  });

  describe("GET /api/connectors/:id/setup-steps", () => {
    it("should return 404 when instance not found", async () => {
      vi.mocked(services.manager.getStatus).mockReturnValue(undefined);
      const res = await request(app, "GET", "/api/connectors/unknown/setup-steps");
      expect(res.status).toBe(404);
    });

    it("should return setup steps when instance exists", async () => {
      vi.mocked(services.manager.getStatus).mockReturnValue(makeInstanceInfo("inst-1"));
      vi.mocked(services.manager.getSetupSteps).mockReturnValue([{ id: "step-1", title: "Configure", description: "Begin setup" }]);
      const res = await request(app, "GET", "/api/connectors/inst-1/setup-steps");
      expect(res.status).toBe(200);
      expect(objectRows(res.body)[0].id).toBe("step-1");
    });
  });

  describe("POST /api/connectors/:id/search-lights", () => {
    it("should return 404 when instance not found", async () => {
      vi.mocked(services.manager.getStatus).mockReturnValue(undefined);
      vi.mocked(services.manager.getConnectorInstance).mockReturnValue(undefined);
      const res = await request(app, "POST", "/api/connectors/unknown/search-lights");
      expect(res.status).toBe(404);
    });

    it("should return 400 when connector does not support light search", async () => {
      vi.mocked(services.manager.getStatus).mockReturnValue(makeInstanceInfo("inst-1"));
      vi.mocked(services.manager.getConnectorInstance).mockReturnValue(makeConnector());
      const res = await request(app, "POST", "/api/connectors/inst-1/search-lights");
      expect(res.status).toBe(400);
      expect(objectBody(res.body).error).toContain("does not support");
    });

    it("should call searchForNewLights and return result", async () => {
      vi.mocked(services.manager.getStatus).mockReturnValue(makeInstanceInfo("inst-1"));
      vi.mocked(services.manager.getConnectorInstance).mockReturnValue(Object.assign(makeConnector(), {
        searchForNewLights: vi.fn().mockResolvedValue({ active: true, startedAt: 1000, newLights: [] }),
      }));
      const res = await request(app, "POST", "/api/connectors/inst-1/search-lights");
      expect(res.status).toBe(200);
      expect(objectBody(res.body).active).toBe(true);
    });
  });

  describe("GET /api/connectors/:id/search-lights/status", () => {
    it("should return 404 when instance not found", async () => {
      vi.mocked(services.manager.getStatus).mockReturnValue(undefined);
      vi.mocked(services.manager.getConnectorInstance).mockReturnValue(undefined);
      const res = await request(app, "GET", "/api/connectors/unknown/search-lights/status");
      expect(res.status).toBe(404);
    });

    it("should return 400 when connector does not support getSearchStatus", async () => {
      vi.mocked(services.manager.getStatus).mockReturnValue(makeInstanceInfo("inst-1"));
      vi.mocked(services.manager.getConnectorInstance).mockReturnValue(makeConnector());
      const res = await request(app, "GET", "/api/connectors/inst-1/search-lights/status");
      expect(res.status).toBe(400);
      expect(objectBody(res.body).error).toContain("does not support");
    });

    it("should return search status when supported", async () => {
      vi.mocked(services.manager.getStatus).mockReturnValue(makeInstanceInfo("inst-1"));
      vi.mocked(services.manager.getConnectorInstance).mockReturnValue(Object.assign(makeConnector(), {
        getSearchStatus: vi.fn().mockReturnValue({ active: false, newLights: [{ id: "1", name: "New Light" }] }),
      }));
      const res = await request(app, "GET", "/api/connectors/inst-1/search-lights/status");
      expect(res.status).toBe(200);
      const body = objectBody(res.body);
      expect(body.active).toBe(false);
      expect(body.newLights).toHaveLength(1);
    });
  });
});
