// src/api/routes/automation.routes.ts — Automation rules CRUD

import { Router } from "express";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import { demoWriteRateLimiter, demoFireRateLimiter } from "../middleware/rate-limiter.js";
import type { Database as DatabaseType } from "better-sqlite3";
import type { AutomationEngine } from "../../automations/automation-engine.js";
import type { DeviceRegistry } from "../../core/device-registry.js";
import type { CommandService, ActionDescriptor } from "../../automations/command-service.js";
import type { ExecutionLog } from "../../automations/execution-log.js";
import type { CommandHistoryStore } from "../../automations/command-history-store.js";
import type { AutomationTriggerType, EventContext, NormalizedEvent, Rule } from "../../core/types.js";
import { AUTOMATION_TRIGGER_TYPES } from "../../core/types.js";
import { validateSharedStatePattern } from "../../shared-state/shared-state-limits.js";
import type { ConditionRegistry } from "../../automations/condition-registry.js";
import { transpileUi } from "../../automations/transpiler.js";
import type { EventContracts } from "../../automations/event-contracts.js";
import { compileAutomationProject, readAutomationProject, saveAutomationProject, AutomationProjectCompileError, type AutomationProject, type CompiledAutomationProject } from "../../automations/automation-project.js";
import type { DeploymentStore } from "../../project-deployments/deployment-store.js";
import { createActivationService, RestoreInProgressError, type ActivationService } from "../../project-deployments/activation-service.js";
import type { RoleBindings } from "../../project-package/role-bindings.js";
import { buildSnippetCatalog } from "../../automations/snippet-catalog.js";
import { isValidCron } from "../../automations/cron-utils.js";
import type { ConnectorRegistry } from "../../connectors/connector-registry.js";
import { BadRequestError, NotFoundError, ForbiddenError, ConflictError } from "../middleware/error-handler.js";
import { validate } from "../middleware/validate.js";
import { asyncHandler } from "../middleware/async-handler.js";
import { mutationIdFromRequest, PreconditionRequiredError, requireIfMatchRevision } from "../middleware/revision-precondition.js";
import { createAutomationBodySchema, updateAutomationBodySchema, automationProjectSchema, automationIdParamsSchema, toggleAutomationBodySchema, automationStateBodySchema, demoAccessBodySchema, AUTOMATION_STATE_KEY_MAX_LENGTH } from "../schemas/automation.schemas.js";
import { requireTabPermission, requireAdmin } from "../../auth/auth-middleware.js";
import type { RequestHandler } from "express";
import type { PermissionLevel } from "../../auth/permission-service.js";
import type { PermissionResolver } from "../../auth/permission-resolver.js";
import { eventBus, AUTOMATION_STATE_CHANGE, CONFIGURATION_INVALIDATED, DEVICE_STATE_CHANGE } from "../../core/event-bus.js";
import type { AutomationStateStore } from "../../automations/automation-state-store.js";
import type { ProjectApiStore } from "../../project-api/publication-store.js";
import logger from "../../logger.js";
import { deletionReductions } from "../../event-subscriptions/event-authority.js";
import { withEventReduction } from "../../event-subscriptions/subscription-store.js";
import { NO_REEVALUATION, planEventReductions, withDeploymentReevaluation } from "../../event-subscriptions/re-evaluation.js";

interface StoredRule {
  id: string;
  name: string;
  trigger_topic: string;
  condition_type: string | null;
  condition_value: string | null;
  action_type: string;
  action_target: string;
  action_params: string;
  rule_type: "form" | "script";
  script_source: string | null;
  compiled_js: string | null;
  structured_metadata: string | null;
  ui_source: string | null;
  compiled_ui: string | null;
  trigger_type: string | null;
  cron_expression: string | null;
  authored_unrestricted: number;
  owner_tab_id: string | null;
  enabled: number;
  created_at: number;
  revision: number;
}

/**
 * PATCH-style field merge: undefined (omitted) preserves the existing value;
 * null (explicit clear) stores null; any other value replaces.
 * Used for condition_type and condition_value so that an unrelated update never
 * silently erases a previously-authored setting.
 *
 * Requirements: 8.1–8.5 (pre-promotion-release-gates spec)
 */
function preserveOrReplace<T>(incoming: T | null | undefined, current: T | null): T | null {
  return incoming === undefined ? current : incoming;
}

export function createAutomationRoutes(
  engine: AutomationEngine,
  db: DatabaseType,
  registry: DeviceRegistry,
  commandService: CommandService,
  executionLog: ExecutionLog,
  sandboxTypesPath: string,
  requireAutomation: (level: PermissionLevel) => RequestHandler,
  resolver: PermissionResolver,
  connectorRegistry?: ConnectorRegistry,
  stateStore?: AutomationStateStore,
  conditionRegistry?: ConditionRegistry,
  commandHistoryStore?: Pick<CommandHistoryStore, "listForRule">,
  projectApis?: Pick<ProjectApiStore, "deleteWithAutomation" | "disableAutomation">,
  /** Package role bindings (F1): enabling an automation needs every required role usable. */
  roleBindings?: Pick<RoleBindings, "activationProblems" | "isInstalledPackage" | "packageKinds">,
  /**
   * Deployment history (F2-D1): each save that changes deployable content records it in
   * the save's own transaction. A full history refuses the save (409 history-full).
   */
  deployments?: Pick<DeploymentStore, "capture">,
  /**
   * The one authority on what runs (F2-D2). Shared with startup in production; built
   * here from the same engine when a composition does not pass one.
   */
  activationService?: ActivationService,
): Router {
  const router = Router();
  const activation: ActivationService = activationService ?? createActivationService({
    db, engine, deployments,
    register: (row, generation, extras) => registerUiRule(engine, registry, commandService, row as StoredRule, conditionRegistry, generation, extras),
  });

  /** True when the requesting user may read the automation without a resource check. */
  function canReadAutomation(req: import("express").Request, id: string): boolean {
    if (req.user?.role === "admin") {
      return true;
    }
    return resolver.hasResourcePermission(req.user?.userId ?? "", "automation", id, "read");
  }

  /**
   * Guard mutation of an automation by its *authoring authority*, not just its
   * resource exposure. A non-admin holding `write` on a tab that exposes an
   * unrestricted (admin-authored / pre-scoping) automation must NOT be able to
   * modify, delete, or toggle it — otherwise they could replace its Logic and
   * inherit its system-wide authority (raw MQTT, every device, every collection,
   * outbound HTTP). Scoped automations carry `authored_unrestricted = 0` and
   * remain editable by a user with resource `write` on their owning/exposing tab.
   */
  function assertMayMutateAuthority(
    req: import("express").Request,
    existing: { authored_unrestricted?: number },
  ): void {
    if (existing.authored_unrestricted === 1 && req.user?.role !== "admin") {
      throw new ForbiddenError();
    }
  }

  /** GET /api/automations/snippets — return the snippet catalog */
  router.get("/snippets", (req, res) => {
    const mode = req.query.mode === "ui" ? "ui" : "logic";
    const catalog = connectorRegistry
      ? buildSnippetCatalog(connectorRegistry, mode)
      : [];
    res.json(catalog);
  });

  /** GET /api/automations/types — serve sandbox type definitions as text/plain */
  router.get("/types", asyncHandler((_req, res) => {
    if (!fs.existsSync(sandboxTypesPath)) {
      res.status(500).json({ error: "Type definitions not available", statusCode: 500 });
      return;
    }
    const content = fs.readFileSync(sandboxTypesPath, "utf-8");
    res.type("text/plain").send(content);
  }));

  /** GET /api/automations/ui-types — serve custom UI component type definitions as text/plain */
  router.get("/ui-types", asyncHandler((_req, res) => {
    // Resolve ui-types.d.ts relative to sandbox-types.d.ts (same directory)
    const uiTypesPath = sandboxTypesPath.replace("sandbox-types.d.ts", "ui-types.d.ts");
    if (!fs.existsSync(uiTypesPath)) {
      res.status(500).json({ error: "UI type definitions not available", statusCode: 500 });
      return;
    }
    const content = fs.readFileSync(uiTypesPath, "utf-8");
    res.type("text/plain").send(content);
  }));

  /** GET /api/automations/:id/project — authored multi-file source tree. */
  router.get("/:id/project", (req, res) => {
    const id = req.params.id as string;
    const project = readAutomationProject(db, id);
    if (!project) {
      res.status(404).json({ error: "Automation rule not found" });
      return;
    }
    if (!canReadAutomation(req, id)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    res.json(project);
  });

  /**
   * PUT /api/automations/:id/project — compile and atomically replace a project.
   * The authored file tree is persisted separately while the existing
   * automation_rules compiled columns remain the runtime projection.
   */
  router.put("/:id/project", requireAutomation("write"), validate({ body: automationProjectSchema, params: automationIdParamsSchema }), asyncHandler(async (req, res) => {
    const id = req.params.id as string;
    const existing = queryRuleById(db, id);
    if (!existing) throw new NotFoundError(`Automation rule ${id} not found`);
    assertMayMutateAuthority(req, existing);
    if (existing.rule_type !== "script") throw new BadRequestError("Only script automations can use Automation Projects");
    const expectedRevision = requireIfMatchRevision(req);

    let compiled: Awaited<ReturnType<typeof compileAutomationProject>>;
    try {
      compiled = await compileAutomationProject(req.body as AutomationProject);
    } catch (error) {
      if (error instanceof AutomationProjectCompileError) {
        throw compilationError("Automation Project compilation failed", error.details);
      }
      throw error;
    }

    // F3-E2: the approvals this version ends, journaled with the save as one intent.
    const reevaluation = planEventReductions(db, id, compiled.events, Date.now(), req.user?.userId ?? "unknown", "save");
    withDeploymentReevaluation(db, reevaluation, () => {
      const updated = db.prepare(`UPDATE automation_rules
        SET script_source = ?, compiled_js = ?, structured_metadata = NULL,
            ui_source = ?, compiled_ui = ?, revision = revision + 1
        WHERE id = ? AND revision = ?`)
        .run(compiled.logicSource, compiled.compiledJs, compiled.uiSource, compiled.compiledUi, id, expectedRevision);
      if (updated.changes !== 1) {
        throw new ConflictError("This automation changed on the server while you were editing it");
      }
      saveAutomationProject(db, id, compiled);
      activation.commit(id, { origin: "source", actor: req.user?.userId ?? "unknown" });
    });

    const runtime = activation.reconcile(id);
    const updated = queryRuleById(db, id)!;
    eventBus.emit(CONFIGURATION_INVALIDATED, {
      resource: "automation",
      id,
      revision: updated.revision,
      mutationId: mutationIdFromRequest(req),
    });
    res.json({ success: true, id, project: readAutomationProject(db, id), runtime });
  }));

  /**
   * GET /api/automations/history — return execution log entries, filtered by
   * automation read permission. Admins see everything. A `ruleId` query targets
   * one automation and requires read on it (403 otherwise); the global list is
   * filtered to the automations the user can read, applying the read filter
   * BEFORE any `limit` so a non-admin still receives up to `limit` readable
   * entries.
   */
  router.get("/history", (req, res) => {
    const limit = req.query.limit !== undefined ? Number(req.query.limit) : undefined;
    const ruleId = req.query.ruleId as string | undefined;
    const isAdmin = req.user?.role === "admin";

    if (ruleId) {
      if (!canReadAutomation(req, ruleId)) {
        res.status(403).json({ error: "Forbidden" });
        return;
      }
      let entries = executionLog.getByRuleId(ruleId);
      if (limit !== undefined && limit >= 0) {
        entries = entries.slice(0, limit);
      }
      res.json(entries);
      return;
    }

    if (isAdmin) {
      res.json(executionLog.list(limit));
      return;
    }

    // Non-admin global list: filter to readable automations, then apply limit.
    const all = executionLog.list();
    const ruleIds = [...new Set(all.map((e) => e.ruleId))];
    const readable = new Set(
      resolver.filterByPermission(req.user?.userId ?? "", "automation", ruleIds, "read"),
    );
    let entries = all.filter((e) => readable.has(e.ruleId));
    if (limit !== undefined && limit >= 0) {
      entries = entries.slice(0, limit);
    }
    res.json(entries);
  });

  /**
   * GET /api/automations/:id/command-evidence — bounded durable command history
   * for one readable automation, including complete transition timelines.
   *
   * This is the platform-owned Evidence inspector surface. It intentionally lives
   * beside automation state/history rather than under the admin-only global
   * /api/commands route: a user who may read an automation may inspect what that
   * automation physically commanded, but gains no visibility into unrelated
   * automations, REST-origin commands, or system commands.
   */
  router.get("/:id/command-evidence", (req, res, next) => {
    const id = req.params.id as string;
    if (!queryRuleById(db, id)) {
      return next(new NotFoundError(`Automation rule ${id} not found`));
    }
    if (!canReadAutomation(req, id)) {
      return next(new ForbiddenError());
    }

    const rawLimit = req.query.limit === undefined ? 100 : Number(req.query.limit);
    const limit = Number.isFinite(rawLimit)
      ? Math.max(1, Math.min(200, Math.floor(rawLimit)))
      : 100;

    const commands = commandHistoryStore?.listForRule(id, limit) ?? [];
    return res.json({ commands, limit });
  });

  /**
   * POST /api/automations/trigger/:name — fire a named trigger event.
   *
   * A named trigger emits a global `service/trigger/{name}` event that any
   * automation can subscribe to, so the supplied tab was never tied to the
   * automations that actually run. `requireTabPermission("interact")` therefore
   * let any interact-permitted tab fire a trigger consumed by an automation
   * outside that tab. Until trigger→automation ownership is persisted and
   * authorized server-side, generic named triggers are admin-only (R3).
   */
  router.post("/trigger/:name", requireAdmin, (req, res) => {
    const { name } = req.params;
    const body = req.body ?? {};
    const firedAt = Date.now();

    const event: NormalizedEvent = {
      deviceId: "service-trigger",
      deviceType: "sensor",
      state: {
        triggerName: name,
        payload: body,
        firedAt,
      },
      topic: `service/trigger/${name}`,
      timestamp: firedAt,
      integration: "service",
    };

    eventBus.emit(DEVICE_STATE_CHANGE, event);

    logger.info({ triggerName: name }, "API trigger fired");
    res.json({ success: true, trigger: name });
  });

  /** GET /api/automations/:id/ui-module — serve compiled UI module as JavaScript */
  router.get("/:id/ui-module", (req, res) => {
    const id = req.params.id as string;
    const rule = queryRuleById(db, id);
    if (!rule) {
      res.status(404).json({ error: "Automation rule not found" });
      return;
    }
    // Existence checked above (404); resource read permission checked here (403).
    if (!canReadAutomation(req, id)) {
      res.status(403).json({ error: "Forbidden" });
      return;
    }
    if (!rule.compiled_ui) {
      res.status(404).json({ error: "No compiled UI module" });
      return;
    }
    // F2-D2: the UI belongs to one deployment generation. A client that asks for the
    // generation it is presenting gets 409 once another is active, so a mounted UI is
    // never served, or kept, as the active one after an activation. The module and the
    // generation are read synchronously together, so no activation falls between them.
    const generation = activation.activeGeneration(id);
    if (req.query.generation !== undefined) {
      const asked = Number(req.query.generation);
      if (!Number.isInteger(asked) || asked < 1) {
        res.status(400).json({ error: "generation must be a positive integer" });
        return;
      }
      if (generation !== null && asked !== generation) {
        res.status(409).json({ error: "This automation's UI has changed; reload it", details: { reason: "generation-changed", generation } });
        return;
      }
    }
    res.set("Content-Type", "application/javascript");
    res.set("Cache-Control", "no-cache");
    if (generation !== null) res.set("X-Aeolus-Deployment-Generation", String(generation));
    res.send(rule.compiled_ui);
  });

  /** GET /api/automations — list all UI rules (form + script) */
  router.get("/", (req, res) => {
    // UI-created rules from DB
    const rows = db.prepare("SELECT * FROM automation_rules ORDER BY created_at DESC").all() as StoredRule[];
    // With package support wired: which automations carry package metadata, and whether
    // they were installed from the Library, so the dashboard sends those to activation review.
    const packages = roleBindings?.packageKinds();
    // F2-D2: which deployment each runs, and whether its active source is running.
    const generations = activation.activeGenerations();
    const dbRules: Record<string, unknown>[] = [];
    for (const row of rows) {
      const ruleType = row.rule_type || "form";
      const triggerType = row.trigger_type || "mqtt";
      const cronExpression = row.cron_expression;
      const entry: Record<string, unknown> = {
        id: row.id,
        name: row.name,
        topic: row.trigger_topic,
        hasCondition: !!row.condition_type,
        source: "ui",
        ruleType,
        enabled: row.enabled === 1,
        triggerType,
        cronExpression: cronExpression || null,
        ownerTabId: row.owner_tab_id ?? null,
        authoredUnrestricted: row.authored_unrestricted === 1,
        hasUi: row.compiled_ui != null,
        // Required by every caller that mutates from the list: the dashboard's
        // delete/toggle and the showcase seeder both send it as If-Match. Omit
        // it and those requests present "undefined" and are refused.
        revision: row.revision,
      };
      if (packages) entry.package = packages.get(row.id) ?? null;
      entry.activeGeneration = generations.get(row.id) ?? null;
      entry.runtime = activation.status(row.id);
      if (ruleType === "form") {
        entry.actionType = row.action_type;
        entry.actionTarget = row.action_target;
        entry.actionParams = JSON.parse(row.action_params);
        entry.conditionType = row.condition_type;
        entry.conditionValue = row.condition_value;
      } else if (ruleType === "script") {
        entry.conditionType = row.condition_type;
        entry.conditionValue = row.condition_value;
        const rawMeta = row.structured_metadata;
        entry.structured = rawMeta ? JSON.parse(rawMeta) : null;
      }
      dbRules.push(entry);
    }

    // Admins see every rule; non-admins see only rules exposed by a tab their
    // group can reach at >= read.
    if (req.user?.role === "admin") {
      res.json(dbRules);
      return;
    }
    const readable = new Set(
      resolver.filterByPermission(
        req.user?.userId ?? "",
        "automation",
        dbRules.map((r) => r.id as string),
        "read",
      ),
    );
    res.json(dbRules.filter((r) => readable.has(r.id as string)));
  });

  /** POST /api/automations — create a new UI rule (form or script) */
  router.post("/", requireTabPermission("write"), validate({ body: createAutomationBodySchema }), asyncHandler(async (req, res) => {
    const { name, triggerTopic, ruleType, conditionType, conditionValue, actionType, actionTarget, actionParams, project, uiSource, triggerType: rawTriggerType, cronExpression } = req.body;

    if (!name) {
      throw new BadRequestError("name is required");
    }

    const { triggerType, effectiveTriggerTopic, effectiveCronExpression } =
      resolveTriggerConfig({ rawTriggerType, triggerTopic, cronExpression });

    const id = randomUUID();
    const now = Date.now();

    // Bind the automation's authorization scope from the caller's server-side
    // role. Admins author unrestricted (system-wide) automations; a non-admin
    // authors a scoped automation confined to the tab they named — the
    // `requireTabPermission("write")` guard already verified they hold write on
    // it, and that named tab is both the ownership binding and the authority
    // ceiling (it can never grant authority over another tab).
    const authoredUnrestricted = req.user?.role === "admin" ? 1 : 0;
    const ownerTabId =
      authoredUnrestricted === 1
        ? null
        : ((req.body?.tabId ?? req.query.tabId) as string);

    if (ruleType === "script") {
      if (uiSource !== undefined) {
        throw new BadRequestError("script UI source must be supplied through the Automation Project");
      }
      // Automation Projects are the only new script-authoring contract. Legacy
      // runtime columns remain as a projection for execution and upgrades, but
      // callers cannot create a second single-file authoring path.
      if (!project) {
        throw new BadRequestError("project is required for script rules");
      }
      let compiledProject: Awaited<ReturnType<typeof compileAutomationProject>>;
      try {
        compiledProject = await compileAutomationProject(project as AutomationProject);
      } catch (error) {
        if (error instanceof AutomationProjectCompileError) {
          throw compilationError("Automation Project compilation failed", error.details);
        }
        throw error;
      }
      const stored = db.transaction(() => {
        const inserted = insertScriptAutomation(db, {
          id, name, triggerTopic: effectiveTriggerTopic, triggerType, cronExpression: effectiveCronExpression,
          conditionType: conditionType || null, conditionValue: conditionValue || null,
          compiled: compiledProject, authoredUnrestricted, ownerTabId, enabled: true, now,
        });
        activation.commit(id, { origin: "created", actor: req.user?.userId ?? "unknown" });
        return inserted;
      })();

      const runtime = activation.reconcile(stored.id);

      eventBus.emit(CONFIGURATION_INVALIDATED, { resource: "automation", id, revision: 1, mutationId: mutationIdFromRequest(req) });
      logger.info({ ruleId: id, name, triggerTopic: effectiveTriggerTopic, ruleType: "script", ownerTabId }, "Script automation rule created");
      res.json({ success: true, id, revision: 1, ownerTabId, authoredUnrestricted: authoredUnrestricted === 1, runtime });
    } else {
      // Form rule (default). Legacy form rules may still pair a single UI
      // source blob; script rules use Automation Project UI exclusively.
      const { uiSourceValue, compiledUiValue } = resolveUiSource(uiSource);
      if (!actionType || !actionTarget) {
        throw new BadRequestError("actionType and actionTarget are required for form rules");
      }

      db.prepare(
        `INSERT INTO automation_rules (id, name, trigger_topic, condition_type, condition_value, action_type, action_target, action_params, rule_type, ui_source, compiled_ui, trigger_type, cron_expression, authored_unrestricted, owner_tab_id, enabled, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'form', ?, ?, ?, ?, ?, ?, 1, ?)`
      ).run(id, name, effectiveTriggerTopic, conditionType || null, conditionValue || null, actionType, actionTarget, JSON.stringify(actionParams || {}), uiSourceValue, compiledUiValue, triggerType, effectiveCronExpression, authoredUnrestricted, ownerTabId, now);

      // Form rules have no deployment history; they are registered from the stored row.
      const runtime = activation.reconcile(id);

      eventBus.emit(CONFIGURATION_INVALIDATED, { resource: "automation", id, revision: 1, mutationId: mutationIdFromRequest(req) });
      logger.info({ ruleId: id, name, triggerTopic: effectiveTriggerTopic, ownerTabId }, "Form automation rule created");
      res.json({ success: true, id, revision: 1, ownerTabId, authoredUnrestricted: authoredUnrestricted === 1, runtime });
    }
  }));

  /** PUT /api/automations/:id — update an existing UI rule */
  router.put("/:id", requireAutomation("write"), validate({ body: updateAutomationBodySchema, params: automationIdParamsSchema }), asyncHandler(async (req, res) => {
    const id = req.params.id as string;

    // Check rule exists
    const existing = queryRuleById(db, id);
    if (!existing) {
      throw new NotFoundError(`Automation rule ${id} not found`);
    }
    // A non-admin cannot edit an unrestricted automation's Logic/config and thereby
    // inherit its system-wide authority (audit Critical 1).
    assertMayMutateAuthority(req, existing);

    const { name, triggerTopic, conditionType, conditionValue, actionType, actionTarget, actionParams, project, uiSource, triggerType: rawTriggerType, cronExpression } = req.body;
    const expectedRevision = requireIfMatchRevision(req);

    const { triggerType, effectiveTriggerTopic, effectiveCronExpression } =
      resolveTriggerConfig({ rawTriggerType, triggerTopic, cronExpression }, existing);

    if (existing.rule_type === "script") {
      if (uiSource !== undefined) {
        throw new BadRequestError("script UI source must be supplied through the Automation Project");
      }
      let updatedSource = existing.script_source;
      let updatedUiSource = existing.ui_source;
      let compiledJs = existing.compiled_js;
      let compiledUi = existing.compiled_ui;
      let structuredJson = existing.structured_metadata;
      let compiledProject: Awaited<ReturnType<typeof compileAutomationProject>> | null = null;

      if (project) {
        try {
          compiledProject = await compileAutomationProject(project as AutomationProject);
        } catch (error) {
          if (error instanceof AutomationProjectCompileError) {
            throw compilationError("Automation Project compilation failed", error.details);
          }
          throw error;
        }
        updatedSource = compiledProject.logicSource;
        updatedUiSource = compiledProject.uiSource;
        compiledJs = compiledProject.compiledJs;
        compiledUi = compiledProject.compiledUi;
        structuredJson = null;
      }

      if (!updatedSource || !compiledJs) {
        throw new BadRequestError("script automation has no compiled Automation Project runtime projection");
      }

      // F3-E2: only a new project changes the contracts; anything else keeps them.
      const reevaluation = compiledProject
        ? planEventReductions(db, id, compiledProject.events, Date.now(), req.user?.userId ?? "unknown", "save")
        : NO_REEVALUATION;
      withDeploymentReevaluation(db, reevaluation, () => {
        const result = compiledProject
          ? db.prepare(
              `UPDATE automation_rules SET name = ?, trigger_topic = ?, condition_type = ?, condition_value = ?, script_source = ?, compiled_js = ?, structured_metadata = ?, ui_source = ?, compiled_ui = ?, trigger_type = ?, cron_expression = ?, revision = revision + 1 WHERE id = ? AND revision = ?`
            ).run(
              name || existing.name, effectiveTriggerTopic,
              preserveOrReplace(conditionType, existing.condition_type),
              preserveOrReplace(conditionValue, existing.condition_value),
              updatedSource, compiledJs, structuredJson, updatedUiSource, compiledUi,
              triggerType, effectiveCronExpression, id, expectedRevision,
            )
          : db.prepare(
              `UPDATE automation_rules SET name = ?, trigger_topic = ?, condition_type = ?, condition_value = ?, script_source = ?, compiled_js = ?, structured_metadata = ?, ui_source = ?, compiled_ui = ?, trigger_type = ?, cron_expression = ?, revision = revision + 1 WHERE id = ? AND revision = ?`
            ).run(
              name || existing.name, effectiveTriggerTopic,
              preserveOrReplace(conditionType, existing.condition_type),
              preserveOrReplace(conditionValue, existing.condition_value),
              updatedSource, compiledJs, structuredJson, updatedUiSource, compiledUi,
              triggerType, effectiveCronExpression, id, expectedRevision,
            );
        if (result.changes !== 1) {
          throw new ConflictError("This automation changed on the server while you were editing it");
        }
        if (compiledProject) saveAutomationProject(db, id, compiledProject);
        // A trigger or condition change is deployable too; a rename alone records nothing.
        activation.commit(id, { origin: "source", actor: req.user?.userId ?? "unknown" });
      });

      const runtime = activation.reconcile(id);
      const updated = queryRuleById(db, id)!;

      eventBus.emit(CONFIGURATION_INVALIDATED, { resource: "automation", id, revision: updated.revision, mutationId: mutationIdFromRequest(req) });
      logger.info({ ruleId: id, name: updated.name }, "Script automation rule updated");
      res.json({ success: true, id, revision: updated.revision, runtime });
    } else {
      // Form rule update. Script UI source comes only from its Project.
      const { uiSourceValue, compiledUiValue } = resolveUiSource(uiSource, existing);
      // Resolve the effective action target (use submitted or existing).
      const effectiveActionTarget = actionTarget || existing.action_target;

      const result = db.prepare(
        `UPDATE automation_rules SET name = ?, trigger_topic = ?, condition_type = ?, condition_value = ?, action_type = ?, action_target = ?, action_params = ?, ui_source = ?, compiled_ui = ?, trigger_type = ?, cron_expression = ?, revision = revision + 1 WHERE id = ? AND revision = ?`
      ).run(
        name || existing.name,
        effectiveTriggerTopic,
        preserveOrReplace(conditionType, existing.condition_type),   // Req 8.5
        preserveOrReplace(conditionValue, existing.condition_value), // Req 8.5
        actionType || existing.action_type,
        effectiveActionTarget,
        JSON.stringify(actionParams || JSON.parse(existing.action_params)),
        uiSourceValue,
        compiledUiValue,
        triggerType,
        effectiveCronExpression,
        id,
        expectedRevision,
      );
      if (result.changes !== 1) {
        throw new ConflictError("This automation changed on the server while you were editing it");
      }

      const runtime = activation.reconcile(id);
      const updated = queryRuleById(db, id)!;

      eventBus.emit(CONFIGURATION_INVALIDATED, { resource: "automation", id, revision: updated.revision, mutationId: mutationIdFromRequest(req) });
      logger.info({ ruleId: id, name: updated.name }, "Form automation rule updated");
      res.json({ success: true, id, revision: updated.revision, runtime });
    }
  }));

  /** DELETE /api/automations/:id — delete a UI rule */
  router.delete("/:id", requireAutomation("write"), asyncHandler((req, res) => {
    const id = req.params.id as string;
    const existing = queryRuleById(db, id);
    if (!existing) {
      throw new NotFoundError(`Automation rule ${id} not found`);
    }
    // A non-admin cannot delete an unrestricted automation (audit Critical 1).
    assertMayMutateAuthority(req, existing);
    const expectedRevision = requireIfMatchRevision(req);
    const tombstoneTabIds = new Set(
      (db.prepare(
        "SELECT tab_id AS tabId FROM automation_tab_assignments WHERE automation_id = ?",
      ).all(id) as Array<{ tabId: string }>).map((row) => row.tabId),
    );
    if (existing.owner_tab_id) tombstoneTabIds.add(existing.owner_tab_id);

    const deleteAutomation = () => {
      const deleted = db.prepare(
        "DELETE FROM automation_rules WHERE id = ? AND revision = ?",
      ).run(id, expectedRevision);
      if (deleted.changes !== 1) {
        throw new ConflictError("This automation changed on the server before it could be deleted");
      }
      // F2-T2: its state goes in the same commit as the automation.
      stateStore?.deleteRows(id);
    };
    // A published API goes with its automation, audited and journaled in this one
    // transaction; the foreign-key cascade alone would remove it without a record. Event
    // approvals it ends, as producer or subscriber, are in the same single intent (F3-E2):
    // the database refuses to delete an approved subscription without one.
    const events = deletionReductions(db, id, Date.now(), req.user?.userId ?? "unknown");
    if (projectApis) {
      projectApis.deleteWithAutomation(id, {
        actor: { userId: req.user?.userId ?? "unknown", username: req.user?.username ?? "unknown" },
        requestId: mutationIdFromRequest(req) ?? randomUUID(),
      }, deleteAutomation, events);
    } else {
      withEventReduction(db, events, () => deleteAutomation());
    }

    // After the commit, synchronously: no later write may recreate its state, and its
    // queued requests are dropped. A running execution finishes, refused every action
    // and write (F2-T1).
    stateStore?.forgetDeleted(id);
    activation.reconcile(id);
    eventBus.emit(CONFIGURATION_INVALIDATED, {
      resource: "automation", id, revision: null, deleted: true,
      tabIds: [...tombstoneTabIds],
      mutationId: mutationIdFromRequest(req),
    });
    logger.info({ ruleId: id, ruleType: existing.rule_type }, "Automation rule deleted");
    res.json({ success: true });
  }));

  /** PATCH /api/automations/:id/toggle — enable/disable a UI rule */
  router.patch("/:id/toggle", requireAutomation("write"), validate({ body: toggleAutomationBodySchema, params: automationIdParamsSchema }), asyncHandler((req, res) => {
    const id = req.params.id as string;
    const { enabled } = req.body;

    const existing = queryRuleById(db, id);
    if (!existing) {
      throw new NotFoundError(`Automation rule ${id} not found`);
    }
    // A non-admin cannot enable/disable an unrestricted automation (audit Critical 1).
    assertMayMutateAuthority(req, existing);
    // F2-D3: a restore holds it until it has drained, committed and reconciled.
    if (activation.restoring(id)) throw new RestoreInProgressError();

    if (!enabled && projectApis) {
      // Disabling stops a published API serving: journaled (H3a) when it has one.
      projectApis.disableAutomation(id, {
        actor: { userId: req.user?.userId ?? "unknown", username: req.user?.username ?? "unknown" },
        requestId: mutationIdFromRequest(req) ?? randomUUID(),
      });
    } else if (enabled) {
      // Enabling is a decision about one reviewed revision. If-Match is required to enable
      // an automation installed from a package, optional for every other automation (the
      // dashboard's list toggle sends none), and checked whenever it is sent. Disabling
      // never takes it.
      const expectedRevision = req.header("if-match") !== undefined ? requireIfMatchRevision(req) : undefined;
      if (expectedRevision === undefined && roleBindings?.isInstalledPackage(id)) {
        throw new PreconditionRequiredError("Enabling an installed package needs the reviewed revision as If-Match");
      }
      // The guard and the update run in one synchronous step: the revision, bindings and
      // package requirements are re-read from the database inside the transaction, and
      // the registry, which is in memory, cannot change between the check and the update.
      db.transaction(() => {
        if (expectedRevision !== undefined) {
          const current = (db.prepare("SELECT revision FROM automation_rules WHERE id = ?").get(id) as { revision: number }).revision;
          if (current !== expectedRevision) {
            const stale = new ConflictError("This automation changed after it was reviewed; review it again before enabling it");
            stale.details = { reason: "revision-changed", revision: current };
            throw stale;
          }
        }
        const problems = roleBindings?.activationProblems(id) ?? [];
        if (problems.length) {
          const refused = new ConflictError("This automation cannot be enabled until every required device role is bound to a device that can fill it");
          refused.details = { reason: "bindings-incomplete", problems };
          throw refused;
        }
        db.prepare("UPDATE automation_rules SET enabled = 1 WHERE id = ?").run(id);
      })();
      logger.info({ ruleId: id, actor: req.user?.userId }, "Automation enabled");
    } else {
      db.prepare("UPDATE automation_rules SET enabled = 0 WHERE id = ?").run(id);
    }

    // Enabling registers the verified active deployment; disabling unregisters and drops
    // queued requests. Running executions finish on their own source either way.
    const runtime = activation.reconcile(id);

    eventBus.emit(CONFIGURATION_INVALIDATED, { resource: "automation", id, revision: existing.revision, mutationId: mutationIdFromRequest(req) });
    res.json({ success: true, enabled: !!enabled, runtime });
  }));

  /** POST /api/automations/:id/fire — manually fire a specific automation rule */
  router.post("/:id/fire", demoFireRateLimiter, requireAutomation("interact"), asyncHandler(async (req, res) => {
    const id = req.params.id as string;
    const rule = engine.getRule(id);
    if (!rule) {
      throw new NotFoundError(`Automation rule ${id} not found or not enabled`);
    }

    // Build context from constrained interaction primitives. An interact user may
    // fire a named UI event or persist+fire a single state key, but cannot forge an
    // arbitrary topic/state envelope. Full context injection is reserved for admins
    // as an authoring/debug tool.
    const body = req.body ?? {};

    let context: EventContext;

    if (body.stateSet && typeof body.stateSet === "object") {
      const stateSet = body.stateSet as Record<string, unknown>;
      const key = stateSet.key;
      if (typeof key !== "string" || key.trim() === "") {
        throw new BadRequestError("stateSet.key is required and must be a string");
      }
      // Same bound as PUT /:id/state (automationStateBodySchema): the atomic
      // primitive must not be a looser way into the same store.
      if (key.length > AUTOMATION_STATE_KEY_MAX_LENGTH) {
        throw new BadRequestError(
          `stateSet.key exceeds the ${AUTOMATION_STATE_KEY_MAX_LENGTH}-character limit`,
        );
      }
      if (!Object.prototype.hasOwnProperty.call(stateSet, "value")) {
        throw new BadRequestError("stateSet.value is required");
      }
      if (!stateStore) {
        throw new BadRequestError("State store not available");
      }
      const value = stateSet.value;
      const changed = stateStore.set(id, key, value);
      if (changed) {
        eventBus.emit(AUTOMATION_STATE_CHANGE, { ruleId: id, key, value });
      }
      context = {
        topic: `ui/${id}/state-set`,
        deviceId: `ui-${id}`,
        state: { key, value },
        timestamp: Date.now(),
      };
    } else {
      const eventName = typeof body.eventName === "string" ? body.eventName.trim() : "";
      if (eventName) {
        // A named UI event is the normal interact-user primitive. Any field named
        // `context` here is ordinary payload data, never a trigger-context override.
        const { eventName: _discarded, ...statePayload } = body;
        context = {
          topic: `ui/${id}/${eventName}`,
          deviceId: `ui-${id}`,
          state: statePayload,
          timestamp: Date.now(),
        };
      } else if (body.context && typeof body.context === "object") {
        if (req.user?.role !== "admin") {
          throw new ForbiddenError("Arbitrary automation fire context requires admin access");
        }
        if (typeof body.context.topic !== "string" || body.context.topic.trim() === "") {
          throw new BadRequestError("context.topic is required for an admin context override");
        }
        context = {
          topic: body.context.topic,
          deviceId: `ui-${id}`,
          state: body.context.state ?? {},
          timestamp: Date.now(),
        };
      } else {
        if (req.user?.role !== "admin") {
          throw new ForbiddenError("Manual automation fire without a named UI event requires admin access");
        }
        context = {
          topic: rule.topic,
          deviceId: "manual-fire",
          state: body,
          timestamp: Date.now(),
        };
      }
    }

    // Fire through the engine (routes script rules through sandbox)
    const result = await engine.fire(id, context);

    logger.info({ ruleId: id, ruleName: rule.name }, "Automation rule manually fired");
    res.json({
      success: result.success,
      ruleId: id,
      executionId: result.executionId,
      ...(result.historyRecorded === false ? { historyRecorded: false } : {}),
      ...(result.dataWriteFailed ? { dataWriteFailed: true } : {}),
      ...(result.failureReason ? { failureReason: result.failureReason } : {}),
    });
  }));

  /** GET /api/automations/:id/state — return all state key-value pairs for a rule */
  router.get("/:id/state", (req, res, next) => {
    const id = req.params.id as string;
    // Existence before permission (404 before 403).
    if (!queryRuleById(db, id)) {
      return next(new NotFoundError(`Automation rule ${id} not found`));
    }
    if (!canReadAutomation(req, id)) {
      return next(new ForbiddenError());
    }
    const state = stateStore ? stateStore.getAll(id) : {};
    return res.json(state);
  });

  /** PUT /api/automations/:id/state — upsert a key-value pair, persist + broadcast */
  router.put("/:id/state", demoWriteRateLimiter, requireAutomation("interact"), validate({ body: automationStateBodySchema, params: automationIdParamsSchema }), asyncHandler((req, res) => {
    const id = req.params.id as string;
    const { key, value } = req.body;
    if (!key || typeof key !== "string") {
      throw new BadRequestError("key is required and must be a string");
    }
    if (!stateStore) {
      throw new BadRequestError("State store not available");
    }
    // Broadcast only a real change, matching the sandbox `state.set()` path. A
    // UI that re-submits the value it is already showing is not a state change.
    const changed = stateStore.set(id, key, value);
    if (changed) {
      eventBus.emit(AUTOMATION_STATE_CHANGE, { ruleId: id, key, value });
    }
    res.json({ success: true, changed });
  }));

  /** DELETE /api/automations/:id/state/:key — remove a single key-value pair */
  router.delete("/:id/state/:key", requireAutomation("interact"), asyncHandler((req, res) => {
    const id = req.params.id as string;
    const key = req.params.key as string;
    if (stateStore) {
      stateStore.delete(id, key);
    }
    res.json({ success: true });
  }));

  /**
   * PATCH /api/automations/:id/demo-access — set the per-rule public-demo
   * allowlist (public-demo-mode spec). Admin-only: this is demo configuration
   * authored by the Aeolus project (used by the demo seed), not runtime user
   * data. Stores the JSON on automation_rules.demo_access; passing an empty body
   * clears it.
   */
  router.patch("/:id/demo-access", requireAdmin, validate({ body: demoAccessBodySchema, params: automationIdParamsSchema }), asyncHandler((req, res) => {
    const id = req.params.id as string;
    if (!automationExists(db, id)) {
      throw new NotFoundError(`Automation rule ${id} not found`);
    }
    const { writableStateKeys, fireEvents } = req.body;
    const hasAny = writableStateKeys !== undefined || fireEvents !== undefined;
    const value = hasAny ? JSON.stringify({ writableStateKeys, fireEvents }) : null;
    db.prepare("UPDATE automation_rules SET demo_access = ? WHERE id = ?").run(value, id);
    res.json({ success: true });
  }));

  return router;
}

/** Query a single rule from the DB by ID */
function queryRuleById(db: DatabaseType, id: string): StoredRule | null {
  const row = db.prepare("SELECT * FROM automation_rules WHERE id = ?").get(id) as StoredRule | undefined;
  return row ?? null;
}

/**
 * Existence predicate for the automation authorization middleware. Kept in this
 * module so the middleware's 404 check and the handlers agree on whether a rule
 * exists.
 */
export function automationExists(db: DatabaseType, id: string): boolean {
  return queryRuleById(db, id) !== null;
}

/** Build a BadRequestError that carries transpiler diagnostics in `details`. */
function compilationError(message: string, details: unknown): BadRequestError {
  const err = new BadRequestError(message);
  err.details = details;
  return err;
}

export interface ResolvedTrigger {
  triggerType: string;
  effectiveTriggerTopic: string;
  effectiveCronExpression: string | null;
}

/**
 * Resolve and validate trigger configuration shared by create (POST) and
 * update (PUT). On update, pass `existing` so omitted fields fall back to the
 * stored rule's values. Throws BadRequestError on an invalid trigger type or
 * cron expression.
 */
export function resolveTriggerConfig(
  input: { rawTriggerType?: unknown; triggerTopic?: unknown; cronExpression?: unknown },
  existing?: StoredRule,
): ResolvedTrigger {
  const triggerType = (input.rawTriggerType as string) || existing?.trigger_type || "mqtt";
  if (!(AUTOMATION_TRIGGER_TYPES as readonly string[]).includes(triggerType)) {
    throw new BadRequestError(
      `triggerType must be one of: ${AUTOMATION_TRIGGER_TYPES.map((t) => `'${t}'`).join(", ")}`,
    );
  }

  const rawCron = input.cronExpression;

  if (triggerType === "cron") {
    const effectiveExpr = rawCron !== undefined ? rawCron : existing?.cron_expression;
    if (!effectiveExpr || typeof effectiveExpr !== "string" || !effectiveExpr.trim()) {
      throw new BadRequestError("cronExpression is required when triggerType is 'cron'");
    }
    if (!isValidCron(effectiveExpr)) {
      throw new BadRequestError("Invalid cron expression");
    }
  }

  if (triggerType === "cron") {
    return {
      triggerType,
      effectiveTriggerTopic: "",
      effectiveCronExpression: rawCron !== undefined
        ? (rawCron as string).trim()
        : (existing?.cron_expression || ""),
    };
  }

  // `events` (F3-E2-C3) is woken only by a trusted dispatch: it carries no pattern at all.
  if (triggerType === "none" || triggerType === "events") {
    return { triggerType, effectiveTriggerTopic: "", effectiveCronExpression: null };
  }

  // mqtt and shared-state both carry a pattern in `trigger_topic`. The column
  // name is historical: for shared-state it holds a `<bucket>/<key>` Shared State
  // path pattern, not an MQTT topic. Reusing the column avoids a migration purely
  // to rename a field, and the trigger type is what gives the pattern its meaning.
  const rawTopic = input.triggerTopic;
  const effectiveTriggerTopic = existing
    ? (rawTopic !== undefined ? (rawTopic as string) : existing.trigger_topic)
    : ((rawTopic && typeof rawTopic === "string") ? rawTopic.trim() : "");

  if (triggerType === "shared-state") {
    const pattern = effectiveTriggerTopic.trim();
    if (!pattern) {
      throw new BadRequestError(
        "triggerTopic is required when triggerType is 'shared-state' — give a Shared State path pattern such as 'bunker-summary/#'",
      );
    }
    const rejection = validateSharedStatePattern(pattern);
    if (rejection) throw new BadRequestError(rejection);
    return { triggerType, effectiveTriggerTopic: pattern, effectiveCronExpression: null };
  }

  return { triggerType, effectiveTriggerTopic, effectiveCronExpression: null };
}

interface ResolvedUi {
  uiSourceValue: string | null;
  compiledUiValue: string | null;
}

/**
 * Resolve `ui_source` / `compiled_ui` shared by create and update. On update,
 * pass `existing` so an omitted (or whitespace-only) uiSource keeps the stored
 * values, while an explicit "" or null clears them. Throws BadRequestError on
 * TSX compile failure.
 */
function resolveUiSource(uiSource: unknown, existing?: StoredRule): ResolvedUi {
  if (uiSource === "" || uiSource === null) {
    return { uiSourceValue: null, compiledUiValue: null };
  }

  if (typeof uiSource === "string" && uiSource.trim()) {
    const uiResult = transpileUi(uiSource);
    if (!uiResult.success) {
      throw compilationError("TSX compilation failed", uiResult.errors);
    }
    return { uiSourceValue: uiSource, compiledUiValue: uiResult.js };
  }

  // uiSource omitted or whitespace-only — keep existing (create resolves to null)
  return {
    uiSourceValue: existing?.ui_source ?? null,
    compiledUiValue: existing?.compiled_ui ?? null,
  };
}

export interface NewScriptAutomation {
  id: string;
  name: string;
  triggerTopic: string;
  triggerType: string;
  cronExpression: string | null;
  conditionType: string | null;
  conditionValue: string | null;
  compiled: CompiledAutomationProject;
  authoredUnrestricted: 0 | 1;
  ownerTabId: string | null;
  /** False inserts the automation disabled: nothing registers it until it is enabled. */
  enabled: boolean;
  now: number;
}

/**
 * Insert a script automation and its project, as `POST /api/automations` does. Registers
 * nothing: the caller decides whether to register it, and only an enabled one may be.
 * Run it inside the caller's transaction when other rows must commit with it. Returns the
 * stored row (revision 1).
 */
export function insertScriptAutomation(db: DatabaseType, input: NewScriptAutomation): StoredRule {
  const { compiled } = input;
  const enabled = input.enabled ? 1 : 0;
  db.prepare(
    `INSERT INTO automation_rules (id, name, trigger_topic, condition_type, condition_value, action_type, action_target, action_params, rule_type, script_source, compiled_js, structured_metadata, ui_source, compiled_ui, trigger_type, cron_expression, authored_unrestricted, owner_tab_id, enabled, created_at)
     VALUES (?, ?, ?, ?, ?, 'script', '', '{}', 'script', ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(input.id, input.name, input.triggerTopic, input.conditionType, input.conditionValue, compiled.logicSource, compiled.compiledJs,
    compiled.uiSource, compiled.compiledUi, input.triggerType, input.cronExpression, input.authoredUnrestricted, input.ownerTabId, enabled, input.now);
  saveAutomationProject(db, input.id, compiled);
  return {
    id: input.id, name: input.name, trigger_topic: input.triggerTopic,
    condition_type: input.conditionType, condition_value: input.conditionValue,
    action_type: "script", action_target: "", action_params: "{}",
    rule_type: "script", script_source: compiled.logicSource ?? null, compiled_js: compiled.compiledJs,
    structured_metadata: null, ui_source: compiled.uiSource, compiled_ui: compiled.compiledUi,
    trigger_type: input.triggerType, cron_expression: input.cronExpression,
    authored_unrestricted: input.authoredUnrestricted, owner_tab_id: input.ownerTabId,
    enabled, created_at: input.now, revision: 1,
  };
}

/** Convert a stored UI rule into a live automation rule and register it */
export function registerUiRule(
  engine: AutomationEngine,
  registry: DeviceRegistry,
  commandService: CommandService,
  stored: StoredRule,
  conditionRegistry?: ConditionRegistry,
  deploymentGeneration?: number,
  extras?: { eventContracts?: EventContracts | null; activationId?: number },
): void {
  const eventContracts = extras?.eventContracts;
  const activation = extras?.activationId !== undefined ? { activationId: extras.activationId } : {};
  // If trigger_topic is empty, the rule is manual-only — still register it
  // so it's accessible via getRule() for the /fire endpoint, but it will
  // never match any incoming event topic (empty string won't match).
  const effectiveTopic = stored.trigger_topic || "";

  // Determine trigger type and cron expression
  const triggerType = (stored.trigger_type as AutomationTriggerType) || "mqtt";
  const cronExpression = stored.cron_expression || undefined;

  // Build condition via the registry (falls back to undefined if type/value are null or unregistered)
  const condition = conditionRegistry
    ? conditionRegistry.buildCondition(stored.condition_type, stored.condition_value)
    : undefined;

  if (stored.rule_type === "script" && stored.compiled_js) {
    // Script rule — action runs compiled JS through the Sandbox
    const compiledJs = stored.compiled_js;
    const action = async (_context: EventContext) => {
      // Sandbox execution is handled by AutomationEngine in task 8.1
      logger.info({ ruleId: stored.id, name: stored.name }, "Script rule triggered (sandbox dispatch pending engine wiring)");
    };

    // Register with compiled_js attached so AutomationEngine can detect script rules
    const rule: Rule = {
      id: stored.id,
      topic: effectiveTopic,
      name: stored.name,
      condition,
      action,
      compiled_js: compiledJs,
      triggerType,
      cronExpression,
      ...(deploymentGeneration !== undefined ? { deploymentGeneration } : {}),
      ...(eventContracts ? { eventContracts } : {}),
      ...activation,
    };
    engine.register(rule);
  } else {
    // Form rule — dispatch through CommandService without a requested tier, so the
    // boundary resolves the highest tier the TARGET DEVICE can actually prove.
    const params = JSON.parse(stored.action_params);
    const action = async (_context: EventContext) => {
      const descriptor: ActionDescriptor = {
        type: stored.action_type,
        target: stored.action_target,
        params,
      };
      return commandService.execute(descriptor, stored.id);
    };

    engine.register({
      id: stored.id,
      topic: effectiveTopic,
      name: stored.name,
      condition,
      action,
      triggerType,
      cronExpression,
    });
  }
}

/**
 * Startup: register every enabled automation from its verified active deployment
 * (F2-D2). Fires nothing and replays nothing. Pass `activation` to share runtime status
 * with the routes; otherwise one is built for this engine.
 */
export function loadUiRules(
  engine: AutomationEngine,
  db: DatabaseType,
  registry: DeviceRegistry,
  commandService: CommandService,
  conditionRegistry?: ConditionRegistry,
  deployments?: Pick<DeploymentStore, "capture">,
  activation?: ActivationService,
): void {
  const service = activation ?? createActivationService({
    db, engine, deployments,
    register: (row, generation, extras) => registerUiRule(engine, registry, commandService, row as StoredRule, conditionRegistry, generation, extras),
  });
  service.startup();
}
