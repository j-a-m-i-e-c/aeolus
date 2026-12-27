// src/api/routes/automation.routes.test.ts — Unit tests for automation REST API routes

import { describe, it, expect, beforeEach, vi, type Mock } from "vitest";
import express from "express";
import { createAutomationRouteServices, createRuleRows } from "../../__test-helpers__/route-services.js";
import { passThrough, passthroughGuard, permissiveResolver } from "../../__test-helpers__/route-permissions.js";
import { request, objectBody, objectRows } from "../../__test-helpers__/route-request.js";
import type { AutomationProject, CompiledAutomationProject } from "../../automations/automation-project.js";
import { createAutomationRoutes, loadUiRules } from "./automation.routes.js";
import { errorHandler } from "../middleware/error-handler.js";
import { MachineAccessError } from "../../access/service.js";
import { AUTOMATION_STATE_CHANGE, eventBus } from "../../core/event-bus.js";
import type { CommandHistoryStore } from "../../automations/command-history-store.js";
import { ConditionRegistry } from "../../automations/condition-registry.js";
import type { ProjectApiStore } from "../../project-api/publication-store.js";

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
  authenticate: passThrough,
  requireAdmin: passThrough,
  requireTabPermission: passthroughGuard,
}));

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
    compileAutomationProject: vi.fn(async (project: AutomationProject): Promise<CompiledAutomationProject> => {
      const logicEntry = project.logicEntry || "logic/index.ts";
      const uiEntry = project.uiEntry ?? null;
      const logicSource = project.files.find(file => file.path === logicEntry)?.content ?? "";
      const uiSource = uiEntry ? project.files.find(file => file.path === uiEntry)?.content ?? null : null;
      return {
        api: null,
        events: null,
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

// Keep event names and types in sync with the real bus. No listeners run here.
vi.mock("../../core/event-bus.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../core/event-bus.js")>();
  return { ...original, eventBus: { emit: vi.fn<typeof original.eventBus.emit>() } };
});

// ─── Test Suite ──────────────────────────────────────────────────────────────

describe("automation.routes", () => {
  let app: express.Express;
  let rules: ReturnType<typeof createRuleRows>;
  let services: ReturnType<typeof createAutomationRouteServices>;
  let mockEngine: typeof services.engine;
  let mockStateStore: typeof services.stateStore;
  let mockCommandHistoryStore: { listForRule: Mock<CommandHistoryStore["listForRule"]> };

  function buildApp(projectApis?: Pick<ProjectApiStore, "deleteWithAutomation" | "disableAutomation">) {
    const app = express();
    app.use(express.json());
    if (projectApis) {
      app.use((req, _res, next) => {
        req.user = { userId: "u-admin", username: "admin", role: "admin", groupId: null };
        next();
      });
    }
    app.use("/api/automations", createAutomationRoutes(
      services.engine, rules.db, services.registry, services.commands,
      services.executionLog, "", passthroughGuard, permissiveResolver, undefined,
      services.stateStore, new ConditionRegistry(), mockCommandHistoryStore, projectApis,
    ));
    app.use(errorHandler);
    return app;
  }

  beforeEach(() => {
    rules = createRuleRows();
    services = createAutomationRouteServices(["rule-1", "rule-2"]);
    mockEngine = services.engine;
    mockStateStore = services.stateStore;
    mockCommandHistoryStore = { listForRule: vi.fn<CommandHistoryStore["listForRule"]>(() => []) };
    app = buildApp();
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
      expect(objectBody(res.body).error).toBe("Type definitions not available");
    });
  });

  // ─── GET /api/automations/history ────────────────────────────────────────

  describe("GET /api/automations/history", () => {
    it("should return all execution log entries", async () => {
      const res = await request(app, "GET", "/api/automations/history");
      expect(res.status).toBe(200);
      const body = objectRows(res.body);
      expect(body).toHaveLength(2);
      expect(body[0].id).toBe("log-1");
      expect(body[1].id).toBe("log-2");
    });

    it("should filter by ruleId when provided", async () => {
      const res = await request(app, "GET", "/api/automations/history?ruleId=rule-1");
      expect(res.status).toBe(200);
      expect(services.executionLog.getByRuleId).toHaveBeenCalledWith("rule-1");
    });

    it("should limit results when limit query param is provided", async () => {
      // Non-admin path (no req.user) filters by readable rule before applying the
      // limit, so the limit is enforced on the returned entries rather than passed
      // straight to executionLog.list().
      const res = await request(app, "GET", "/api/automations/history?limit=1");
      expect(res.status).toBe(200);
      expect(objectRows(res.body).length).toBe(1);
    });
  });

  // ─── GET /api/automations/:id/command-evidence ───────────────────────────

  describe("GET /api/automations/:id/command-evidence", () => {
    it("returns bounded durable evidence for the readable automation", async () => {
      rules.rows.push({ id: "rule-1" });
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
      rules.rows.push(dbRow);

      const res = await request(app, "GET", "/api/automations");
      expect(res.status).toBe(200);
      const body = objectRows(res.body);
      expect(body).toHaveLength(1);
      expect(body[0].id).toBe("db-rule-1");
      expect(body[0].source).toBe("ui");
      expect(body[0].ruleType).toBe("form");
      expect(body[0].actionType).toBe("publish");
      expect(body[0].actionParams).toEqual({ state: "on" });
    });

    it("returns hasUi for script rules without leaking authored UI source", async () => {
      rules.rows.push({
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
      const [rule] = objectRows(res.body);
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
      const body = objectBody(res.body);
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
      const body = objectBody(res.body);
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
      const body = objectBody(res.body);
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
      expect(objectBody(res.body).error).toContain("Invalid cron");
    });

    it("should return 400 when project is missing for script rules", async () => {
      const res = await request(app, "POST", "/api/automations", {
        name: "Script Rule",
        ruleType: "script",
      });
      expect(res.status).toBe(400);
      expect(objectBody(res.body).error).toContain("project");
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
      expect(objectBody(res.body).error).toContain("Automation Project");
    });

    it("should return 400 when actionType/actionTarget missing for form rules", async () => {
      const res = await request(app, "POST", "/api/automations", {
        name: "Form Rule",
        ruleType: "form",
        triggerTopic: "sensors/temp",
      });
      expect(res.status).toBe(400);
      expect(objectBody(res.body).error).toContain("actionType");
    });
  });

  // ─── PUT /api/automations/:id ────────────────────────────────────────────

  describe("PUT /api/automations/:id", () => {
    it("should return 404 when rule does not exist", async () => {
      const res = await request(app, "PUT", "/api/automations/nonexistent", {
        name: "Updated",
      }, { ifMatch: 1 });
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
      rules.rows.push(existingRule);

      const res = await request(app, "PUT", "/api/automations/rule-1", {
        name: "Updated Name",
      }, { ifMatch: 1 });
      expect(res.status).toBe(200);
      const body = objectBody(res.body);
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
      rules.rows.push(existingRule);

      const res = await request(app, "PUT", "/api/automations/script-1", {
        name: "Updated Script",
        project: {
          logicEntry: "logic/index.ts",
          uiEntry: null,
          files: [{ path: "logic/index.ts", content: "export default function updated() {}" }],
        },
      }, { ifMatch: 1 });
      expect(res.status).toBe(200);
      const body = objectBody(res.body);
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
      rules.rows.push({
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

      const res = await request(app, "DELETE", "/api/automations/rule-to-delete", undefined, { ifMatch: 1 });
      expect(res.status).toBe(200);
      expect(objectBody(res.body).success).toBe(true);
      expect(mockEngine.unregister).toHaveBeenCalledWith("rule-to-delete");
      // F2-T2: rows go in the delete transaction, then later writes are refused.
      expect(mockStateStore.deleteRows).toHaveBeenCalledWith("rule-to-delete");
      expect(mockStateStore.forgetDeleted).toHaveBeenCalledWith("rule-to-delete");
    });

    it("removes the automation's Project API with the deleting user recorded (ADR-0027)", async () => {
      rules.rows.push({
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
      const withApis = buildApp(projectApis);
      const res = await request(withApis, "DELETE", "/api/automations/rule-with-api", undefined, { ifMatch: 1 });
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
      rules.changes = 0;
    });

    it("refuses a form-rule update whose revision no longer matches", async () => {
      rules.rows.push({ ...formRule });

      const res = await request(app, "PUT", "/api/automations/rule-1", { name: "Updated Name" }, { ifMatch: 1 });

      expect(res.status).toBe(409);
      expect(mockEngine.register).not.toHaveBeenCalled();
    });

    it("refuses a script-rule update whose revision no longer matches", async () => {
      rules.rows.push({
        ...formRule,
        id: "script-1", rule_type: "script", action_type: "script", action_target: "",
        action_params: "{}", script_source: "export default function run() {}",
        compiled_js: "compiled:export default function run() {}",
      });

      const res = await request(app, "PUT", "/api/automations/script-1", {
        scriptSource: "export default function run() { log.info('v2'); }",
      }, { ifMatch: 1 });

      expect(res.status).toBe(409);
    });

    it("refuses a delete whose revision no longer matches and leaves the rule registered", async () => {
      rules.rows.push({ ...formRule, id: "rule-doomed" });

      const res = await request(app, "DELETE", "/api/automations/rule-doomed", undefined, { ifMatch: 1 });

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
      rules.rows.push({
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
      const body = objectBody(res.body);
      expect(body.success).toBe(true);
      expect(body.enabled).toBe(false);
      expect(mockEngine.unregister).toHaveBeenCalledWith("toggle-rule");
    });

    it("should enable a rule and return success", async () => {
      rules.rows.push({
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
      const body = objectBody(res.body);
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
      it("disables through the Project API store, so a served API's withdrawal is journaled; enabling does not", async () => {
        rules.rows.push({ ...rule });
        const projectApis = { deleteWithAutomation: vi.fn(), disableAutomation: vi.fn() };
        const withApis = buildApp(projectApis);
        expect((await request(withApis, "PATCH", "/api/automations/rule-with-api/toggle", { enabled: false })).status).toBe(200);
        expect(projectApis.disableAutomation).toHaveBeenCalledWith("rule-with-api", { actor: { userId: "u-admin", username: "admin" }, requestId: expect.any(String) });
        expect(mockEngine.unregister).toHaveBeenCalledWith("rule-with-api");
        projectApis.disableAutomation.mockClear();
        expect((await request(withApis, "PATCH", "/api/automations/rule-with-api/toggle", { enabled: true })).status).toBe(200);
        expect(projectApis.disableAutomation).not.toHaveBeenCalled();
      });

      it("leaves the automation running when the journal refuses the disable", async () => {
        rules.rows.push({ ...rule });
        const projectApis = {
          deleteWithAutomation: vi.fn(),
          disableAutomation: vi.fn(() => { throw new MachineAccessError("unavailable", "not recorded"); }),
        };
        const res = await request(buildApp(projectApis), "PATCH", "/api/automations/rule-with-api/toggle", { enabled: false });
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
      vi.mocked(mockEngine.getRule).mockReturnValue({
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
      const body = objectBody(res.body);
      expect(body.success).toBe(true);
      expect(body.ruleId).toBe("fire-rule");
      expect(body.executionId).toBe("mock-exec-id");
      expect(mockEngine.fire).toHaveBeenCalledWith("fire-rule", expect.objectContaining({
        topic: "ui/fire-rule/run",
        deviceId: "ui-fire-rule",
      }));
    });

    it("returns the Logic write warning even when the automation completes successfully", async () => {
      vi.mocked(mockEngine.getRule).mockReturnValue({ id: "fire-rule", topic: "sensors/temp", action: vi.fn() });
      vi.mocked(mockEngine.fire).mockResolvedValueOnce({
        executionId: "run-1", success: true, commandResults: [], dataWriteFailed: true,
      });
      const res = await request(app, "POST", "/api/automations/fire-rule/fire", { eventName: "run" });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ruleId: "fire-rule", executionId: "run-1", success: true, dataWriteFailed: true });
    });

    it("distinguishes a history write failure from an action failure", async () => {
      vi.mocked(mockEngine.getRule).mockReturnValue({ id: "fire-rule", topic: "sensors/temp", action: vi.fn() });
      vi.mocked(mockEngine.fire).mockResolvedValueOnce({
        executionId: "run-1", success: true, commandResults: [], historyRecorded: false,
      });
      const res = await request(app, "POST", "/api/automations/fire-rule/fire", { eventName: "run" });
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ ruleId: "fire-rule", executionId: "run-1", success: true, historyRecorded: false });
    });

    it("persists and fires a constrained stateSet without accepting an arbitrary topic", async () => {
      vi.mocked(mockEngine.getRule).mockReturnValue({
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
      vi.mocked(mockEngine.getRule).mockReturnValue({ id: "fire-rule", topic: "sensors/temp", action: vi.fn() });
      vi.mocked(mockEngine.fire).mockImplementationOnce(async () => {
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
      vi.mocked(mockEngine.getRule).mockReturnValue({
        id: "fire-rule", topic: "sensors/temp", name: "Fire Me", action: vi.fn(),
      });

      const res = await request(app, "POST", "/api/automations/fire-rule/fire", { value: 42 });

      expect(res.status).toBe(403);
      expect(mockEngine.fire).not.toHaveBeenCalled();
    });

    it("rejects arbitrary context override for a non-admin interact caller", async () => {
      vi.mocked(mockEngine.getRule).mockReturnValue({
        id: "fire-rule", topic: "sensors/temp", name: "Fire Me", action: vi.fn(),
      });

      const res = await request(app, "POST", "/api/automations/fire-rule/fire", {
        context: { topic: "forged/topic", state: { armed: true } },
      });

      expect(res.status).toBe(403);
      expect(mockEngine.fire).not.toHaveBeenCalled();
    });

    it("treats a context-named field as payload when a safe eventName is present", async () => {
      vi.mocked(mockEngine.getRule).mockReturnValue({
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
      vi.mocked(mockEngine.getRule).mockReturnValue({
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
      vi.mocked(mockEngine.getRule).mockReturnValue({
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
      rules.rows.push({ id: "rule-1", name: "Rule 1", trigger_topic: "t", enabled: 1, created_at: 1000 });
      const res = await request(app, "GET", "/api/automations/rule-1/state");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({});
    });

    it("should return state key-value pairs for a rule", async () => {
      rules.rows.push({ id: "rule-1", name: "Rule 1", trigger_topic: "t", enabled: 1, created_at: 1000 });
      vi.mocked(mockStateStore.getAll).mockReturnValue({ counter: 5, lastRun: "2024-01-01" });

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
      expect(objectBody(res.body).success).toBe(true);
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
      expect(services.commands.execute).not.toHaveBeenCalled();
    });
  });

  // ─── GET /api/automations/:id/ui-module ──────────────────────────────────

  describe("GET /api/automations/:id/ui-module", () => {
    it("should return 404 when rule does not exist", async () => {
      const res = await request(app, "GET", "/api/automations/nonexistent/ui-module");
      expect(res.status).toBe(404);
      expect(objectBody(res.body).error).toBe("Automation rule not found");
    });

    it("should return 404 when rule has no compiled UI", async () => {
      rules.rows.push({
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
      expect(objectBody(res.body).error).toBe("No compiled UI module");
    });

    it("should return compiled UI as JavaScript when available", async () => {
      rules.rows.push({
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

// ─── loadUiRules tests ─────────────────────────────────────────────────────

describe("loadUiRules", () => {
  it("loads enabled rules from database and registers them in engine", () => {
    const services = createAutomationRouteServices();
    const rules = createRuleRows();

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

    rules.rows.push(...rows);
    loadUiRules(
      services.engine, rules.db, services.registry, services.commands, new ConditionRegistry(),
    );
    expect(services.engine.register).toHaveBeenCalledTimes(2);
  });

  it("does nothing when no enabled rules exist", () => {
    const services = createAutomationRouteServices();
    const rules = createRuleRows();
    loadUiRules(services.engine, rules.db, services.registry, services.commands);
    expect(services.engine.register).not.toHaveBeenCalled();
  });
});
