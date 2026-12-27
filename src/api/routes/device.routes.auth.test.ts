// Exercise real authentication and admin checks for device reporting settings
// and destructive history routes, even when the user's group has device write access.

import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import express from "express";
import { rateLimit } from "express-rate-limit";
import { TEST_API_RATE_LIMIT } from "../../__test-helpers__/api-rate-limit.js";
import jwt from "jsonwebtoken";
import { createDeviceRoutes } from "./device.routes.js";
import { authenticate } from "../../auth/auth-middleware.js";
import { _resetSecretCache } from "../../auth/token-service.js";
import { errorHandler } from "../middleware/error-handler.js";
import { createTestDatabase } from "../../__test-helpers__/database-factory.js";
import type { DeviceRegistry } from "../../core/device-registry.js";
import type { CommandService } from "../../automations/command-service.js";
import type { CapabilityDescriptor } from "../../connectors/connector.interface.js";
import type { StateHistory } from "../../core/state-history.js";
import type { Device } from "../../core/types.js";

// authenticate checks the account behind a token against the database (H3b).
const accounts = vi.hoisted(() => ({ db: null as unknown as import("better-sqlite3").Database }));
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

/** Minimal HTTP helper — sends a request to an Express app and returns status + body. */
async function request(
  app: express.Express,
  method: string,
  path: string,
  headers?: Record<string, string>,
  body?: unknown,
): Promise<{ status: number; body: unknown }> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("Failed to get server address"));
        return;
      }
      const url = `http://127.0.0.1:${addr.port}${path}`;
      fetch(url, {
        method: method.toUpperCase(),
        headers: { "Content-Type": "application/json", ...headers },
        body: JSON.stringify(body),
      })
        .then(async (res) => {
          const json = await res.json().catch(() => ({}));
          server.close();
          resolve({ status: res.status, body: json });
        })
        .catch((err) => {
          server.close();
          reject(err);
        });
    });
  });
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
  let mockRegistry: Record<string, any>;
  let mockStateHistory: Record<string, any>;

  beforeEach(() => {
    process.env.JWT_SECRET = TEST_SECRET;
    _resetSecretCache();
    accounts.db = createTestDatabase();
    accounts.db.prepare("INSERT INTO groups (id, name, created_at) VALUES ('group-1', 'g', 1)").run();
    for (const role of ["admin", "user"]) {
      accounts.db.prepare("INSERT INTO users (id, username, password_hash, role, group_id, created_at) VALUES (?, ?, 'x', ?, ?, 1)")
        .run(`user-${role}`, role, role, role === "admin" ? null : "group-1");
    }

    mockRegistry = {
      getAll: vi.fn().mockReturnValue([]),
      getById: vi.fn().mockReturnValue(makeDevice("dev-1")),
      setReportingTimeout: vi.fn().mockReturnValue({ ...makeDevice("dev-1"), reportTimeoutSeconds: 60 }),
    };

    const mockCommandService = {
      execute: vi.fn().mockResolvedValue({ success: true, lifecycleState: "DISPATCHED" }),
    };

    const mockGetActionCatalog = vi.fn().mockReturnValue([] as CapabilityDescriptor[]);

    mockStateHistory = {
      getHistory: vi.fn().mockReturnValue([]),
      getHistoryRange: vi.fn().mockReturnValue([]),
      clearDevice: vi.fn().mockReturnValue(7),
      clearAll: vi.fn().mockReturnValue(15),
    };

    app = express();
    app.use(express.json());
    app.use(rateLimit(TEST_API_RATE_LIMIT));
    // Apply the real authenticate middleware so req.user is populated from the token.
    app.use(authenticate);
    app.use(
      "/api/devices",
      createDeviceRoutes(
        mockRegistry as unknown as DeviceRegistry,
        mockCommandService as unknown as CommandService,
        mockGetActionCatalog as unknown as (id: string) => CapabilityDescriptor[],
        // Device write permissions alone must not grant admin privileges.
        (() => (_req: any, _res: any, next: any) => next()) as unknown as never,
        {
          hasResourcePermission: () => true,
          filterByPermission: (_u: string, _k: string, ids: string[]) => ids,
          effectivePermission: () => "write",
        } as never,
        mockStateHistory as unknown as StateHistory,
      ),
    );
    app.use(errorHandler);
  });

  afterEach(() => {
    accounts.db.close();
    delete process.env.JWT_SECRET;
    _resetSecretCache();
  });

  describe("PUT /api/devices/:id/reporting-timeout", () => {
    const path = "/api/devices/dev-1/reporting-timeout";
    const body = { timeoutSeconds: 60, expectedTimeoutSeconds: null };

    it("requires authentication", async () => {
      const res = await request(app, "PUT", path, undefined, body);
      expect(res.status).toBe(401);
      expect(mockRegistry.setReportingTimeout).not.toHaveBeenCalled();
    });

    it("rejects a non-admin with device write access", async () => {
      const res = await request(app, "PUT", path, { Authorization: `Bearer ${createToken("user")}` }, body);
      expect(res.status).toBe(403);
      expect(mockRegistry.setReportingTimeout).not.toHaveBeenCalled();
    });

    it("allows an admin to configure reporting", async () => {
      const res = await request(app, "PUT", path, { Authorization: `Bearer ${createToken("admin")}` }, body);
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
      const res = await request(app, "DELETE", "/api/devices/dev-1/history", {
        Authorization: `Bearer ${createToken("user")}`,
      });
      expect(res.status).toBe(403);
      expect(mockStateHistory.clearDevice).not.toHaveBeenCalled();
    });

    it("allows an admin user to clear a device's history", async () => {
      const res = await request(app, "DELETE", "/api/devices/dev-1/history", {
        Authorization: `Bearer ${createToken("admin")}`,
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
      const res = await request(app, "DELETE", "/api/devices/history/all", {
        Authorization: `Bearer ${createToken("user")}`,
      });
      expect(res.status).toBe(403);
      expect(mockStateHistory.clearAll).not.toHaveBeenCalled();
    });

    it("allows an admin user to clear all history", async () => {
      const res = await request(app, "DELETE", "/api/devices/history/all", {
        Authorization: `Bearer ${createToken("admin")}`,
      });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true, deleted: 15 });
      expect(mockStateHistory.clearAll).toHaveBeenCalled();
    });
  });
});
