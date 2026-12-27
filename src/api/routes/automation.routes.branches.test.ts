// src/api/routes/automation.routes.branches.test.ts — the decision paths the
// happy-path route suite does not reach.
//
// automation.routes.test.ts covers the contract: create, update, delete, toggle,
// fire, read. This file covers the branches either side of those — trigger-config
// resolution for every trigger type, the PATCH-style field merges, the fallbacks
// for rows written before a column existed, and the failure paths of each route.
//
// Two of these are not merely uncovered but untested behaviour: `shared-state`
// trigger validation has no route-level test at all, and neither does the
// Automation Project sub-resource.
//
// Deliberately NOT tested here: `if (!name)` in POST, `if (!key)` in PUT state and
// the trigger-type membership check in resolveTriggerConfig. Zod rejects all three
// before the handler runs, so they are unreachable through HTTP and only
// defensible as defence in depth. Reaching them would mean bypassing the schema,
// which would test a request the server cannot receive.

import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { describe, it, expect, beforeEach, afterAll, vi, type Mock } from "vitest";
import express from "express";
import { createAutomationRouteServices, createRuleRows } from "../../__test-helpers__/route-services.js";
import { passThrough, passthroughGuard, permissiveResolver, denyingResolver } from "../../__test-helpers__/route-permissions.js";
import { request, objectBody, objectRows } from "../../__test-helpers__/route-request.js";
import type { AutomationProject, CompiledAutomationProject } from "../../automations/automation-project.js";
import { createAutomationRoutes, loadUiRules } from "./automation.routes.js";
import { errorHandler } from "../middleware/error-handler.js";
import {
  AutomationProjectCompileError,
  compileAutomationProject,
  readAutomationProject,
  saveAutomationProject,
} from "../../automations/automation-project.js";
import { buildSnippetCatalog } from "../../automations/snippet-catalog.js";
import { transpileUi } from "../../automations/transpiler.js";
import type { CommandHistoryStore } from "../../automations/command-history-store.js";
import { createBuiltinConditionRegistry } from "../../automations/condition-registry.js";
import type { ConnectorRegistry } from "../../connectors/connector-registry.js";
import type { PermissionResolver } from "../../auth/permission-resolver.js";

vi.mock("../../logger.js", () => ({
  default: { info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() },
}));

// Auth is exercised by the resource-authorization suites. Here every guard is a
// passthrough and `req.user` is injected per test, so a route's own admin/read
// decisions are what is under test.
vi.mock("../../auth/auth-middleware.js", () => ({
  authenticate: passThrough,
  requireAdmin: passThrough,
  requireTabPermission: passthroughGuard,
}));

vi.mock("../../automations/transpiler.js", () => ({
  transpile: vi.fn((source: string) => ({ success: true, js: `compiled:${source}` })),
  transpileUi: vi.fn((source: string) => ({ success: true, js: `ui-compiled:${source}` })),
}));

// Real esbuild compilation is covered by the Automation Project compiler suite.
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
      const logicSource = project.files.find(f => f.path === logicEntry)?.content ?? "";
      return {
        api: null,
        events: null,
        compiledJs: `compiled:${logicSource}`,
        compiledUi: null,
        logicSource,
        uiSource: null,
        files: project.files,
        logicEntry,
        uiEntry: null,
      };
    }),
    saveAutomationProject: vi.fn(),
    readAutomationProject: vi.fn(() => null),
  };
});

vi.mock("../../automations/structured-metadata-extractor.js", () => ({
  extractStructuredMetadata: vi.fn(() => ({ actions: [], triggers: [] })),
}));

vi.mock("../../automations/snippet-catalog.js", () => ({
  buildSnippetCatalog: vi.fn(() => [{ id: "snippet-1", label: "Test Snippet" }]),
}));

vi.mock("../../automations/cron-utils.js", () => ({
  isValidCron: vi.fn((expr: string) => expr === "* * * * *" || expr === "0 9 * * *"),
}));

// ─── Harness ─────────────────────────────────────────────────────────────────

function storedProject() {
  return {
    automationId: "rule-script", revision: 1, legacyProjection: false,
    files: [{ path: "logic/index.ts", content: "x" }], logicEntry: "logic/index.ts", uiEntry: null,
  };
}

type Row = Record<string, unknown>;

/** A stored form rule with every column the routes read. */
function formRow(overrides: Row = {}): Row {
  return {
    id: "rule-form",
    name: "Stored Name",
    trigger_topic: "sensor/stored",
    condition_type: "value_above",
    condition_value: "10",
    action_type: "publish",
    action_target: "cmnd/stored",
    action_params: JSON.stringify({ payload: "ON" }),
    rule_type: "form",
    script_source: null,
    compiled_js: null,
    structured_metadata: null,
    ui_source: "stored-ui",
    compiled_ui: "stored-compiled-ui",
    trigger_type: "mqtt",
    cron_expression: null,
    authored_unrestricted: 0,
    owner_tab_id: "tab-1",
    enabled: 1,
    created_at: 1000,
    revision: 1,
    ...overrides,
  };
}

/** A stored script rule with a compiled runtime projection. */
function scriptRow(overrides: Row = {}): Row {
  return formRow({
    id: "rule-script",
    rule_type: "script",
    script_source: "export default () => {}",
    compiled_js: "compiled:stored",
    ui_source: null,
    compiled_ui: null,
    action_type: "script",
    action_target: "",
    action_params: "{}",
    ...overrides,
  });
}

// A real directory, because the routes ask the filesystem whether the type
// documents exist rather than taking a flag for it.
const typesDir = fs.mkdtempSync(path.join(os.tmpdir(), "aeolus-routes-types-"));
const sandboxTypesFile = path.join(typesDir, "sandbox-types.d.ts");
fs.writeFileSync(sandboxTypesFile, "declare const devices: unknown;");
const missingTypesDir = fs.mkdtempSync(path.join(os.tmpdir(), "aeolus-routes-notypes-"));
const sandboxOnlyFile = path.join(missingTypesDir, "sandbox-types.d.ts");
fs.writeFileSync(sandboxOnlyFile, "declare const state: unknown;");

afterAll(() => {
  fs.rmSync(typesDir, { recursive: true, force: true });
  fs.rmSync(missingTypesDir, { recursive: true, force: true });
});

describe("automation.routes — decision paths", () => {
  let rules: ReturnType<typeof createRuleRows>;
  let services: ReturnType<typeof createAutomationRouteServices>;
  let engine: typeof services.engine;
  let commandHistoryStore: { listForRule: Mock<CommandHistoryStore["listForRule"]> };
  let user: express.Request["user"];

  interface AppOptions {
    sandboxTypesPath?: string;
    connectorRegistry?: ConnectorRegistry;
    withStateStore?: boolean;
    withCommandHistory?: boolean;
    resolver?: PermissionResolver;
  }

  /** Build an app whose optional collaborators match what the test is about. */
  function buildApp(options: AppOptions = {}): express.Express {
    const app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      if (user) req.user = user;
      next();
    });
    app.use(
      "/api/automations",
      createAutomationRoutes(
        engine,
        rules.db,
        services.registry,
        services.commands,
        services.executionLog,
        options.sandboxTypesPath ?? "",
        passthroughGuard,
        options.resolver ?? permissiveResolver,
        options.connectorRegistry,
        options.withStateStore === false
          ? undefined
          : services.stateStore,
        createBuiltinConditionRegistry(),
        options.withCommandHistory === false ? undefined : commandHistoryStore,
      ),
    );
    app.use(errorHandler);
    return app;
  }

  beforeEach(() => {
    vi.clearAllMocks();
    rules = createRuleRows();
    services = createAutomationRouteServices(["rule-a", "rule-a", "rule-b"]);
    engine = services.engine;
    commandHistoryStore = { listForRule: vi.fn<CommandHistoryStore["listForRule"]>(() => []) };
    user = undefined;
    vi.mocked(readAutomationProject).mockReturnValue(null);
    vi.mocked(transpileUi).mockReturnValue({ success: true, js: "ui-compiled" });
  });

  // ─── Snippets and type documents ───────────────────────────────────────────

  describe("editor support documents", () => {
    it("asks for the UI snippet catalog when the editor is in UI mode", async () => {
      const connectorRegistry = services.modules;
      const res = await request(buildApp({ connectorRegistry }), "GET", "/api/automations/snippets?mode=ui");
      expect(res.status).toBe(200);
      expect(buildSnippetCatalog).toHaveBeenCalledWith(connectorRegistry, "ui");
    });

    it("treats any other mode as Logic rather than guessing", async () => {
      const connectorRegistry = services.modules;
      await request(buildApp({ connectorRegistry }), "GET", "/api/automations/snippets?mode=nonsense");
      expect(buildSnippetCatalog).toHaveBeenCalledWith(connectorRegistry, "logic");
    });

    it("serves the sandbox type document as plain text", async () => {
      const res = await request(buildApp({ sandboxTypesPath: sandboxTypesFile }), "GET", "/api/automations/types");
      expect(res.status).toBe(200);
      expect(res.contentType).toContain("text/plain");
      expect(res.body).toContain("declare const devices");
    });

    it("resolves the UI type document beside the sandbox one", async () => {
      fs.writeFileSync(path.join(typesDir, "ui-types.d.ts"), "declare const aeolus: unknown;");
      const res = await request(buildApp({ sandboxTypesPath: sandboxTypesFile }), "GET", "/api/automations/ui-types");
      expect(res.status).toBe(200);
      expect(res.contentType).toContain("text/plain");
      expect(res.body).toContain("declare const aeolus");
    });

    it("reports UI types unavailable rather than serving the sandbox document in their place", async () => {
      // Sibling ui-types.d.ts deliberately absent: the path is derived by
      // substitution, so a missing sibling must not fall back to the file that
      // does exist.
      const res = await request(buildApp({ sandboxTypesPath: sandboxOnlyFile }), "GET", "/api/automations/ui-types");
      expect(res.status).toBe(500);
      expect(objectBody(res.body).error).toBe("UI type definitions not available");
    });
  });

  // ─── Automation Project sub-resource ───────────────────────────────────────

  describe("GET /:id/project", () => {
    it("404s when the automation has no authored project", async () => {
      const res = await request(buildApp(), "GET", "/api/automations/rule-script/project");
      expect(res.status).toBe(404);
      expect(objectBody(res.body).error).toBe("Automation rule not found");
    });

    it("403s a caller who may not read the automation, even though the project exists", async () => {
      vi.mocked(readAutomationProject).mockReturnValue(storedProject());
      const res = await request(
        buildApp({ resolver: denyingResolver }),
        "GET",
        "/api/automations/rule-script/project",
      );
      expect(res.status).toBe(403);
    });

    it("returns the authored file tree", async () => {
      const project = storedProject();
      vi.mocked(readAutomationProject).mockReturnValue(project);
      const res = await request(buildApp(), "GET", "/api/automations/rule-script/project");
      expect(res.status).toBe(200);
      expect(res.body).toEqual(project);
    });
  });

  describe("PUT /:id/project", () => {
    const project = { files: [{ path: "logic/index.ts", content: "export default () => {}" }] };

    it("404s for an automation that does not exist", async () => {
      const res = await request(buildApp(), "PUT", "/api/automations/missing/project", project, { ifMatch: 1 });
      expect(res.status).toBe(404);
    });

    it("refuses a form rule, which has no project to replace", async () => {
      rules.rows.push(formRow());
      const res = await request(buildApp(), "PUT", "/api/automations/rule-form/project", project, { ifMatch: 1 });
      expect(res.status).toBe(400);
      expect(objectBody(res.body).error).toContain("Only script automations");
    });

    it("requires If-Match before replacing an existing project", async () => {
      rules.rows.push(scriptRow());
      const res = await request(buildApp(), "PUT", "/api/automations/rule-script/project", project, { ifMatch: null });
      expect(res.status).toBe(428);
      expect(objectBody(res.body).error).toContain("If-Match");
      expect(saveAutomationProject).not.toHaveBeenCalled();
    });

    it("returns compiler diagnostics when the project does not compile", async () => {
      rules.rows.push(scriptRow());
      vi.mocked(compileAutomationProject).mockRejectedValueOnce(
        new AutomationProjectCompileError([{ line: 1, column: 1, message: "bad syntax" }]),
      );
      const res = await request(buildApp(), "PUT", "/api/automations/rule-script/project", project, { ifMatch: 1 });
      expect(res.status).toBe(400);
      expect(objectBody(res.body).details).toEqual([{ line: 1, column: 1, message: "bad syntax" }]);
      expect(saveAutomationProject).not.toHaveBeenCalled();
    });

    it("re-registers the rule after replacing the project", async () => {
      rules.rows.push(scriptRow());
      const res = await request(buildApp(), "PUT", "/api/automations/rule-script/project", project, { ifMatch: 1 });
      expect(res.status).toBe(200);
      expect(saveAutomationProject).toHaveBeenCalled();
      expect(engine.unregister).toHaveBeenCalledWith("rule-script");
      expect(engine.register).toHaveBeenCalledWith(expect.objectContaining({ condition: expect.any(Function) }));
    });

    it("leaves a disabled rule unregistered after replacing its project", async () => {
      rules.rows.push(scriptRow({ enabled: 0 }));
      const res = await request(buildApp(), "PUT", "/api/automations/rule-script/project", project, { ifMatch: 1 });
      expect(res.status).toBe(200);
      expect(engine.unregister).toHaveBeenCalledWith("rule-script");
      expect(engine.register).not.toHaveBeenCalled();
    });
  });

  // ─── Execution history ─────────────────────────────────────────────────────

  describe("GET /history", () => {
    it("applies a limit to a single automation's entries", async () => {
      const res = await request(buildApp(), "GET", "/api/automations/history?ruleId=rule-a&limit=1");
      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(1);
    });

    it("ignores a negative limit rather than returning an empty slice", async () => {
      const res = await request(buildApp(), "GET", "/api/automations/history?ruleId=rule-a&limit=-3");
      expect(res.status).toBe(200);
      expect(res.body).toHaveLength(2);
    });

    it("passes the limit straight to the log for an admin, who needs no read filtering", async () => {
      user = { userId: "admin-1", username: "admin", role: "admin", groupId: null };
      const res = await request(buildApp(), "GET", "/api/automations/history?limit=1");
      expect(res.status).toBe(200);
      expect(services.executionLog.list).toHaveBeenCalledWith(1);
    });
  });

  // ─── Command evidence bounds ───────────────────────────────────────────────

  describe("GET /:id/command-evidence", () => {
    it("403s a caller who may not read the automation", async () => {
      rules.rows.push(formRow());
      const res = await request(
        buildApp({ resolver: denyingResolver }),
        "GET",
        "/api/automations/rule-form/command-evidence",
      );
      expect(res.status).toBe(403);
    });

    it("defaults to 100 commands when no limit is given", async () => {
      rules.rows.push(formRow());
      const res = await request(buildApp(), "GET", "/api/automations/rule-form/command-evidence");
      expect(res.status).toBe(200);
      expect(objectBody(res.body).limit).toBe(100);
      expect(commandHistoryStore.listForRule).toHaveBeenCalledWith("rule-form", 100);
    });

    it("falls back to 100 for a limit that is not a number", async () => {
      rules.rows.push(formRow());
      const res = await request(buildApp(), "GET", "/api/automations/rule-form/command-evidence?limit=lots");
      expect(objectBody(res.body).limit).toBe(100);
    });

    it("clamps an oversized limit to the 200 ceiling", async () => {
      rules.rows.push(formRow());
      const res = await request(buildApp(), "GET", "/api/automations/rule-form/command-evidence?limit=5000");
      expect(objectBody(res.body).limit).toBe(200);
    });

    it("raises a zero limit to one rather than querying for nothing", async () => {
      rules.rows.push(formRow());
      const res = await request(buildApp(), "GET", "/api/automations/rule-form/command-evidence?limit=0");
      expect(objectBody(res.body).limit).toBe(1);
    });

    it("reports no commands when durable history is not wired", async () => {
      rules.rows.push(formRow());
      const res = await request(
        buildApp({ withCommandHistory: false }),
        "GET",
        "/api/automations/rule-form/command-evidence",
      );
      expect(res.status).toBe(200);
      expect(objectBody(res.body).commands).toEqual([]);
    });
  });

  // ─── Named triggers and UI modules ─────────────────────────────────────────

  it("fires a named trigger with an empty payload when the request carries no body", async () => {
    // No Content-Type, so express.json leaves req.body undefined — the route
    // must not publish `undefined` as the trigger payload.
    const res = await request(buildApp(), "POST", "/api/automations/trigger/gate-open", undefined, {
      omitContentType: true,
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ success: true, trigger: "gate-open" });
  });

  it("403s a UI module the caller may not read, without revealing whether one exists", async () => {
    rules.rows.push(formRow({ compiled_ui: "module-source" }));
    const res = await request(
      buildApp({ resolver: denyingResolver }),
      "GET",
      "/api/automations/rule-form/ui-module",
    );
    expect(res.status).toBe(403);
  });

  // ─── List projection ───────────────────────────────────────────────────────

  describe("GET / projection", () => {
    it("reads a row written before rule_type and trigger_type existed as a form/mqtt rule", async () => {
      rules.rows.push(formRow({ rule_type: null, trigger_type: null }));
      const res = await request(buildApp(), "GET", "/api/automations");
      expect(res.status).toBe(200);
      expect(objectRows(res.body)[0].ruleType).toBe("form");
      expect(objectRows(res.body)[0].triggerType).toBe("mqtt");
    });

    it("reports a script rule with no extracted metadata as structured null", async () => {
      rules.rows.push(scriptRow({ structured_metadata: null }));
      const res = await request(buildApp(), "GET", "/api/automations");
      expect(objectRows(res.body)[0].ruleType).toBe("script");
      expect(objectRows(res.body)[0].structured).toBeNull();
    });

    it("parses stored structured metadata for a script rule", async () => {
      rules.rows.push(scriptRow({ structured_metadata: JSON.stringify({ actions: ["publish"] }) }));
      const res = await request(buildApp(), "GET", "/api/automations");
      expect(objectRows(res.body)[0].structured).toEqual({ actions: ["publish"] });
    });
  });

  // ─── Trigger configuration ─────────────────────────────────────────────────

  describe("trigger configuration", () => {
    it("refuses a cron rule with no expression to run on", async () => {
      const res = await request(buildApp(), "POST", "/api/automations", {
        name: "Nightly",
        triggerType: "cron",
        ruleType: "form",
        actionType: "publish",
        actionTarget: "cmnd/x",
      });
      expect(res.status).toBe(400);
      expect(objectBody(res.body).error).toContain("cronExpression is required");
    });

    it("keeps the stored cron expression when an update omits it", async () => {
      rules.rows.push(formRow({ trigger_type: "cron", cron_expression: "0 9 * * *", trigger_topic: "" }));
      const res = await request(buildApp(), "PUT", "/api/automations/rule-form", { name: "Renamed" }, { ifMatch: 1 });
      expect(res.status).toBe(200);
      const write = rules.lastRun("UPDATE automation_rules SET name");
      expect(write?.args).toContain("0 9 * * *");
    });

    it("refuses a cron update whose stored expression is missing too", async () => {
      rules.rows.push(formRow({ trigger_type: "cron", cron_expression: null, trigger_topic: "" }));
      const res = await request(buildApp(), "PUT", "/api/automations/rule-form", { name: "Renamed" }, { ifMatch: 1 });
      expect(res.status).toBe(400);
      expect(objectBody(res.body).error).toContain("cronExpression is required");
    });

    it("stores a manual-only rule with no pattern at all", async () => {
      const res = await request(buildApp(), "POST", "/api/automations", {
        name: "Manual",
        triggerType: "none",
        ruleType: "form",
        actionType: "publish",
        actionTarget: "cmnd/x",
      });
      expect(res.status).toBe(200);
      const write = rules.lastRun("INSERT INTO automation_rules");
      expect(write?.args).toContain("none");
    });

    it("requires a Shared State pattern when the trigger type is shared-state", async () => {
      const res = await request(buildApp(), "POST", "/api/automations", {
        name: "Overview",
        triggerType: "shared-state",
        ruleType: "form",
        actionType: "publish",
        actionTarget: "cmnd/x",
      });
      expect(res.status).toBe(400);
      expect(objectBody(res.body).error).toContain("triggerTopic is required");
    });

    it("rejects a Shared State pattern that could never match a bucket/key path", async () => {
      const res = await request(buildApp(), "POST", "/api/automations", {
        name: "Overview",
        triggerType: "shared-state",
        triggerTopic: "bunker-summary/power/extra",
        ruleType: "form",
        actionType: "publish",
        actionTarget: "cmnd/x",
      });
      expect(res.status).toBe(400);
      expect(objectBody(res.body).error).toContain("at most two segments");
    });

    it("accepts a wildcard Shared State pattern and stores it in the trigger column", async () => {
      const res = await request(buildApp(), "POST", "/api/automations", {
        name: "Overview",
        triggerType: "shared-state",
        triggerTopic: "bunker-summary/#",
        ruleType: "form",
        actionType: "publish",
        actionTarget: "cmnd/x",
      });
      expect(res.status).toBe(200);
      const write = rules.lastRun("INSERT INTO automation_rules");
      expect(write?.args).toContain("bunker-summary/#");
      expect(write?.args).toContain("shared-state");
    });

    it("keeps the stored trigger pattern when an update omits it", async () => {
      rules.rows.push(formRow({ trigger_topic: "sensor/kept" }));
      const res = await request(buildApp(), "PUT", "/api/automations/rule-form", { name: "Renamed" }, { ifMatch: 1 });
      expect(res.status).toBe(200);
      expect(rules.lastRun("UPDATE automation_rules SET name")?.args).toContain("sensor/kept");
    });
  });

  // ─── Script rule updates ───────────────────────────────────────────────────

  describe("PUT /:id on a script rule", () => {
    it("refuses a single-blob UI source, which belongs to the Project", async () => {
      rules.rows.push(scriptRow());
      const res = await request(buildApp(), "PUT", "/api/automations/rule-script", {
        uiSource: "export default () => null;",
      }, { ifMatch: 1 });
      expect(res.status).toBe(400);
      expect(objectBody(res.body).error).toContain("Automation Project");
    });

    it("keeps the stored runtime projection when the update carries no project", async () => {
      rules.rows.push(scriptRow());
      const res = await request(buildApp(), "PUT", "/api/automations/rule-script", { name: "Renamed" }, { ifMatch: 1 });
      expect(res.status).toBe(200);
      expect(compileAutomationProject).not.toHaveBeenCalled();
      expect(saveAutomationProject).not.toHaveBeenCalled();
      expect(rules.lastRun("UPDATE automation_rules SET name")?.args).toContain("compiled:stored");
    });

    it("returns compiler diagnostics and writes nothing when the project fails to compile", async () => {
      rules.rows.push(scriptRow());
      vi.mocked(compileAutomationProject).mockRejectedValueOnce(
        new AutomationProjectCompileError([{ line: 1, column: 1, message: "unexpected token" }]),
      );
      const res = await request(buildApp(), "PUT", "/api/automations/rule-script", {
        project: { files: [{ path: "logic/index.ts", content: "!!" }] },
      }, { ifMatch: 1 });
      expect(res.status).toBe(400);
      expect(objectBody(res.body).details).toEqual([{ line: 1, column: 1, message: "unexpected token" }]);
      expect(rules.lastRun("UPDATE automation_rules SET name")).toBeUndefined();
    });

    it("refuses an update to a script rule that has no compiled runtime to keep", async () => {
      rules.rows.push(scriptRow({ script_source: null, compiled_js: null }));
      const res = await request(buildApp(), "PUT", "/api/automations/rule-script", { name: "Renamed" }, { ifMatch: 1 });
      expect(res.status).toBe(400);
      expect(objectBody(res.body).error).toContain("no compiled Automation Project runtime projection");
    });

    it("keeps the stored name when the update omits one", async () => {
      rules.rows.push(scriptRow());
      const res = await request(buildApp(), "PUT", "/api/automations/rule-script", { triggerTopic: "sensor/new" }, { ifMatch: 1 });
      expect(res.status).toBe(200);
      expect(rules.lastRun("UPDATE automation_rules SET name")?.args).toContain("Stored Name");
    });

    it("leaves a disabled script rule unregistered after an update", async () => {
      rules.rows.push(scriptRow({ enabled: 0 }));
      const res = await request(buildApp(), "PUT", "/api/automations/rule-script", { name: "Renamed" }, { ifMatch: 1 });
      expect(res.status).toBe(200);
      expect(engine.register).not.toHaveBeenCalled();
    });
  });

  // ─── Form rule updates ─────────────────────────────────────────────────────

  describe("PUT /:id on a form rule", () => {
    it("keeps the stored name and action target when the update omits them", async () => {
      rules.rows.push(formRow());
      const res = await request(buildApp(), "PUT", "/api/automations/rule-form", { triggerTopic: "sensor/new" }, { ifMatch: 1 });
      expect(res.status).toBe(200);
      const args = rules.lastRun("UPDATE automation_rules SET name")?.args;
      expect(args).toContain("Stored Name");
      expect(args).toContain("cmnd/stored");
    });

    it("preserves an omitted condition and clears one sent as null", async () => {
      rules.rows.push(formRow());
      await request(buildApp(), "PUT", "/api/automations/rule-form", { name: "Keep" }, { ifMatch: 1 });
      expect(rules.lastRun("UPDATE automation_rules SET name")?.args).toContain("value_above");

      const cleared = await request(buildApp(), "PUT", "/api/automations/rule-form", { name: "Clear", conditionType: null }, { ifMatch: 1 });
      expect(cleared.status).toBe(200);
      const args = rules.lastRun("UPDATE automation_rules SET name")?.args;
      expect(args).not.toContain("value_above");
      expect(args).toContain(null);
    });

    it("clears the UI source when an empty string is sent", async () => {
      rules.rows.push(formRow());
      const res = await request(buildApp(), "PUT", "/api/automations/rule-form", { uiSource: "" }, { ifMatch: 1 });
      expect(res.status).toBe(200);
      const args = rules.lastRun("UPDATE automation_rules SET name")?.args;
      expect(args).not.toContain("stored-ui");
      expect(transpileUi).not.toHaveBeenCalled();
    });

    it("keeps the stored UI source when the field is whitespace only", async () => {
      rules.rows.push(formRow());
      const res = await request(buildApp(), "PUT", "/api/automations/rule-form", { uiSource: "   " }, { ifMatch: 1 });
      expect(res.status).toBe(200);
      expect(rules.lastRun("UPDATE automation_rules SET name")?.args).toContain("stored-ui");
      expect(transpileUi).not.toHaveBeenCalled();
    });

    it("returns TSX diagnostics when the submitted UI source does not compile", async () => {
      rules.rows.push(formRow());
      vi.mocked(transpileUi).mockReturnValue({
        success: false,
        errors: [{ line: 1, column: 8, message: "unterminated JSX" }],
      });
      const res = await request(buildApp(), "PUT", "/api/automations/rule-form", {
        uiSource: "export default () => <div>",
      }, { ifMatch: 1 });
      expect(res.status).toBe(400);
      const body = objectBody(res.body);
      expect(body.error).toBe("TSX compilation failed");
      expect(body.details).toEqual([{ line: 1, column: 8, message: "unterminated JSX" }]);
    });

    it("leaves a disabled form rule unregistered after an update", async () => {
      rules.rows.push(formRow({ enabled: 0 }));
      const res = await request(buildApp(), "PUT", "/api/automations/rule-form", { name: "Renamed" }, { ifMatch: 1 });
      expect(res.status).toBe(200);
      expect(engine.register).not.toHaveBeenCalled();
    });
  });

  // ─── Fire context modes ────────────────────────────────────────────────────

  describe("POST /:id/fire", () => {
    beforeEach(() => {
      user = { userId: "admin-1", username: "admin", role: "admin", groupId: null };
      vi.mocked(engine.getRule).mockReturnValue({ id: "rule-form", name: "Stored Name", topic: "sensor/stored", action: vi.fn() });
    });

    it("uses a supplied context verbatim, attributing it to the rule's UI", async () => {
      const res = await request(buildApp(), "POST", "/api/automations/rule-form/fire", {
        context: { topic: "custom/topic", state: { value: 42 } },
      });
      expect(res.status).toBe(200);
      expect(engine.fire).toHaveBeenCalledWith(
        "rule-form",
        expect.objectContaining({ topic: "custom/topic", deviceId: "ui-rule-form", state: { value: 42 } }),
      );
    });

    it("defaults a supplied context with no state to an empty record", async () => {
      await request(buildApp(), "POST", "/api/automations/rule-form/fire", {
        context: { topic: "custom/topic" },
      });
      expect(engine.fire).toHaveBeenCalledWith("rule-form", expect.objectContaining({ state: {} }));
    });

    it("rejects even an admin context override when no topic is supplied", async () => {
      const res = await request(buildApp(), "POST", "/api/automations/rule-form/fire", { context: { state: { a: 1 } } });
      expect(res.status).toBe(400);
      expect(engine.fire).not.toHaveBeenCalled();
    });

    it("surfaces the failure reason when the execution did not succeed", async () => {
      vi.mocked(engine.fire).mockResolvedValue({
        executionId: "exec-2",
        success: false,
        failureReason: "sandbox timeout",
        commandResults: [],
      });
      const res = await request(buildApp(), "POST", "/api/automations/rule-form/fire", {});
      expect(res.status).toBe(200);
      const body = objectBody(res.body);
      expect(body.success).toBe(false);
      expect(body.failureReason).toBe("sandbox timeout");
    });
  });

  // ─── Automation state without a store ──────────────────────────────────────

  describe("state endpoints without a state store", () => {
    it("reports empty state rather than failing", async () => {
      rules.rows.push(formRow());
      const res = await request(buildApp({ withStateStore: false }), "GET", "/api/automations/rule-form/state");
      expect(res.status).toBe(200);
      expect(res.body).toEqual({});
    });

    it("refuses a write it cannot persist", async () => {
      rules.rows.push(formRow());
      const res = await request(buildApp({ withStateStore: false }), "PUT", "/api/automations/rule-form/state", {
        key: "mode",
        value: "auto",
      });
      expect(res.status).toBe(400);
      expect(objectBody(res.body).error).toBe("State store not available");
    });

    it("reports a delete as done when there is nothing to delete from", async () => {
      const res = await request(
        buildApp({ withStateStore: false }),
        "DELETE",
        "/api/automations/rule-form/state/mode",
      );
      expect(res.status).toBe(200);
      expect(res.body).toEqual({ success: true });
    });
  });

  // ─── Public-demo allowlist ─────────────────────────────────────────────────

  describe("PATCH /:id/demo-access", () => {
    it("404s for an automation that does not exist", async () => {
      const res = await request(buildApp(), "PATCH", "/api/automations/missing/demo-access", {
        fireEvents: ["start"],
      });
      expect(res.status).toBe(404);
    });

    it("stores the declared allowlist", async () => {
      rules.rows.push(formRow());
      const res = await request(buildApp(), "PATCH", "/api/automations/rule-form/demo-access", {
        writableStateKeys: ["mode"],
        fireEvents: ["start"],
      });
      expect(res.status).toBe(200);
      const write = rules.lastRun("SET demo_access");
      expect(write?.args[0]).toBe(JSON.stringify({ writableStateKeys: ["mode"], fireEvents: ["start"] }));
    });

    it("clears the allowlist when neither field is declared", async () => {
      rules.rows.push(formRow());
      const res = await request(buildApp(), "PATCH", "/api/automations/rule-form/demo-access", {});
      expect(res.status).toBe(200);
      expect(rules.lastRun("SET demo_access")?.args[0]).toBeNull();
    });
  });

  // ─── Startup registration fallbacks ────────────────────────────────────────

  describe("loadUiRules", () => {
    it("registers a row written before trigger_type existed as an mqtt rule", () => {
      rules.rows.push(formRow({ trigger_type: null, cron_expression: null }));
      loadUiRules(
        engine,
        rules.db,
        services.registry,
        services.commands,
        createBuiltinConditionRegistry(),
      );
      expect(engine.register).toHaveBeenCalledWith(
        expect.objectContaining({ id: "rule-form", triggerType: "mqtt", cronExpression: undefined, condition: expect.any(Function) }),
      );
    });

    it("registers a manual-only row with an empty pattern it can never match", () => {
      rules.rows.push(formRow({ trigger_topic: "", trigger_type: "none" }));
      loadUiRules(
        engine,
        rules.db,
        services.registry,
        services.commands,
        createBuiltinConditionRegistry(),
      );
      expect(engine.register).toHaveBeenCalledWith(expect.objectContaining({ topic: "", triggerType: "none", condition: expect.any(Function) }));
    });
  });
});
