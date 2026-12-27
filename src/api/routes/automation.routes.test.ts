// src/api/routes/automation.routes.test.ts — Unit tests for automation REST API routes

import { describe, it, expect, beforeEach, vi, type Mock } from "vitest";
import express from "express";
import { createAutomationRoutes, loadUiRules } from "./automation.routes.js";
import { errorHandler } from "../middleware/error-handler.js";
import { MachineAccessError } from "../../access/service.js";
import { AUTOMATION_STATE_CHANGE, eventBus } from "../../core/event-bus.js";
import type { AutomationEngine } from "../../automations/automation-engine.js";
import type { DeviceRegistry } from "../../core/device-registry.js";
import type { CommandHistoryStore } from "../../automations/command-history-store.js";
import type { CommandService } from "../../automations/command-service.js";
import type { ExecutionLog } from "../../automations/execution-log.js";
import type { AutomationStateStore } from "../../automations/automation-state-store.js";
import type { ConditionRegistry } from "../../automations/condition-registry.js";
import type { ProjectApiStore } from "../../project-api/publication-store.js";
import type Database from "better-sqlite3";

// Mock logger
vi.mock("../../logger.js", () => ({
  default: {
    info: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
    debug: vi.fn(),
  },
}));

// Mock auth middleware to pass through — these tests focus on route logic, not auth
vi.mock("../../auth/auth-middleware.js", () => ({
  authenticate: (_req: any, _res: any, next: any) => next(),
  requireAdmin: (_req: any, _res: any, next: any) => next(),
  requireTabPermission: () => (_req: any, _res: any, next: any) => next(),
}));

// Passthrough resource guard and a permissive resolver stub — these tests focus
// on route logic, not resource-level authorization (covered separately).
const passthroughGuard = () => (_req: any, _res: any, next: any) => next();
const stubResolver = {
  hasResourcePermission: () => true,
  filterByPermission: (_userId: string, _kind: string, ids: string[]) => ids,
  effectivePermission: () => "write",
} as any;

// Mock transpiler to avoid real TypeScript compilation
vi.mock("../../automations/transpiler.js", () => ({
  transpile: vi.fn((source: string) => ({ success: true, js: `compiled:${source}` })),
  transpileUi: vi.fn((source: string) => ({ success: true, js: `ui-compiled:${source}` })),
}));

// Route unit tests exercise the API contract without invoking esbuild. Dedicated
// Automation Project compiler/atomicity suites cover real compilation.
vi.mock("../../automations/automation-project.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../automations/automation-project.js")>();
  class AutomationProjectCompileError extends Error {
    constructor(public details: unknown[]) {
      super("Automation Project compilation failed");
    }
  }
  return {
    // Only compilation is faked; the rest of the module (limits, readers) stays real.
    ...original,
    AutomationProjectCompileError,
    compileAutomationProject: vi.fn(async (project: any) => {
      const logicEntry = project.logicEntry || "logic/index.ts";
      const uiEntry = project.uiEntry ?? null;
      const logicSource = project.files.find((file: any) => file.path === logicEntry)?.content ?? "";
      const uiSource = uiEntry ? project.files.find((file: any) => file.path === uiEntry)?.content ?? null : null;
      return {
        compiledJs: `compiled:${logicSource}`,
        compiledUi: uiSource == null ? null : `ui-compiled:${uiSource}`,
        logicSource,
        uiSource,
        files: project.files,
        logicEntry,
        uiEntry,
      };
    }),
    saveAutomationProject: vi.fn(),
    readAutomationProject: vi.fn(() => null),
  };
});

// Mock structured metadata extractor
vi.mock("../../automations/structured-metadata-extractor.js", () => ({
  extractStructuredMetadata: vi.fn(() => ({ actions: [], triggers: [] })),
}));

// Mock snippet catalog
vi.mock("../../automations/snippet-catalog.js", () => ({
  buildSnippetCatalog: vi.fn(() => [{ id: "snippet-1", label: "Test Snippet" }]),
}));

// Mock cron-utils
vi.mock("../../automations/cron-utils.js", () => ({
  isValidCron: vi.fn((expr: string) => expr === "* * * * *" || expr === "0 9 * * *"),
}));

// Mock event bus
vi.mock("../../core/event-bus.js", () => ({
  eventBus: { emit: vi.fn() },
  AUTOMATION_STATE_CHANGE: "automation:state-change",
  CONFIGURATION_INVALIDATED: "configuration:invalidated",
}));

/** Minimal HTTP helper — sends a request to an Express app and returns status + body */
async function request(
  app: express.Express,
  method: string,
  path: string,
  body?: unknown,
  ifMatch?: number | null,
): Promise<{ status: number; body: unknown; contentType?: string }> {
  return new Promise((resolve, reject) => {
    const server = app.listen(0, () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("Failed to get server address"));
        return;
      }
      const url = `http://127.0.0.1:${addr.port}${path}`;
      const authoringWrite = method.toUpperCase() === "PUT" && /^\/api\/automations\/[^/]+$/.test(path);
      const effectiveRevision = ifMatch === undefined && authoringWrite ? 1 : ifMatch;
      const options: RequestInit = {
        method: method.toUpperCase(),
        headers: {
          "Content-Type": "application/json",
          ...(effectiveRevision == null ? {} : { "If-Match": `"${effectiveRevision}"` }),
        },
      };
      if (body !== undefined) {
        options.body = JSON.stringify(body);
      }
      fetch(url, options)
        .then(async (res) => {
          const contentType = res.headers.get("content-type") || "";
          let responseBody: unknown;
          if (contentType.includes("application/json")) {
            responseBody = await res.json();
          } else {
            responseBody = await res.text();
          }
          server.close();
          resolve({ status: res.status, body: responseBody, contentType });
        })
        .catch((err) => {
          server.close();
          reject(err);
        });
    });
  });
}

// ─── Mock Factories ──────────────────────────────────────────────────────────

function createMockDb() {
  const rows: Record<string, any>[] = [];

  const mockStatement = {
    all: vi.fn(() => rows),
    get: vi.fn((id?: string) => rows.find((r) => r.id === id) ?? undefined),
    run: vi.fn(() => {
      // Mock write — returns a successful result without persisting
      return { changes: 1 };
    }),
  };

  return {
    prepare: vi.fn(() => mockStatement),
    transaction: vi.fn((fn: () => unknown) => fn),
    inTransaction: false,
    _rows: rows,
    _statement: mockStatement,
  };
}

function createMockEngine() {
  return {
    listRules: vi.fn(() => []),
    register: vi.fn(),
    unregister: vi.fn(),
    getRule: vi.fn<AutomationEngine["getRule"]>(),
    fire: vi.fn<AutomationEngine["fire"]>().mockResolvedValue({ executionId: "mock-exec-id", success: true, commandResults: [] }),
  };
}

function createMockRegistry() {
  return {
    getDevice: vi.fn(),
    listDevices: vi.fn(() => []),
  };
}

function createMockCommandService() {
  return {
    execute: vi.fn(),
  };
}

function createMockExecutionLog() {
  return {
    list: vi.fn(() => [
      { id: "log-1", ruleId: "rule-1", timestamp: 1000, status: "success" },
      { id: "log-2", ruleId: "rule-2", timestamp: 2000, status: "error" },
    ]),
    getByRuleId: vi.fn((ruleId: string) => [
      { id: "log-1", ruleId, timestamp: 1000, status: "success" },
    ]),
  };
}

function createMockStateStore() {
  const store: Record<string, Record<string, unknown>> = {};
  return {
    getAll: vi.fn((ruleId: string) => store[ruleId] || {}),
    set: vi.fn<AutomationStateStore["set"]>((ruleId, key, value) => {
      if (!store[ruleId]) store[ruleId] = {};
      store[ruleId][key] = value;
      return true;
    }),
    delete: vi.fn<AutomationStateStore["delete"]>((ruleId, key) => {
      if (!store[ruleId] || !Object.hasOwn(store[ruleId], key)) return false;
      return delete store[ruleId][key];
    }),
    deleteAll: vi.fn((ruleId: string) => {
      delete store[ruleId];
    }),
    deleteRows: vi.fn((ruleId: string) => {
      delete store[ruleId];
    }),
    forgetDeleted: vi.fn(),
    loadFromDb: vi.fn(),
  };
}

function createMockConditionRegistry() {
  return {
    buildCondition: vi.fn(() => undefined),
  };
}

// ─── Test Suite ──────────────────────────────────────────────────────────────

describe("automation.routes", () => {
  let app: express.Express;
  let mockDb: ReturnType<typeof createMockDb>;
  let mockEngine: ReturnType<typeof createMockEngine>;
  let mockDeviceRegistry: ReturnType<typeof createMockRegistry>;
  let mockCommandService: ReturnType<typeof createMockCommandService>;
  let mockExecutionLog: ReturnType<typeof createMockExecutionLog>;
  let mockStateStore: ReturnType<typeof createMockStateStore>;
  let mockConditionRegistry: ReturnType<typeof createMockConditionRegistry>;
  let mockCommandHistoryStore: { listForRule: Mock<CommandHistoryStore["listForRule"]> };

  beforeEach(() => {
    mockDb = createMockDb();
    mockEngine = createMockEngine();
    mockDeviceRegistry = createMockRegistry();
    mockCommandService = createMockCommandService();
    mockExecutionLog = createMockExecutionLog();
    mockStateStore = createMockStateStore();
    mockConditionRegistry = createMockConditionRegistry();
    mockCommandHistoryStore = {
      listForRule: vi.fn<CommandHistoryStore["listForRule"]>(() => []),
    };

    app = express();
    app.use(express.json());
    app.use(
      "/api/automations",
      createAutomationRoutes(
        mockEngine as unknown as AutomationEngine,
        mockDb as unknown as DatabaseType,
        mockDeviceRegistry as unknown as DeviceRegistry,
        mockCommandService as unknown as CommandService,
        mockExecutionLog as unknown as ExecutionLog,
        "", // sandboxTypesPath
        passthroughGuard,
        stubResolver,
        undefined, // connectorRegistry
        mockStateStore as unknown as AutomationStateStore,
        mockConditionRegistry as unknown as ConditionRegistry,
        mockCommandHistoryStore,
      ),
    );
    app.use(errorHandler);
  });

  // ─── GET /api/automations/snippets ───────────────────────────────────────

  describe("GET /api/automations/snippets", () => {
    it("should return empty array when no connector registry provided", async () => {
      // Re-create app without connectorRegistry (already undefined above)
      const res = await request(app, "GET", "/api/automations/snippets");
      expect(res.status).toBe(200);
      expect(res.body).toEqual([]);
    });
  });

  // ─── GET /api/automations/types ──────────────────────────────────────────

  describe("GET /api/automations/types", () => {
    it("should return 500 when sandbox types file does not exist", async () => {
      const res = await request(app, "GET", "/api/automations/types");
      expect(res.status).toBe(500);
      expect((res.body as any).error).toBe("Type definitions not available");
    });
  });

  // ─── GET /api/automations/history ────────────────────────────────────────

  describe("GET /api/automations/history", () => {
    it("should return all execution log entries", async () => {
      const res = await request(app, "GET", "/api/automations/history");
      expect(res.status).toBe(200);
      const body = res.body as any[];
      expect(body).toHaveLength(2);
      expect(body[0].id).toBe("log-1");
      expect(body[1].id).toBe("log-2");
    });

    it("should filter by ruleId when provided", async () => {
      const res = await request(app, "GET", "/api/automations/history?ruleId=rule-1");
      expect(res.status).toBe(200);
      expect(mockExecutionLog.getByRuleId).toHaveBeenCalledWith("rule-1");
    });

    it("should limit results when limit query param is provided", async () => {
      // Non-admin path (no req.user) filters by readable rule before applying the
      // limit, so the limit is enforced on the returned entries rather than passed
      // straight to executionLog.list().
      const res = await request(app, "GET", "/api/automations/history?limit=1");
      expect(res.status).toBe(200);
      expect((res.body as any[]).length).toBe(1);
    });
  });

  // ─── GET /api/automations/:id/command-evidence ───────────────────────────

  describe("GET /api/automations/:id/command-evidence", () => {
    it("returns bounded durable evidence for the readable automation", async () => {
      mockDb._rows.push({ id: "rule-1" });
      mockCommandHistoryStore.listForRule.mockReturnValue([
        {
          commandId: "cmd-1",
          sourceKind: "automation",
          ruleId: "rule-1",
          targetDeviceId: "pump-1",
          actionType: "device_action",
          effectiveTier: "observed",
          lifecycleState: "OBSERVED",
          requestedAt: 1000,
          terminalAt: 1200,
          success: true,
          transitions: [
            { id: 1, commandId: "cmd-1", toState: "REQUESTED", timestamp: 1000 },
            { id: 2, commandId: "cmd-1", fromState: "REQUESTED", toState: "DISPATCHED", timestamp: 1050 },
            { id: 3, commandId: "cmd-1", fromState: "DISPATCHED", toState: "OBSERVED", timestamp: 1200 },
          ],
        },
      ]);

      const res = await request(app, "GET", "/api/automations/rule-1/command-evidence?limit=9999");
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({
        limit: 200,
        commands: [{ commandId: "cmd-1", lifecycleState: "OBSERVED" }],
      });
      expect(mockCommandHistoryStore.listForRule).toHaveBeenCalledWith("rule-1", 200);
    });

    it("returns 404 before exposing evidence for a missing automation", async () => {
      const res = await request(app, "GET", "/api/automations/missing/command-evidence");
      expect(res.status).toBe(404);
      expect(mockCommandHistoryStore.listForRule).not.toHaveBeenCalled();
    });
  });

  // ─── GET /api/automations ────────────────────────────────────────────────

  describe("GET /api/automations", () => {
    it("should return empty array when no rules exist", async () => {
      const res = await request(app, "GET", "/api/automations");
      expect(res.status).toBe(200);
      expect(res.body).toEqual([]);
    });

    it("should return DB-based form rules", async () => {
      const dbRow = {
        id: "db-rule-1",
        name: "DB Rule",
        trigger_topic: "devices/light",
        condition_type: null,
        condition_value: null,
        action_type: "publish",
        action_target: "devices/light/set",
        action_params: '{"state":"on"}',
        rule_type: "form",
        script_source: null,
        compiled_js: null,
        structured_metadata: null,
        ui_source: null,
        compiled_ui: null,
        trigger_type: "mqtt",
        cron_expression: null,
        enabled: 1,
        created_at: 1000,
        revision: 1,
      };
      mockDb._rows.push(dbRow);

      const res = await request(app, "GET", "/api/automations");
      expect(res.status).toBe(200);
      const body = res.body as any[];
      expect(body).toHaveLength(1);
      expect(body[0].id).toBe("db-rule-1");
      expect(body[0].source).toBe("ui");
      expect(body[0].ruleType).toBe("form");
      expect(body[0].actionType).toBe("publish");
      expect(body[0].actionParams).toEqual({ state: "on" });
    });

    it("returns hasUi for script rules without leaking authored UI source", async () => {
      mockDb._rows.push({
        id: "script-list-1",
        name: "Script with UI",
        trigger_topic: "none",
        condition_type: null,
        condition_value: null,
        action_type: "script",
        action_target: "",
        action_params: "{}",
        rule_type: "script",
        script_source: "export default async function run() {}",
        compiled_js: "compiled",
        structured_metadata: null,
        ui_source: "SECRET_AUTHORED_SOURCE",
        compiled_ui: "compiled-ui",
        trigger_type: "none",
        cron_expression: null,
        enabled: 1,
        created_at: 1000,
        revision: 1,
      });

      const res = await request(app, "GET", "/api/automations");
      expect(res.status).toBe(200);
      const [rule] = res.body as any[];
      expect(rule.hasUi).toBe(true);
      expect(rule).not.toHaveProperty("uiSource");
      expect(JSON.stringify(rule)).not.toContain("SECRET_AUTHORED_SOURCE");
    });
  });

  // ─── POST /api/automations ───────────────────────────────────────────────

  describe("POST /api/automations", () => {
    it("should create a form rule and return success with id", async () => {
      const res = await request(app, "POST", "/api/automations", {
        name: "New Rule",
        triggerTopic: "sensors/temp",
        ruleType: "form",
        actionType: "publish",
        actionTarget: "devices/light/set",
        actionParams: { state: "on" },
      });
      expect(res.status).toBe(200);
      const body = res.body as any;
      expect(body.success).toBe(true);
      expect(body.id).toBeDefined();
      expect(typeof body.id).toBe("string");
    });

    it("should create a Project-backed script rule and return success with id", async () => {
      const res = await request(app, "POST", "/api/automations", {
        name: "Script Rule",
        triggerTopic: "sensors/temp",
        ruleType: "script",
        project: {
          logicEntry: "logic/index.ts",
          uiEntry: null,
          files: [{ path: "logic/index.ts", content: "export default function run() {}" }],
        },
      });
      expect(res.status).toBe(200);
      const body = res.body as any;
      expect(body.success).toBe(true);
      expect(body.id).toBeDefined();
    });

    it("should return 400 when name is missing", async () => {
      const res = await request(app, "POST", "/api/automations", {
        triggerTopic: "sensors/temp",
        actionType: "publish",
        actionTarget: "devices/light/set",
      });
      expect(res.status).toBe(400);
    });

    it("should create a cron-triggered rule", async () => {
      const res = await request(app, "POST", "/api/automations", {
        name: "Cron Rule",
        ruleType: "form",
        triggerType: "cron",
        cronExpression: "* * * * *",
        actionType: "publish",
        actionTarget: "devices/light/set",
        actionParams: {},
      });
      expect(res.status).toBe(200);
      const body = res.body as any;
      expect(body.success).toBe(true);
    });

    it("should return 400 for invalid cron expression", async () => {
      const res = await request(app, "POST", "/api/automations", {
        name: "Bad Cron",
        ruleType: "form",
        triggerType: "cron",
        cronExpression: "invalid-cron",
        actionType: "publish",
        actionTarget: "devices/light/set",
      });
      expect(res.status).toBe(400);
      expect((res.body as any).error).toContain("Invalid cron");
    });

    it("should return 400 when project is missing for script rules", async () => {
      const res = await request(app, "POST", "/api/automations", {
        name: "Script Rule",
        ruleType: "script",
      });
      expect(res.status).toBe(400);
      expect((res.body as any).error).toContain("project");
    });

    it("rejects the removed single-blob UI field for script rules", async () => {
      const res = await request(app, "POST", "/api/automations", {
        name: "Script Rule",
        ruleType: "script",
        project: {
          files: [{ path: "logic/index.ts", content: "export default function run() {}" }],
        },
        uiSource: "export default function LegacyUi() { return null; }",
      });
      expect(res.status).toBe(400);
      expect((res.body as any).error).toContain("Automation Project");
    });

    it("should return 400 when actionType/actionTarget missing for form rules", async () => {
      const res = await request(app, "POST", "/api/automations", {
        name: "Form Rule",
        ruleType: "form",
        triggerTopic: "sensors/temp",
      });
      expect(res.status).toBe(400);
      expect((res.body as any).error).toContain("actionType");
    });
  });

  // ─── PUT /api/automations/:id ────────────────────────────────────────────

  describe("PUT /api/automations/:id", () => {
    it("should return 404 when rule does not exist", async () => {
      const res = await request(app, "PUT", "/api/automations/nonexistent", {
        name: "Updated",
      });
      expect(res.status).toBe(404);
    });

    it("should update a form rule and return success", async () => {
      const existingRule = {
        id: "rule-1",
        name: "Old Name",
        trigger_topic: "sensors/temp",
        condition_type: null,
        condition_value: null,
        action_type: "publish",
        action_target: "devices/light/set",
        action_params: '{"state":"on"}',
        rule_type: "form",
        script_source: null,
        compiled_js: null,
        structured_metadata: null,
        ui_source: null,
        compiled_ui: null,
        trigger_type: "mqtt",
        cron_expression: null,
        enabled: 1,
        created_at: 1000,
        revision: 1,
      };
      mockDb._rows.push(existingRule);

      const res = await request(app, "PUT", "/api/automations/rule-1", {
        name: "Updated Name",
      });
      expect(res.status).toBe(200);
      const body = res.body as any;
      expect(body.success).toBe(true);
      expect(body.id).toBe("rule-1");
    });

    it("should update a script rule and return success", async () => {
      const existingRule = {
        id: "script-1",
        name: "Script Rule",
        trigger_topic: "sensors/temp",
        condition_type: null,
        condition_value: null,
        action_type: "script",
        action_target: "",
        action_params: "{}",
        rule_type: "script",
        script_source: "export default function run() {}",
        compiled_js: "compiled:export default function run() {}",
        structured_metadata: null,
        ui_source: null,
        compiled_ui: null,
        trigger_type: "mqtt",
        cron_expression: null,
        enabled: 1,
        created_at: 1000,
        revision: 1,
      };
      mockDb._rows.push(existingRule);

      const res = await request(app, "PUT", "/api/automations/script-1", {
        name: "Updated Script",
        project: {
          logicEntry: "logic/index.ts",
          uiEntry: null,
          files: [{ path: "logic/index.ts", content: "export default function updated() {}" }],
        },
      });
      expect(res.status).toBe(200);
      const body = res.body as any;
      expect(body.success).toBe(true);
      expect(body.id).toBe("script-1");
    });
  });

  // ─── DELETE /api/automations/:id ─────────────────────────────────────────

  describe("DELETE /api/automations/:id", () => {
    it("should return 404 when rule does not exist", async () => {
      const res = await request(app, "DELETE", "/api/automations/nonexistent");
      expect(res.status).toBe(404);
    });

    it("should delete an existing rule and return success", async () => {
      mockDb._rows.push({
        id: "rule-to-delete",
        name: "Delete Me",
        trigger_topic: "sensors/temp",
        condition_type: null,
        condition_value: null,
        action_type: "publish",
        action_target: "devices/light/set",
        action_params: "{}",
        rule_type: "form",
        script_source: null,
        compiled_js: null,
        structured_metadata: null,
        ui_source: null,
        compiled_ui: null,
        trigger_type: "mqtt",
        cron_expression: null,
        enabled: 1,
        created_at: 1000,
        revision: 1,
      });

      const res = await request(app, "DELETE", "/api/automations/rule-to-delete", undefined, 1);
      expect(res.status).toBe(200);
      expect((res.body as any).success).toBe(true);
      expect(mockEngine.unregister).toHaveBeenCalledWith("rule-to-delete");
      // F2-T2: rows go in the delete transaction, then later writes are refused.
      expect(mockStateStore.deleteRows).toHaveBeenCalledWith("rule-to-delete");
      expect(mockStateStore.forgetDeleted).toHaveBeenCalledWith("rule-to-delete");
    });

    it("removes the automation's Project API with the deleting user recorded (ADR-0027)", async () => {
      mockDb._rows.push({
        id: "rule-with-api", name: "Has API", trigger_topic: "t", condition_type: null, condition_value: null,
        action_type: null, action_target: null, action_params: null, rule_type: "script", script_source: null,
        compiled_js: null, structured_metadata: null, ui_source: null, compiled_ui: null, trigger_type: "mqtt",
        cron_expression: null, enabled: 1, created_at: 1000, revision: 1, authored_unrestricted: 1,
      });
      const projectApis: Pick<ProjectApiStore, "deleteWithAutomation" | "disableAutomation"> = {
        deleteWithAutomation: (_id, _ctx, deleteAutomation) => deleteAutomation(),
        disableAutomation: vi.fn(),
      };
      vi.spyOn(projectApis, "deleteWithAutomation");
      const withApis = express();
      withApis.use(express.json());
      withApis.use((req, _res, next) => { (req as any).user = { userId: "u-admin", username: "admin", role: "admin", groupId: null }; next(); });
      withApis.use("/api/automations", createAutomationRoutes(
        mockEngine as unknown as AutomationEngine, mockDb as unknown as DatabaseType, mockDeviceRegistry as unknown as DeviceRegistry,
        mockCommandService as unknown as CommandService, mockExecutionLog as unknown as ExecutionLog, "", passthroughGuard, stubResolver,
        undefined, mockStateStore as unknown as AutomationStateStore, mockConditionRegistry as unknown as ConditionRegistry,
        mockCommandHistoryStore, projectApis,
      ));
      withApis.use(errorHandler);
      const res = await request(withApis, "DELETE", "/api/automations/rule-with-api", undefined, 1);
      expect(res.status).toBe(200);
      expect(projectApis.deleteWithAutomation).toHaveBeenCalledWith("rule-with-api", {
        actor: { userId: "u-admin", username: "admin" },
        requestId: expect.any(String),
      }, expect.any(Function), null);
    });
  });

  // ─── Revision conflicts (ADR-0026) ───────────────────────────────────────
  //
  // Every mutation is a conditional write whose row count decides the outcome, so
  // a stale revision matching no row must surface as 409 rather than falling
  // through as a silent no-op that looks like success. A zero-change result is
  // exactly what the database reports in that case.

  describe("stale revisions", () => {
    const formRule = {
      id: "rule-1", name: "Old Name", trigger_topic: "sensors/temp",
      condition_type: null, condition_value: null, action_type: "publish",
      action_target: "devices/light/set", action_params: '{"state":"on"}',
      rule_type: "form", script_source: null, compiled_js: null,
      structured_metadata: null, ui_source: null, compiled_ui: null,
      trigger_type: "mqtt", cron_expression: null, enabled: 1,
      created_at: 1000, revision: 1,
    };

    beforeEach(() => {
      mockDb._statement.run.mockReturnValue({ changes: 0 });
    });

    it("refuses a form-rule update whose revision no longer matches", async () => {
      mockDb._rows.push({ ...formRule });

      const res = await request(app, "PUT", "/api/automations/rule-1", { name: "Updated Name" }, 1);

      expect(res.status).toBe(409);
      expect(mockEngine.register).not.toHaveBeenCalled();
    });

    it("refuses a script-rule update whose revision no longer matches", async () => {
      mockDb._rows.push({
        ...formRule,
        id: "script-1", rule_type: "script", action_type: "script", action_target: "",
        action_params: "{}", script_source: "export default function run() {}",
        compiled_js: "compiled:export default function run() {}",
      });

      const res = await request(app, "PUT", "/api/automations/script-1", {
        scriptSource: "export default function run() { log.info('v2'); }",
      }, 1);

      expect(res.status).toBe(409);
    });

    it("refuses a delete whose revision no longer matches and leaves the rule registered", async () => {
      mockDb._rows.push({ ...formRule, id: "rule-doomed" });

      const res = await request(app, "DELETE", "/api/automations/rule-doomed", undefined, 1);

      expect(res.status).toBe(409);
      // The rule is still live: unregistering it here would stop a running
      // automation that was never actually deleted.
      expect(mockEngine.unregister).not.toHaveBeenCalled();
      expect(mockStateStore.deleteAll).not.toHaveBeenCalled();
    });
  });

  // ─── PATCH /api/automations/:id/toggle ───────────────────────────────────

  describe("PATCH /api/automations/:id/toggle", () => {
    it("should return 404 when rule does not exist", async () => {
      const res = await request(app, "PATCH", "/api/automations/nonexistent/toggle", {
        enabled: true,
      });
      expect(res.status).toBe(404);
    });

    it("should disable a rule and return success", async () => {
      mockDb._rows.push({
        id: "toggle-rule",
        name: "Toggle Me",
        trigger_topic: "sensors/temp",
        condition_type: null,
        condition_value: null,
        action_type: "publish",
        action_target: "devices/light/set",
        action_params: "{}",
        rule_type: "form",
        script_source: null,
        compiled_js: null,
        structured_metadata: null,
        ui_source: null,
        compiled_ui: null,
        trigger_type: "mqtt",
        cron_expression: null,
        enabled: 1,
        created_at: 1000,
        revision: 1,
      });

      const res = await request(app, "PATCH", "/api/automations/toggle-rule/toggle", {
        enabled: false,
      });
      expect(res.status).toBe(200);
      const body = res.body as any;
      expect(body.success).toBe(true);
      expect(body.enabled).toBe(false);
      expect(mockEngine.unregister).toHaveBeenCalledWith("toggle-rule");
    });

    it("should enable a rule and return success", async () => {
      mockDb._rows.push({
        id: "toggle-rule-2",
        name: "Toggle Me 2",
        trigger_topic: "sensors/temp",
        condition_type: null,
        condition_value: null,
        action_type: "publish",
        action_target: "devices/light/set",
        action_params: "{}",
        rule_type: "form",
        script_source: null,
        compiled_js: null,
        structured_metadata: null,
        ui_source: null,
        compiled_ui: null,
        trigger_type: "mqtt",
        cron_expression: null,
        enabled: 0,
        created_at: 1000,
      });

      const res = await request(app, "PATCH", "/api/automations/toggle-rule-2/toggle", {
        enabled: true,
      });
      expect(res.status).toBe(200);
      const body = res.body as any;
      expect(body.success).toBe(true);
      expect(body.enabled).toBe(true);
    });

    it("should return 400 when enabled field is missing", async () => {
      const res = await request(app, "PATCH", "/api/automations/some-rule/toggle", {});
      expect(res.status).toBe(400);
    });

    describe("with Project APIs (H3a)", () => {
      const rule = {
        id: "rule-with-api", name: "Has API", trigger_topic: "t", condition_type: null, condition_value: null,
        action_type: "publish", action_target: "x", action_params: "{}", rule_type: "form", script_source: null,
        compiled_js: null, structured_metadata: null, ui_source: null, compiled_ui: null, trigger_type: "mqtt",
        cron_expression: null, enabled: 1, created_at: 1000, revision: 1, authored_unrestricted: 1,
      };
      function appWith(projectApis: Pick<ProjectApiStore, "deleteWithAutomation" | "disableAutomation">) {
        const withApis = express();
        withApis.use(express.json());
        withApis.use((req, _res, next) => { (req as any).user = { userId: "u-admin", username: "admin", role: "admin", groupId: null }; next(); });
        withApis.use("/api/automations", createAutomationRoutes(
          mockEngine as unknown as AutomationEngine, mockDb as unknown as DatabaseType, mockDeviceRegistry as unknown as DeviceRegistry,
          mockCommandService as unknown as CommandService, mockExecutionLog as unknown as ExecutionLog, "", passthroughGuard, stubResolver,
          undefined, mockStateStore as unknown as AutomationStateStore, mockConditionRegistry as unknown as ConditionRegistry,
          mockCommandHistoryStore, projectApis,
        ));
        withApis.use(errorHandler);
        return withApis;
      }

      it("disables through the Project API store, so a served API's withdrawal is journaled; enabling does not", async () => {
        mockDb._rows.push({ ...rule });
        const projectApis = { deleteWithAutomation: vi.fn(), disableAutomation: vi.fn() };
        const withApis = appWith(projectApis);
        expect((await request(withApis, "PATCH", "/api/automations/rule-with-api/toggle", { enabled: false })).status).toBe(200);
        expect(projectApis.disableAutomation).toHaveBeenCalledWith("rule-with-api", { actor: { userId: "u-admin", username: "admin" }, requestId: expect.any(String) });
        expect(mockEngine.unregister).toHaveBeenCalledWith("rule-with-api");
        projectApis.disableAutomation.mockClear();
        expect((await request(withApis, "PATCH", "/api/automations/rule-with-api/toggle", { enabled: true })).status).toBe(200);
        expect(projectApis.disableAutomation).not.toHaveBeenCalled();
      });

      it("leaves the automation running when the journal refuses the disable", async () => {
        mockDb._rows.push({ ...rule });
        const projectApis = {
          deleteWithAutomation: vi.fn(),
          disableAutomation: vi.fn(() => { throw new MachineAccessError("unavailable", "not recorded"); }),
        };
        const res = await request(appWith(projectApis), "PATCH", "/api/automations/rule-with-api/toggle", { enabled: false });
        expect(res.status).toBe(503);
        expect(mockEngine.unregister).not.toHaveBeenCalled();
      });
    });
  });

  // ─── POST /api/automations/:id/fire ──────────────────────────────────────

  describe("POST /api/automations/:id/fire", () => {
    it("should return 404 when rule is not found or not enabled", async () => {
      const res = await request(app, "POST", "/api/automations/nonexistent/fire", {});
      expect(res.status).toBe(404);
    });

    it("should fire a rule and return success", async () => {
      mockEngine.getRule.mockReturnValue({
        id: "fire-rule",
        topic: "sensors/temp",
        name: "Fire Me",
        action: vi.fn(),
      });

      const res = await request(app, "POST", "/api/automations/fire-rule/fire", {
        eventName: "run",
        value: 42,
      });
      expect(res.status).toBe(200);
      const body = res.body as any;
      expect(body.success).toBe(true);
      expect(body.ruleId).toBe("fire-rule");
      expect(body.executionId).toBe("mock-exec-id");
      expect(mockEngine.fire).toHaveBeenCalledWith("fire-rule", expect.objectContaining({
        topic: "ui/fire-rule/run",
        deviceId: "ui-fire-rule",
      }));
    });

    it("returns the Logic write warning even when the automation completes successfully", async () => {
      mockEngine.getRule.mockReturnValue({ id: "fire-rule", topic: "sensors/temp", action: vi.fn() });
      mockEngine.fire.mockResolvedValueOnce({
        executionId: "run-1", success: true, commandResults: [], dataWriteFailed: true,
      });
      const res = await request(app, "POST", "/api/automations/fire-rule/fire", { eventName: "run" });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ruleId: "fire-rule", executionId: "run-1", success: true, dataWriteFailed: true });
    });

    it("distinguishes a history write failure from an action failure", async () => {
      mockEngine.getRule.mockReturnValue({ id: "fire-rule", topic: "sensors/temp", action: vi.fn() });
      mockEngine.fire.mockResolvedValueOnce({
        executionId: "run-1", success: true, commandResults: [], historyRecorded: false,
      });
      const res = await request(app, "POST", "/api/automations/fire-rule/fire", { eventName: "run" });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ruleId: "fire-rule", executionId: "run-1", success: true, historyRecorded: false });
    });

    it("persists and fires a constrained stateSet without accepting an arbitrary topic", async () => {
      mockEngine.getRule.mockReturnValue({
        id: "fire-rule", topic: "sensors/temp", name: "Fire Me", action: vi.fn(),
      });

      const res = await request(app, "POST", "/api/automations/fire-rule/fire", {
        stateSet: { key: "mode", value: "auto" },
      });

      expect(res.status).toBe(200);
      expect(mockStateStore.set).toHaveBeenCalledWith("fire-rule", "mode", "auto");
      expect(mockStateStore.getAll("fire-rule")).toEqual({ mode: "auto" });
      expect(mockEngine.fire).toHaveBeenCalledWith("fire-rule", expect.objectContaining({
        topic: "ui/fire-rule/state-set",
        deviceId: "ui-fire-rule",
        state: { key: "mode", value: "auto" },
      }));
    });

    it("keeps a saved setting when the subsequent Logic run cannot start", async () => {
      mockEngine.getRule.mockReturnValue({ id: "fire-rule", topic: "sensors/temp", action: vi.fn() });
      mockEngine.fire.mockImplementationOnce(async () => {
        expect(mockStateStore.getAll("fire-rule")).toEqual({ mode: "auto" });
        return { executionId: "", success: false, commandResults: [], failureReason: "Queue full" };
      });

      const res = await request(app, "POST", "/api/automations/fire-rule/fire", {
        stateSet: { key: "mode", value: "auto" },
      });

      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ success: false, failureReason: "Queue full" });
      expect(mockStateStore.getAll("fire-rule")).toEqual({ mode: "auto" });
    });

    it("rejects an unqualified manual fire for a non-admin interact caller", async () => {
      mockEngine.getRule.mockReturnValue({
        id: "fire-rule", topic: "sensors/temp", name: "Fire Me", action: vi.fn(),
      });

      const res = await request(app, "POST", "/api/automations/fire-rule/fire", { value: 42 });

      expect(res.status).toBe(403);
      expect(mockEngine.fire).not.toHaveBeenCalled();
    });

    it("rejects arbitrary context override for a non-admin interact caller", async () => {
      mockEngine.getRule.mockReturnValue({
        id: "fire-rule", topic: "sensors/temp", name: "Fire Me", action: vi.fn(),
      });

      const res = await request(app, "POST", "/api/automations/fire-rule/fire", {
        context: { topic: "forged/topic", state: { armed: true } },
      });

      expect(res.status).toBe(403);
      expect(mockEngine.fire).not.toHaveBeenCalled();
    });

    it("treats a context-named field as payload when a safe eventName is present", async () => {
      mockEngine.getRule.mockReturnValue({
        id: "fire-rule", topic: "sensors/temp", name: "Fire Me", action: vi.fn(),
      });

      const res = await request(app, "POST", "/api/automations/fire-rule/fire", {
        eventName: "inspect",
        context: { note: "payload, not trigger context" },
      });

      expect(res.status).toBe(200);
      expect(mockEngine.fire).toHaveBeenCalledWith("fire-rule", expect.objectContaining({
        topic: "ui/fire-rule/inspect",
        state: { context: { note: "payload, not trigger context" } },
      }));
    });

    it("rejects a stateSet key longer than the state route allows", async () => {
      mockEngine.getRule.mockReturnValue({
        id: "fire-rule", topic: "sensors/temp", name: "Fire Me", action: vi.fn(),
      });

      const res = await request(app, "POST", "/api/automations/fire-rule/fire", {
        stateSet: { key: "k".repeat(201), value: 1 },
      });

      expect(res.status).toBe(400);
      expect(mockStateStore.set).not.toHaveBeenCalled();
      expect(mockEngine.fire).not.toHaveBeenCalled();
    });

    it("rejects a stateSet that omits its value", async () => {
      mockEngine.getRule.mockReturnValue({
        id: "fire-rule", topic: "sensors/temp", name: "Fire Me", action: vi.fn(),
      });

      const res = await request(app, "POST", "/api/automations/fire-rule/fire", {
        stateSet: { key: "mode" },
      });

      expect(res.status).toBe(400);
      expect(mockStateStore.set).not.toHaveBeenCalled();
      expect(mockEngine.fire).not.toHaveBeenCalled();
    });
  });

  // ─── GET /api/automations/:id/state ──────────────────────────────────────

  describe("GET /api/automations/:id/state", () => {
    it("should return empty object when no state exists", async () => {
      mockDb._rows.push({ id: "rule-1", name: "Rule 1", trigger_topic: "t", enabled: 1, created_at: 1000 });
      const res = await request(app, "GET", "/api/automations/rule-1/state");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({});
    });

    it("should return state key-value pairs for a rule", async () => {
      mockDb._rows.push({ id: "rule-1", name: "Rule 1", trigger_topic: "t", enabled: 1, created_at: 1000 });
      mockStateStore.getAll.mockReturnValue({ counter: 5, lastRun: "2024-01-01" });

      const res = await request(app, "GET", "/api/automations/rule-1/state");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ counter: 5, lastRun: "2024-01-01" });
    });
  });

  // ─── PUT /api/automations/:id/state ──────────────────────────────────────

  describe("PUT /api/automations/:id/state", () => {
    it("should set a state key-value pair and return success", async () => {
      const res = await request(app, "PUT", "/api/automations/rule-1/state", {
        key: "counter",
        value: 10,
      });
      expect(res.status).toBe(200);
      expect((res.body as any).success).toBe(true);
      expect(mockStateStore.set).toHaveBeenCalledWith("rule-1", "counter", 10);
    });

    it("should return 400 when key is missing", async () => {
      const res = await request(app, "PUT", "/api/automations/rule-1/state", {
        value: 10,
      });
      expect(res.status).toBe(400);
    });
  });

  // ─── DELETE /api/automations/:id/state/:key ──────────────────────────────

  describe("DELETE /api/automations/:id/state/:key", () => {
    it("broadcasts one scoped deletion even if the request is repeated", async () => {
      mockStateStore.set("rule-1", "counter", null);
      mockStateStore.set("rule-2", "counter", 42);
      vi.mocked(eventBus.emit).mockClear();
      const path = "/api/automations/rule-1/state/counter";
      for (let i = 0; i < 2; i++) {
        const res = await request(app, "DELETE", path);
        expect(res.status).toBe(200);
        expect(res.body).toEqual({ success: true });
        expect(vi.mocked(eventBus.emit).mock.calls).toStrictEqual([
          [AUTOMATION_STATE_CHANGE, { ruleId: "rule-1", key: "counter", deleted: true }],
        ]);
      }
      expect(mockStateStore.delete).toHaveBeenCalledWith("rule-1", "counter");
      expect(mockStateStore.getAll("rule-1")).toEqual({});
      expect(mockStateStore.getAll("rule-2")).toEqual({ counter: 42 });
      expect(mockEngine.fire).not.toHaveBeenCalled();
      expect(mockCommandService.execute).not.toHaveBeenCalled();
    });
  });

  // ─── GET /api/automations/:id/ui-module ──────────────────────────────────

  describe("GET /api/automations/:id/ui-module", () => {
    it("should return 404 when rule does not exist", async () => {
      const res = await request(app, "GET", "/api/automations/nonexistent/ui-module");
      expect(res.status).toBe(404);
      expect((res.body as any).error).toBe("Automation rule not found");
    });

    it("should return 404 when rule has no compiled UI", async () => {
      mockDb._rows.push({
        id: "no-ui-rule",
        name: "No UI",
        trigger_topic: "sensors/temp",
        condition_type: null,
        condition_value: null,
        action_type: "publish",
        action_target: "devices/light/set",
        action_params: "{}",
        rule_type: "form",
        script_source: null,
        compiled_js: null,
        structured_metadata: null,
        ui_source: null,
        compiled_ui: null,
        trigger_type: "mqtt",
        cron_expression: null,
        enabled: 1,
        created_at: 1000,
        revision: 1,
      });

      const res = await request(app, "GET", "/api/automations/no-ui-rule/ui-module");
      expect(res.status).toBe(404);
      expect((res.body as any).error).toBe("No compiled UI module");
    });

    it("should return compiled UI as JavaScript when available", async () => {
      mockDb._rows.push({
        id: "ui-rule",
        name: "UI Rule",
        trigger_topic: "sensors/temp",
        condition_type: null,
        condition_value: null,
        action_type: "publish",
        action_target: "devices/light/set",
        action_params: "{}",
        rule_type: "script",
        script_source: "export default function() {}",
        compiled_js: "compiled",
        structured_metadata: null,
        ui_source: "const App = () => <div/>",
        compiled_ui: "const App = () => React.createElement('div')",
        trigger_type: "mqtt",
        cron_expression: null,
        enabled: 1,
        created_at: 1000,
        revision: 1,
      });

      const res = await request(app, "GET", "/api/automations/ui-rule/ui-module");
      expect(res.status).toBe(200);
      expect(res.contentType).toContain("javascript");
      expect(res.body).toBe("const App = () => React.createElement('div')");
    });
  });
});

type DatabaseType = Database.Database;

// ─── loadUiRules tests ─────────────────────────────────────────────────────

describe("loadUiRules", () => {
  it("loads enabled rules from database and registers them in engine", () => {
    const mockEngine = createMockEngine();
    const mockDeviceRegistry = createMockRegistry();
    const mockCommandService = createMockCommandService();
    const mockConditionRegistry = createMockConditionRegistry();

    const rows = [
      {
        id: "rule-1",
        name: "Form Rule",
        trigger_topic: "sensors/temp",
        condition_type: null,
        condition_value: null,
        action_type: "publish",
        action_target: "devices/light/set",
        action_params: '{"state":"on"}',
        rule_type: "form",
        script_source: null,
        compiled_js: null,
        structured_metadata: null,
        ui_source: null,
        compiled_ui: null,
        trigger_type: "mqtt",
        cron_expression: null,
        enabled: 1,
        created_at: 1000,
        revision: 1,
      },
      {
        id: "rule-2",
        name: "Script Rule",
        trigger_topic: "home/#",
        condition_type: null,
        condition_value: null,
        action_type: "script",
        action_target: "",
        action_params: "{}",
        rule_type: "script",
        script_source: "log.info('hi')",
        compiled_js: "compiled_code",
        structured_metadata: null,
        ui_source: null,
        compiled_ui: null,
        trigger_type: "mqtt",
        cron_expression: null,
        enabled: 1,
        created_at: 2000,
      },
    ];

    // Startup lists the automations, then reads each row by id.
    const mockDb = {
      prepare: vi.fn(() => ({
        all: vi.fn(() => rows),
        get: vi.fn((id: string) => rows.find((r) => r.id === id)),
      })),
    };

    loadUiRules(
      mockEngine as unknown as AutomationEngine,
      mockDb as unknown as DatabaseType,
      mockDeviceRegistry as unknown as DeviceRegistry,
      mockCommandService as unknown as CommandService,
      mockConditionRegistry as unknown as ConditionRegistry,
    );

    expect(mockEngine.register).toHaveBeenCalledTimes(2);
  });

  it("does nothing when no enabled rules exist", () => {
    const mockEngine = createMockEngine();
    const mockDeviceRegistry = createMockRegistry();
    const mockCommandService = createMockCommandService();

    const mockDb = {
      prepare: vi.fn(() => ({
        all: vi.fn(() => []),
      })),
    };

    loadUiRules(
      mockEngine as unknown as AutomationEngine,
      mockDb as unknown as DatabaseType,
      mockDeviceRegistry as unknown as DeviceRegistry,
      mockCommandService as unknown as CommandService,
    );

    expect(mockEngine.register).not.toHaveBeenCalled();
  });
});
