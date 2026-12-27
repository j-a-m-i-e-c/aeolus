// src/api/routes/auth.routes.test.ts — Unit tests for auth route handlers
// Tests login, setup, refresh, logout, password change, user/group/MQTT credential CRUD
// Requirements: 8.4

import { describe, it, expect, beforeEach, vi } from "vitest";
import express from "express";
import { passThrough } from "../../__test-helpers__/route-permissions.js";
import { request, objectBody, objectRows } from "../../__test-helpers__/route-request.js";
import supertest from "supertest";
import type * as authService from "../../auth/auth-service.js";
import type * as userService from "../../auth/user-service.js";
import type * as groupService from "../../auth/group-service.js";
import type * as mqttService from "../../auth/mqtt-credential-service.js";
import type * as permissionService from "../../auth/permission-service.js";
import { createAuthRoutes } from "./auth.routes.js";
import { errorHandler } from "../middleware/error-handler.js";

// ─── Mocks (hoisted) ────────────────────────────────────────────────────────

const mocks = vi.hoisted(() => {
  return {
    mockAuthenticate: vi.fn<express.RequestHandler>(),
    mockRequireAdmin: vi.fn<express.RequestHandler>(),
    mockCreateSetupGuard: vi.fn<(_needsSetup: () => boolean) => express.RequestHandler>(() => (_req, _res, next) => next()),
    // Auth service
    needsSetup: vi.fn<typeof authService.needsSetup>(),
    setupAdmin: vi.fn<typeof authService.setupAdmin>(),
    login: vi.fn<typeof authService.login>(),
    refresh: vi.fn<typeof authService.refresh>(),
    logout: vi.fn<typeof authService.logout>(),
    // User service
    changePassword: vi.fn<typeof userService.changePassword>().mockResolvedValue(undefined),
    listUsers: vi.fn<typeof userService.listUsers>().mockReturnValue([
      { id: "u1", username: "admin", role: "admin", groupId: null, createdAt: 1000, sessionDays: 7, inactivityMinutes: 0 },
    ]),
    createUser: vi.fn<typeof userService.createUser>().mockResolvedValue({
      passwordHash: "unused", sessionDays: 7, inactivityMinutes: 0,
      id: "new-user-id",
      username: "newuser",
      role: "user",
      groupId: "group-1",
      createdAt: 2000,
    }),
    updateUser: vi.fn<typeof userService.updateUser>().mockResolvedValue({
      passwordHash: "unused", sessionDays: 7, inactivityMinutes: 0,
      id: "u1",
      username: "admin",
      role: "admin",
      groupId: "group-2",
      createdAt: 1000,
    }),
    deleteUser: vi.fn<typeof userService.deleteUser>(),
    // Group service
    listGroups: vi.fn<typeof groupService.listGroups>().mockReturnValue([
      { id: "g1", name: "Viewers", tabAssignments: [], createdAt: 1000 },
    ]),
    createGroup: vi.fn<typeof groupService.createGroup>().mockReturnValue({
      id: "new-group-id",
      name: "Editors",
      tabAssignments: [{ tabId: "tab-1", permission: "write" }],
      createdAt: 3000,
    }),
    updateGroup: vi.fn<typeof groupService.updateGroup>().mockReturnValue({
      id: "g1",
      name: "Updated",
      tabAssignments: [{ tabId: "tab-2", permission: "read" }],
      createdAt: 1000,
    }),
    deleteGroup: vi.fn<typeof groupService.deleteGroup>(),
    // MQTT credential service
    listCredentials: vi.fn<typeof mqttService.listCredentials>().mockReturnValue([
      { id: "mc1", deviceName: "sensor-1", username: "mqtt-sensor-1", createdAt: 1000 },
    ]),
    createCredential: vi.fn<typeof mqttService.createCredential>().mockResolvedValue({
      id: "new-cred-id",
      deviceName: "new-sensor",
      username: "mqtt-new-sensor",
      password: "generated-pass",
    }),
    deleteCredential: vi.fn<typeof mqttService.deleteCredential>(),
    // Permission service
    getUserAccessibleTabs: vi.fn<typeof permissionService.getUserAccessibleTabs>().mockReturnValue([
      { tabId: "tab-1", permission: "write" },
    ]),
  };
});

vi.mock("../../config.js", async importOriginal => {
  const original = await importOriginal<typeof import("../../config.js")>();
  return {
    ...original,
    config: { ...original.config, frontendPort: 3000, corsOrigins: ["https://panel.example.org"] },
  };
});

vi.mock("../../logger.js", () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

vi.mock("../../auth/auth-middleware.js", () => ({
  authenticate: mocks.mockAuthenticate,
  requireAdmin: mocks.mockRequireAdmin,
  createSetupGuard: mocks.mockCreateSetupGuard,
}));

vi.mock("../../auth/auth-service.js", () => ({
  needsSetup: mocks.needsSetup,
  setupAdmin: mocks.setupAdmin,
  login: mocks.login,
  refresh: mocks.refresh,
  logout: mocks.logout,
}));

vi.mock("../../auth/user-service.js", () => ({
  changePassword: mocks.changePassword,
  listUsers: mocks.listUsers,
  createUser: mocks.createUser,
  updateUser: mocks.updateUser,
  deleteUser: mocks.deleteUser,
}));

vi.mock("../../auth/group-service.js", () => ({
  listGroups: mocks.listGroups,
  createGroup: mocks.createGroup,
  updateGroup: mocks.updateGroup,
  deleteGroup: mocks.deleteGroup,
}));

vi.mock("../../auth/mqtt-credential-service.js", () => ({
  listCredentials: mocks.listCredentials,
  createCredential: mocks.createCredential,
  deleteCredential: mocks.deleteCredential,
}));

vi.mock("../../auth/permission-service.js", () => ({
  getUserAccessibleTabs: mocks.getUserAccessibleTabs,
}));

// Mock rate limiter to pass through
vi.mock("express-rate-limit", () => ({
  rateLimit: () => passThrough,
}));

// ─── Test Helpers ────────────────────────────────────────────────────────────

function createApp(): express.Express {
  const app = express();
  app.use(express.json());
  app.use("/api/auth", createAuthRoutes());
  app.use(errorHandler);
  return app;
}

// ─── Tests ───────────────────────────────────────────────────────────────────

describe("auth.routes", () => {
  let app: express.Express;

  beforeEach(() => {
    vi.clearAllMocks();
    delete process.env.AUTH_COOKIE_SECURE;
    mocks.needsSetup.mockReturnValue(true);
    mocks.setupAdmin.mockResolvedValue({
      accessToken: "access-token-123",
      refreshToken: "refresh-token-456",
      user: { id: "admin-id", username: "admin", role: "admin", sessionDays: 7 },
    });
    mocks.login.mockResolvedValue({
      accessToken: "access-token-789",
      refreshToken: "refresh-token-abc",
      user: { id: "user-id", username: "testuser", role: "admin", sessionDays: 7 },
    });
    mocks.refresh.mockReturnValue("new-access-token-xyz");
    mocks.mockAuthenticate.mockImplementation((req, _res, next) => {
      req.user = {
        userId: "test-user-id",
        username: "testuser",
        role: "admin",
        groupId: null,
      };
      next();
    });
    mocks.mockRequireAdmin.mockImplementation(passThrough);
    app = createApp();
  });

  describe("browser session origins", () => {
    it.each(["setup", "login", "refresh", "logout", "demo-session"])(
      "refuses an untrusted browser before %s runs", async path => {
        const response = await supertest(app).post(`/api/auth/${path}`)
          .set("Host", "unit.local:3001").set("Origin", "http://unit.local:8000")
          .set("Cookie", "refreshToken=test-session")
          .send({ username: "testuser", password: "validpassword123" });
        expect(response.status).toBe(403);
        expect(response.headers["set-cookie"]).toBeUndefined();
        for (const fn of [mocks.refresh, mocks.logout, mocks.setupAdmin, mocks.login]) {
          expect(fn).not.toHaveBeenCalled();
        }
      },
    );

    it.each([
      { Origin: "null" },
      { Referer: "http://another.local:3000/dashboard" },
      { Referer: "invalid" },
      { "Sec-Fetch-Site": "same-site" },
    ])("rejects an opaque or unverified browser source %j", async headers => {
      const response = await supertest(app).post("/api/auth/refresh")
        .set("Host", "unit.local:3001").set(headers).set("Cookie", "refreshToken=test-session");
      expect(response.status).toBe(403);
      expect(mocks.refresh).not.toHaveBeenCalled();
    });

    it.each([
      { Origin: "http://unit.local:3000" },
      { Origin: "https://panel.example.org" },
      { Origin: "http://unit.local:3001" },
      { Referer: "http://unit.local:3000/dashboard" },
      {},
    ])("accepts a bodyless refresh from a trusted dashboard or API client %j", async headers => {
      const response = await supertest(app).post("/api/auth/refresh")
        .set("Host", "unit.local:3001").set(headers).set("Cookie", "refreshToken=test-session");
      expect(response.status).toBe(200);
      expect(mocks.refresh).toHaveBeenCalledOnce();
    });
  });

  // ─── GET /api/auth/status ──────────────────────────────────────────────────

  describe("GET /api/auth/status", () => {
    it("returns needsSetup: true when no admin exists", async () => {
      mocks.needsSetup.mockReturnValue(true);
      const res = await request(app, "GET", "/api/auth/status");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ needsSetup: true });
    });

    it("returns needsSetup: false when admin exists", async () => {
      mocks.needsSetup.mockReturnValue(false);
      const res = await request(app, "GET", "/api/auth/status");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ needsSetup: false });
    });
  });

  // ─── POST /api/auth/setup ─────────────────────────────────────────────────

  describe("POST /api/auth/setup", () => {
    it("returns 201 with accessToken and user on successful setup", async () => {
      const res = await request(app, "POST", "/api/auth/setup", {
        username: "admin",
        password: "securepass123",
      });
      expect(res.status).toBe(201);
      const body = objectBody(res.body);
      expect(body.accessToken).toBe("access-token-123");
      expect(body.user).toEqual({ id: "admin-id", username: "admin", role: "admin", sessionDays: 7 });
      expect(mocks.setupAdmin).toHaveBeenCalledWith("admin", "securepass123");
    });

    it("returns 400 when username is missing", async () => {
      const res = await request(app, "POST", "/api/auth/setup", {
        password: "securepass123",
      });
      expect(res.status).toBe(400);
    });

    it("returns 400 when password is too short", async () => {
      const res = await request(app, "POST", "/api/auth/setup", {
        username: "admin",
        password: "short",
      });
      expect(res.status).toBe(400);
    });
  });

  // ─── POST /api/auth/login ─────────────────────────────────────────────────

  describe("POST /api/auth/login", () => {
    it("returns 200 with accessToken and user on valid credentials", async () => {
      const res = await request(app, "POST", "/api/auth/login", {
        username: "testuser",
        password: "validpassword123",
      });
      expect(res.status).toBe(200);
      const body = objectBody(res.body);
      expect(body.accessToken).toBe("access-token-789");
      expect(body.user).toEqual({ id: "user-id", username: "testuser", role: "admin", sessionDays: 7 });
      expect(mocks.login).toHaveBeenCalledWith("testuser", "validpassword123");
    });

    it("sets refresh token as HttpOnly cookie", async () => {
      const res = await request(app, "POST", "/api/auth/login", {
        username: "testuser",
        password: "validpassword123",
      });
      expect(res.status).toBe(200);
      const setCookie = res.headers["set-cookie"];
      expect(setCookie).toBeDefined();
      expect(setCookie).toContain("refreshToken=");
      expect(setCookie).toContain("HttpOnly");
    });

    it("keeps the refresh cookie usable on a local HTTP install in auto mode", async () => {
      const res = await request(app, "POST", "/api/auth/login", { username: "testuser", password: "validpassword123" });
      expect(res.headers["set-cookie"]).not.toContain("Secure");
    });

    it("can force Secure refresh cookies for an HTTPS deployment", async () => {
      process.env.AUTH_COOKIE_SECURE = "true";
      const res = await request(app, "POST", "/api/auth/login", { username: "testuser", password: "validpassword123" });
      expect(res.headers["set-cookie"]).toContain("Secure");
    });

    it("returns 401 when credentials are invalid", async () => {
      const { UnauthorizedError } = await import("../middleware/error-handler.js");
      mocks.login.mockRejectedValue(new UnauthorizedError("Invalid username or password"));
      const res = await request(app, "POST", "/api/auth/login", {
        username: "baduser",
        password: "wrongpass",
      });
      expect(res.status).toBe(401);
      const body = objectBody(res.body);
      expect(body.error).toContain("Invalid");
    });

    it("returns 400 when username is missing", async () => {
      const res = await request(app, "POST", "/api/auth/login", {
        password: "somepassword",
      });
      expect(res.status).toBe(400);
    });
  });

  // ─── POST /api/auth/refresh ───────────────────────────────────────────────

  describe("POST /api/auth/refresh", () => {
    it("returns new accessToken when valid refresh cookie is present", async () => {
      const res = await request(app, "POST", "/api/auth/refresh", undefined, {
        headers: { Cookie: "refreshToken=valid-refresh-token" },
      });
      expect(res.status).toBe(200);
      const body = objectBody(res.body);
      expect(body.accessToken).toBe("new-access-token-xyz");
      expect(mocks.refresh).toHaveBeenCalledWith("valid-refresh-token", false, undefined);
    });

    it("passes only the named cookie to validation as an opaque string", async () => {
      const { UnauthorizedError } = await import("../middleware/error-handler.js");
      mocks.refresh.mockImplementationOnce(() => { throw new UnauthorizedError("Invalid refresh token"); });
      const res = await request(app, "POST", "/api/auth/refresh", undefined, {
        headers: { Cookie: "oldrefreshToken=ignored; refreshToken=j%3A123; layout=grid" },
      });
      expect(res.status).toBe(401);
      expect(mocks.refresh).toHaveBeenCalledWith("j:123", false, undefined);
    });

    it("returns 401 when no refresh cookie is present", async () => {
      const res = await request(app, "POST", "/api/auth/refresh");
      expect(res.status).toBe(401);
      const body = objectBody(res.body);
      expect(body.error).toContain("No refresh token");
    });

    it("returns 401 when refresh token is invalid", async () => {
      const { UnauthorizedError } = await import("../middleware/error-handler.js");
      mocks.refresh.mockImplementation(() => {
        throw new UnauthorizedError("Invalid or expired refresh token");
      });
      const res = await request(app, "POST", "/api/auth/refresh", undefined, {
        headers: { Cookie: "refreshToken=expired-token" },
      });
      expect(res.status).toBe(401);
    });
  });

  // ─── POST /api/auth/logout ────────────────────────────────────────────────

  describe("POST /api/auth/logout", () => {
    it("returns success and calls logout with refresh token", async () => {
      const res = await request(app, "POST", "/api/auth/logout", undefined, {
        headers: { Cookie: "layout=grid; refreshToken=some-token; other=ignored" },
      });
      expect(res.status).toBe(200);
      const body = objectBody(res.body);
      expect(body.success).toBe(true);
      expect(mocks.logout).toHaveBeenCalledWith("some-token");
    });

    it("returns success even without refresh cookie", async () => {
      const res = await request(app, "POST", "/api/auth/logout");
      expect(res.status).toBe(200);
      const body = objectBody(res.body);
      expect(body.success).toBe(true);
      expect(mocks.logout).not.toHaveBeenCalled();
    });
  });

  // ─── PUT /api/auth/password ───────────────────────────────────────────────

  describe("PUT /api/auth/password", () => {
    it("returns success when password change succeeds", async () => {
      const res = await request(app, "PUT", "/api/auth/password", {
        currentPassword: "oldpass123",
        newPassword: "newpass456!",
      });
      expect(res.status).toBe(200);
      const body = objectBody(res.body);
      expect(body.success).toBe(true);
      expect(mocks.changePassword).toHaveBeenCalledWith(
        "test-user-id",
        "oldpass123",
        "newpass456!",
      );
    });

    it("returns 400 when newPassword is too short", async () => {
      const res = await request(app, "PUT", "/api/auth/password", {
        currentPassword: "oldpass123",
        newPassword: "short",
      });
      expect(res.status).toBe(400);
    });
  });

  // ─── GET /api/auth/me ─────────────────────────────────────────────────────

  describe("GET /api/auth/me", () => {
    it("returns current user info with accessible tabs", async () => {
      const res = await request(app, "GET", "/api/auth/me");
      expect(res.status).toBe(200);
      const body = objectBody(res.body);
      expect(body.id).toBe("test-user-id");
      expect(body.username).toBe("testuser");
      expect(body.role).toBe("admin");
      expect(body.groupId).toBeNull();
      expect(body.accessibleTabs).toEqual([{ tabId: "tab-1", permission: "write" }]);
    });
  });

  // ─── GET /api/auth/users ──────────────────────────────────────────────────

  describe("GET /api/auth/users", () => {
    it("returns list of users", async () => {
      const res = await request(app, "GET", "/api/auth/users");
      expect(res.status).toBe(200);
      const body = objectRows(res.body);
      expect(body).toHaveLength(1);
      expect(body[0].username).toBe("admin");
    });
  });

  // ─── POST /api/auth/users ─────────────────────────────────────────────────

  describe("POST /api/auth/users", () => {
    it("returns 201 with created user", async () => {
      const res = await request(app, "POST", "/api/auth/users", {
        username: "newuser",
        password: "password123",
        groupId: "group-1",
      });
      expect(res.status).toBe(201);
      const body = objectBody(res.body);
      expect(body).not.toHaveProperty("passwordHash");
      expect(body.id).toBe("new-user-id");
      expect(body.username).toBe("newuser");
      expect(body.role).toBe("user");
      expect(body.groupId).toBe("group-1");
    });

    it("returns 400 when username is empty", async () => {
      const res = await request(app, "POST", "/api/auth/users", {
        username: "",
        password: "password123",
        groupId: "group-1",
      });
      expect(res.status).toBe(400);
    });

    it("returns 400 when password is too short", async () => {
      const res = await request(app, "POST", "/api/auth/users", {
        username: "newuser",
        password: "short",
        groupId: "group-1",
      });
      expect(res.status).toBe(400);
    });

    it("passes an explicit admin role through to createUser", async () => {
      mocks.createUser.mockResolvedValueOnce({
        passwordHash: "unused", sessionDays: 7, inactivityMinutes: 0,
        id: "new-admin-id",
        username: "newadmin",
        role: "admin",
        groupId: null,
        createdAt: 5000,
      });
      const res = await request(app, "POST", "/api/auth/users", {
        username: "newadmin",
        password: "password123",
        groupId: null,
        role: "admin",
      });
      expect(res.status).toBe(201);
      expect(objectBody(res.body).role).toBe("admin");
      // Session policy omitted from the request, so the route forwards undefined
      // and userService.createUser applies its 7-day / no-idle defaults.
      expect(mocks.createUser).toHaveBeenCalledWith(
        "newadmin",
        "password123",
        null,
        "admin",
        undefined,
        undefined,
      );
    });

    it("returns 400 for an invalid role value", async () => {
      const res = await request(app, "POST", "/api/auth/users", {
        username: "newuser",
        password: "password123",
        groupId: null,
        role: "superuser",
      });
      expect(res.status).toBe(400);
    });

    it("returns 403 for a non-admin caller", async () => {
      const { ForbiddenError } = await import("../middleware/error-handler.js");
      mocks.mockRequireAdmin.mockImplementation(() => {
        throw new ForbiddenError();
      });
      const res = await request(app, "POST", "/api/auth/users", {
        username: "newuser",
        password: "password123",
        groupId: null,
      });
      expect(res.status).toBe(403);
    });
  });

  // ─── PUT /api/auth/users/:id ──────────────────────────────────────────────

  describe("PUT /api/auth/users/:id", () => {
    it("returns updated user", async () => {
      const res = await request(app, "PUT", "/api/auth/users/u1", {
        groupId: "group-2",
      });
      expect(res.status).toBe(200);
      const body = objectBody(res.body);
      expect(body).not.toHaveProperty("passwordHash");
      expect(body.id).toBe("u1");
      expect(body.groupId).toBe("group-2");
      expect(mocks.updateUser).toHaveBeenCalledWith("u1", { groupId: "group-2" }, expect.objectContaining({ userId: "test-user-id", username: "testuser" }));
    });

    it("passes a role change through to updateUser", async () => {
      mocks.updateUser.mockResolvedValueOnce({
        passwordHash: "unused", sessionDays: 7, inactivityMinutes: 0,
        id: "u1",
        username: "someone",
        role: "admin",
        groupId: null,
        createdAt: 1000,
      });
      const res = await request(app, "PUT", "/api/auth/users/u1", {
        role: "admin",
      });
      expect(res.status).toBe(200);
      expect(objectBody(res.body).role).toBe("admin");
      expect(mocks.updateUser).toHaveBeenCalledWith("u1", { role: "admin" }, expect.objectContaining({ userId: "test-user-id", username: "testuser" }));
    });

    it("returns 400 for an invalid role value", async () => {
      const res = await request(app, "PUT", "/api/auth/users/u1", {
        role: "root",
      });
      expect(res.status).toBe(400);
    });

    it("returns 409 when demoting the last admin", async () => {
      const { ConflictError } = await import("../middleware/error-handler.js");
      mocks.updateUser.mockRejectedValueOnce(
        new ConflictError("Cannot remove the last admin user"),
      );
      const res = await request(app, "PUT", "/api/auth/users/u1", {
        role: "user",
      });
      expect(res.status).toBe(409);
    });
  });

  // ─── DELETE /api/auth/users/:id ───────────────────────────────────────────

  describe("DELETE /api/auth/users/:id", () => {
    it("returns success on deletion", async () => {
      const res = await request(app, "DELETE", "/api/auth/users/u1");
      expect(res.status).toBe(200);
      const body = objectBody(res.body);
      expect(body.success).toBe(true);
      expect(mocks.deleteUser).toHaveBeenCalledWith("u1", expect.objectContaining({ userId: "test-user-id", username: "testuser" }));
    });

    it("returns 409 when deleting the last admin", async () => {
      const { ConflictError } = await import("../middleware/error-handler.js");
      mocks.deleteUser.mockImplementationOnce(() => {
        throw new ConflictError("Cannot remove the last admin user");
      });
      const res = await request(app, "DELETE", "/api/auth/users/u1");
      expect(res.status).toBe(409);
    });
  });

  // ─── GET /api/auth/groups ─────────────────────────────────────────────────

  describe("GET /api/auth/groups", () => {
    it("returns list of groups", async () => {
      const res = await request(app, "GET", "/api/auth/groups");
      expect(res.status).toBe(200);
      const body = objectRows(res.body);
      expect(body).toHaveLength(1);
      expect(body[0].name).toBe("Viewers");
    });
  });

  // ─── POST /api/auth/groups ────────────────────────────────────────────────

  describe("POST /api/auth/groups", () => {
    it("returns 201 with created group", async () => {
      const res = await request(app, "POST", "/api/auth/groups", {
        name: "Editors",
        tabAssignments: [{ tabId: "tab-1", permission: "write" }],
      });
      expect(res.status).toBe(201);
      const body = objectBody(res.body);
      expect(body.id).toBe("new-group-id");
      expect(body.name).toBe("Editors");
    });

    it("returns 400 when name is empty", async () => {
      const res = await request(app, "POST", "/api/auth/groups", {
        name: "",
        tabAssignments: [],
      });
      expect(res.status).toBe(400);
    });
  });

  // ─── PUT /api/auth/groups/:id ─────────────────────────────────────────────

  describe("PUT /api/auth/groups/:id", () => {
    it("returns updated group", async () => {
      const res = await request(app, "PUT", "/api/auth/groups/g1", {
        name: "Updated",
        tabAssignments: [{ tabId: "tab-2", permission: "read" }],
      });
      expect(res.status).toBe(200);
      const body = objectBody(res.body);
      expect(body.name).toBe("Updated");
      expect(mocks.updateGroup).toHaveBeenCalledWith(
        "g1",
        "Updated",
        [{ tabId: "tab-2", permission: "read" }],
      );
    });
  });

  // ─── DELETE /api/auth/groups/:id ──────────────────────────────────────────

  describe("DELETE /api/auth/groups/:id", () => {
    it("returns success on deletion", async () => {
      const res = await request(app, "DELETE", "/api/auth/groups/g1");
      expect(res.status).toBe(200);
      const body = objectBody(res.body);
      expect(body.success).toBe(true);
      expect(mocks.deleteGroup).toHaveBeenCalledWith("g1");
    });
  });

  // ─── GET /api/auth/mqtt-credentials ───────────────────────────────────────

  describe("GET /api/auth/mqtt-credentials", () => {
    it("returns list of MQTT credentials", async () => {
      const res = await request(app, "GET", "/api/auth/mqtt-credentials");
      expect(res.status).toBe(200);
      const body = objectRows(res.body);
      expect(body).toHaveLength(1);
      expect(body[0].deviceName).toBe("sensor-1");
    });
  });

  // ─── POST /api/auth/mqtt-credentials ──────────────────────────────────────

  describe("POST /api/auth/mqtt-credentials", () => {
    it("returns 201 with created credential", async () => {
      const res = await request(app, "POST", "/api/auth/mqtt-credentials", {
        deviceName: "new-sensor",
      });
      expect(res.status).toBe(201);
      const body = objectBody(res.body);
      expect(body.id).toBe("new-cred-id");
      expect(body.deviceName).toBe("new-sensor");
      expect(body.username).toBe("mqtt-new-sensor");
      expect(mocks.createCredential).toHaveBeenCalledWith("new-sensor");
    });

    it("returns 400 when deviceName is empty", async () => {
      const res = await request(app, "POST", "/api/auth/mqtt-credentials", {
        deviceName: "",
      });
      expect(res.status).toBe(400);
    });

    it("returns 400 when deviceName is missing", async () => {
      const res = await request(app, "POST", "/api/auth/mqtt-credentials", {});
      expect(res.status).toBe(400);
    });
  });

  // ─── DELETE /api/auth/mqtt-credentials/:id ────────────────────────────────

  describe("DELETE /api/auth/mqtt-credentials/:id", () => {
    it("returns success on deletion", async () => {
      const res = await request(app, "DELETE", "/api/auth/mqtt-credentials/mc1");
      expect(res.status).toBe(200);
      const body = objectBody(res.body);
      expect(body.success).toBe(true);
      expect(mocks.deleteCredential).toHaveBeenCalledWith("mc1");
    });

    it("returns 404 when credential not found", async () => {
      const { NotFoundError } = await import("../middleware/error-handler.js");
      mocks.deleteCredential.mockImplementationOnce(() => {
        throw new NotFoundError("MQTT credential not found");
      });
      const res = await request(app, "DELETE", "/api/auth/mqtt-credentials/nonexistent");
      expect(res.status).toBe(404);
    });
  });

  describe("POST /api/auth/mqtt-credentials error handling", () => {
    it("returns 409 when credential already exists", async () => {
      const { ConflictError } = await import("../middleware/error-handler.js");
      mocks.createCredential.mockRejectedValueOnce(new ConflictError("already exists"));
      const res = await request(app, "POST", "/api/auth/mqtt-credentials", {
        deviceName: "duplicate-sensor",
      });
      expect(res.status).toBe(409);
    });
  });
});
