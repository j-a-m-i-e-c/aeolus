// Exercise real authentication and admin checks for device reporting settings
// and destructive history routes, even when the user's group has device write access.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import express from "express";
import { createRouteServices, mockDeviceServices } from "../../__test-helpers__/route-services.js";
import { passthroughGuard, permissiveResolver } from "../../__test-helpers__/route-permissions.js";
import { request } from "../../__test-helpers__/route-request.js";
import { rateLimit } from "express-rate-limit";
import { TEST_API_RATE_LIMIT } from "../../__test-helpers__/api-rate-limit.js";
import jwt from "jsonwebtoken";
import { createDeviceRoutes } from "./device.routes.js";
import { authenticate } from "../../auth/auth-middleware.js";
import { _resetSecretCache } from "../../auth/token-service.js";
import { errorHandler } from "../middleware/error-handler.js";
import { createTestDatabase } from "../../__test-helpers__/database-factory.js";
import type { Device } from "../../core/types.js";

// authenticate checks the account behind a token against the database (H3b).
const accounts = vi.hoisted<{ db?: import("better-sqlite3").Database }>(() => ({}));
vi.mock("../../db/database.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../db/database.js")>()),
  getDatabase: () => accounts.db,
}));
// Mock logger — keep test output clean.
vi.mock("../../logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

const TEST_SECRET = "test-device-history-auth-secret";

/** Sign an access token with the same shape TokenService verifies. */
function createToken(role: "admin" | "user"): string {
  return jwt.sign(
    {
      userId: `user-${role}`,
      username: role,
      role,
      groupId: role === "admin" ? null : "group-1",
    },
    TEST_SECRET,
    { algorithm: "HS256", expiresIn: "15m" },
  );
}

function makeDevice(id: string): Device {
  return {
    id,
    name: `Test Device ${id}`,
    type: "light",
    capabilities: ["on/off"],
    state: { on: true },
    integration: "hue",
    lastSeen: Date.now(),
  };
}

describe("device.routes — admin-only settings and history deletion", () => {
  let app: express.Express;
  let mockRegistry: ReturnType<typeof mockDeviceServices>["registry"];
  let mockStateHistory: ReturnType<typeof mockDeviceServices>["history"];

  beforeEach(() => {
    process.env.JWT_SECRET = TEST_SECRET;
    _resetSecretCache();
    accounts.db = createTestDatabase();
    accounts.db.prepare("INSERT INTO groups (id, name, created_at) VALUES ('group-1', 'g', 1)").run();
    for (const role of ["admin", "user"]) {
      accounts.db.prepare("INSERT INTO users (id, username, password_hash, role, group_id, created_at) VALUES (?, ?, 'x', ?, ?, 1)")
        .run(`user-${role}`, role, role, role === "admin" ? null : "group-1");
    }

    const services = createRouteServices();
    const mocks = mockDeviceServices(services);
    mockRegistry = mocks.registry;
    mockStateHistory = mocks.history;
    mockRegistry.getById.mockReturnValue(makeDevice("dev-1"));
    mockRegistry.setReportingTimeout.mockReturnValue({ ...makeDevice("dev-1"), reportTimeoutSeconds: 60 });
    mockStateHistory.clearDevice.mockReturnValue(7);
    mockStateHistory.clearAll.mockReturnValue(15);

    app = express();
    app.use(express.json());
    app.use(rateLimit(TEST_API_RATE_LIMIT));
    // Apply the real authenticate middleware so req.user is populated from the token.
    app.use(authenticate);
    app.use(
      "/api/devices",
      createDeviceRoutes(
        services.registry,
        services.commands,
        () => [],
        // Device write permissions alone must not grant admin privileges.
        passthroughGuard,
        permissiveResolver,
        services.history,
      ),
    );
    app.use(errorHandler);
  });

  afterEach(() => {
    accounts.db?.close();
    delete accounts.db;
    delete process.env.JWT_SECRET;
    _resetSecretCache();
  });

  describe("PUT /api/devices/:id/reporting-timeout", () => {
    const path = "/api/devices/dev-1/reporting-timeout";
    const body = { timeoutSeconds: 60, expectedTimeoutSeconds: null };

    it("requires authentication", async () => {
      const res = await request(app, "PUT", path, body);
      expect(res.status).toBe(401);
      expect(mockRegistry.setReportingTimeout).not.toHaveBeenCalled();
    });

    it("rejects a non-admin with device write access", async () => {
      const res = await request(app, "PUT", path, body, { headers: { Authorization: `Bearer ${createToken("user")}` } });
      expect(res.status).toBe(403);
      expect(mockRegistry.setReportingTimeout).not.toHaveBeenCalled();
    });

    it("allows an admin to configure reporting", async () => {
      const res = await request(app, "PUT", path, body, { headers: { Authorization: `Bearer ${createToken("admin")}` } });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ deviceId: "dev-1", reportTimeoutSeconds: 60 });
      expect(mockRegistry.setReportingTimeout).toHaveBeenCalledWith("dev-1", 60);
    });
  });

  describe("DELETE /api/devices/:id/history", () => {
    it("rejects an unauthenticated request with 401", async () => {
      const res = await request(app, "DELETE", "/api/devices/dev-1/history");
      expect(res.status).toBe(401);
      expect(mockStateHistory.clearDevice).not.toHaveBeenCalled();
    });

    it("rejects a non-admin user with 403", async () => {
      const res = await request(app, "DELETE", "/api/devices/dev-1/history", undefined, {
        headers: { Authorization: `Bearer ${createToken("user")}` },
      });
      expect(res.status).toBe(403);
      expect(mockStateHistory.clearDevice).not.toHaveBeenCalled();
    });

    it("allows an admin user to clear a device's history", async () => {
      const res = await request(app, "DELETE", "/api/devices/dev-1/history", undefined, {
        headers: { Authorization: `Bearer ${createToken("admin")}` },
      });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true, deleted: 7 });
      expect(mockStateHistory.clearDevice).toHaveBeenCalledWith("dev-1");
    });
  });

  describe("DELETE /api/devices/history/all", () => {
    it("rejects an unauthenticated request with 401", async () => {
      const res = await request(app, "DELETE", "/api/devices/history/all");
      expect(res.status).toBe(401);
      expect(mockStateHistory.clearAll).not.toHaveBeenCalled();
    });

    it("rejects a non-admin user with 403", async () => {
      const res = await request(app, "DELETE", "/api/devices/history/all", undefined, {
        headers: { Authorization: `Bearer ${createToken("user")}` },
      });
      expect(res.status).toBe(403);
      expect(mockStateHistory.clearAll).not.toHaveBeenCalled();
    });

    it("allows an admin user to clear all history", async () => {
      const res = await request(app, "DELETE", "/api/devices/history/all", undefined, {
        headers: { Authorization: `Bearer ${createToken("admin")}` },
      });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true, deleted: 15 });
      expect(mockStateHistory.clearAll).toHaveBeenCalled();
    });
  });
});
