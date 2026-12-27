// src/api/routes/device.routes.ts — Device CRUD and action endpoints
//
// The device-action endpoint (POST /:id/action) routes every command through
// the CommandService — the single physical-command boundary — rather than
// calling ConnectorManager.executeAction() directly. This route is a
// Command_Source and therefore is NOT handed a ConnectorManager reference: the
// action catalog is served through a read-only `getActionCatalog` accessor
// bound from the manager at composition (unified-command-boundary, Req 2.1,
// 2.8, 3.1–3.6).

import { Router } from "express";
import type { Request, RequestHandler } from "express";
import { isReportTimeout, reportingSnapshot } from "../../core/device-reporting.js";
import type { DeviceRegistry } from "../../core/device-registry.js";
import type { CommandService } from "../../automations/command-service.js";
import { restSource } from "../../automations/command-service.js";
import type { CapabilityDescriptor } from "../../connectors/connector.interface.js";
import type { StateHistory } from "../../core/state-history.js";
import type { ActionResult } from "../../core/types.js";
import { config } from "../../config.js";
import { BadRequestError, ConflictError, NotFoundError, ForbiddenError } from "../middleware/error-handler.js";
import { asyncHandler } from "../middleware/async-handler.js";
import { httpStatusForCommandResult } from "./command-status.js";
import { validateAction } from "../middleware/validators.js";
import { previewMqttCommand } from "./mqtt-command-preview.js";
import { validateMqttCommandProfile } from "./mqtt-command-profile.js";
import { requireAdmin } from "../../auth/auth-middleware.js";
import type { PermissionLevel } from "../../auth/permission-service.js";
import type { PermissionResolver } from "../../auth/permission-resolver.js";
import logger from "../../logger.js";

import type { ConfirmationTier } from "../../automations/command-lifecycle.js";

/**
 * Race a promise against a timeout, resolving with `onTimeout()` if the promise
 * has not settled within `timeoutMs`. Never rejects on timeout; the in-flight
 * promise is left to settle on its own. Used to bound the REST device-action
 * route so a command still awaiting acknowledgement/observation cannot hang the
 * HTTP response (Req 3.6). The startup assertion `restActionTimeoutMs >=
 * maxConfirmTimeoutMs` guarantees this never preempts a legitimately-confirming
 * command (Req 3.7).
 */
export async function withTimeout<T>(
  promise: Promise<T>,
  timeoutMs: number,
  onTimeout: () => T,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<T>((resolve) => {
    timer = setTimeout(() => resolve(onTimeout()), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Device action types that manage the device on the external system rather than
 * operate it, and therefore require administrator access — consistent with the
 * permission model where `interact` means "operate the exposed interface" and
 * connector/system management is admin-only. These are filtered out of the
 * catalog served to non-admins and rejected before dispatch for non-admins.
 */
const ADMIN_ONLY_ACTIONS = new Set(["rename", "delete"]);

export function createDeviceRoutes(
  registry: DeviceRegistry,
  commandService: CommandService,
  getActionCatalog: (id: string) => CapabilityDescriptor[],
  requireDevice: (level: PermissionLevel) => RequestHandler,
  resolver: PermissionResolver,
  stateHistory?: StateHistory,
  getCompletionTierCapability?: (deviceId: string, observationAvailable?: boolean) => { resolved: boolean; tiers: ConfirmationTier[]; ceiling: ConfirmationTier | null },
): Router {
  const router = Router();

  // Use the same live exposure check for lists and command-topic comparisons.
  function visibleDevices(req: Request) {
    const all = registry.getAll();
    if (req.user?.role === "admin") return all;
    const readable = new Set(
      resolver.filterByPermission(req.user?.userId ?? "", "device", all.map((d) => d.id), "read"),
    );
    return all.filter((d) => readable.has(d.id));
  }

  router.get("/", (req, res) => {
    const now = Date.now();
    res.json(visibleDevices(req).map(device => reportingSnapshot(device, now)));
  });

  /**
   * GET /api/devices/:id — get single device. Existence is checked before
   * permission (404 before 403). Non-admins require >= `read` on a tab that
   * exposes the device.
   */
  router.get("/:id", (req, res, next) => {
    const id = req.params.id as string;
    const device = registry.getById(id);
    if (!device) {
      return next(new NotFoundError(`Device not found: ${id}`));
    }
    if (
      req.user?.role !== "admin" &&
      !resolver.hasResourcePermission(req.user?.userId ?? "", "device", id, "read")
    ) {
      return next(new ForbiddenError());
    }
    return res.json(reportingSnapshot(device, Date.now()));
  });

  router.put("/:id/reporting-timeout", requireAdmin, (req, res) => {
    const id = req.params.id as string;
    const device = registry.getById(id);
    if (!device) throw new NotFoundError(`Device not found: ${id}`);

    const { timeoutSeconds, expectedTimeoutSeconds }: Record<string, unknown> = req.body ?? {};
    if (timeoutSeconds !== null && !isReportTimeout(timeoutSeconds)) {
      throw new BadRequestError("Set timeoutSeconds to a whole number from 1 to 31536000, or null to turn the timeout off.");
    }
    if (expectedTimeoutSeconds !== null && !isReportTimeout(expectedTimeoutSeconds)) {
      throw new BadRequestError("Include the previous timeout as expectedTimeoutSeconds, or null if it was off.");
    }
    if ((device.reportTimeoutSeconds ?? null) !== expectedTimeoutSeconds) {
      throw new ConflictError("The reporting timeout changed. Review the current setting before saving again.");
    }

    registry.setReportingTimeout(id, timeoutSeconds);
    res.json({ deviceId: id, reportTimeoutSeconds: timeoutSeconds });
  });

  /** GET /api/devices/:id/actions — return the action catalog for a device (requires device read) */
  router.get("/:id/actions", requireDevice("read"), (req, res) => {
    const id = req.params.id as string;
    const device = registry.getById(id);
    if (!device) {
      res.status(404).json({ error: `Device not found: ${id}` });
      return;
    }

    // Resolve the catalog through the injected read-only accessor. The route is
    // a Command_Source and never holds a full ConnectorManager reference.
    const catalog = getActionCatalog(id);
    // Admin-management actions (rename/delete) are not part of the operate-level
    // catalog non-admins see, so the UI never offers them to an `interact` user.
    const visible =
      req.user?.role === "admin"
        ? catalog
        : catalog.filter((d) => !ADMIN_ONLY_ACTIONS.has(d.type));
    res.json(visible);
  });

  /** GET /api/devices/:id/completion-tiers — report the device's Capability_Ceiling (requires device read) (Req 2.6, 2.8, 7.6) */
  router.get("/:id/completion-tiers", requireDevice("read"), (req, res) => {
    if (!getCompletionTierCapability) {
      res.status(501).json({ error: "Completion tier capability not available" });
      return;
    }
    const id = req.params.id as string;
    const cap = getCompletionTierCapability(id);
    if (!cap.resolved) {
      res.status(404).json({ deviceId: id, resolved: false, availableTiers: [], ceiling: null, error: `Device not found: ${id}` });
      return;
    }
    res.json({ deviceId: id, resolved: true, availableTiers: cap.tiers, ceiling: cap.ceiling });
  });

  /** GET /api/devices/:id/history — get state history for a device (requires device read) */
  router.get("/:id/history", requireDevice("read"), (req, res, next) => {
    if (!stateHistory) {
      return res.json([]);
    }

    const id = req.params.id as string;
    const device = registry.getById(id);
    if (!device) {
      return next(new NotFoundError(`Device not found: ${id}`));
    }

    const from = req.query.from ? Number(req.query.from) : undefined;
    const to = req.query.to ? Number(req.query.to) : undefined;

    // Legacy range readers get all retained matches, even with a limit query.
    // Opt in separately to limit the indexed read before snapshots are decoded.
    if (req.query.rangeLimit !== undefined) {
      const limit = Number(req.query.rangeLimit);
      if (from === undefined || to === undefined || !Number.isSafeInteger(from) ||
          !Number.isSafeInteger(to) || from > to || !Number.isSafeInteger(limit) || limit < 1) {
        return next(new BadRequestError("Use integer from and to timestamps in order and a positive integer rangeLimit"));
      }
      return res.json(stateHistory.getHistoryRange(id, from, to, Math.min(limit, 500)));
    }

    if (from !== undefined && to !== undefined) {
      return res.json(stateHistory.getHistoryRange(id, from, to));
    }

    const limit = Math.min(Math.max(Number(req.query.limit) || 50, 1), 500);
    return res.json(stateHistory.getHistory(id, limit));
  });

  /**
   * DELETE /api/devices/:id/history — clear history for a specific device.
   * Destructive: gated behind `requireAdmin`. Finer-grained per-resource
   * authorization will arrive with the resource-authorization rework.
   */
  router.delete("/:id/history", requireAdmin, (req, res, next) => {
    if (!stateHistory) {
      return res.json({ success: true, deleted: 0 });
    }

    const id = req.params.id as string;
    const device = registry.getById(id);
    if (!device) {
      return next(new NotFoundError(`Device not found: ${id}`));
    }

    const deleted = stateHistory.clearDevice(id);
    logger.info({ deviceId: id, deleted }, "Cleared device state history");
    return res.json({ success: true, deleted });
  });

  /** DELETE /api/devices/history/all — clear ALL device history (destructive, admin-only) */
  router.delete("/history/all", requireAdmin, (_req, res) => {
    if (!stateHistory) {
      return res.json({ success: true, deleted: 0 });
    }

    const deleted = stateHistory.clearAll();
    logger.info({ deleted }, "Cleared all device state history");
    return res.json({ success: true, deleted });
  });

  /** POST /api/devices/:id/action — execute action on device via the CommandService */
  router.post("/:id/action", requireDevice("interact"), validateAction, asyncHandler(async (req, res) => {
    const id = req.params.id as string;

    // Admin-management actions (rename/delete the device on the external system)
    // require admin, even though ordinary operation is `interact`. This closes
    // the gap where an interact user could rename/delete a Hue light.
    if (ADMIN_ONLY_ACTIONS.has(req.body.type) && req.user?.role !== "admin") {
      throw new ForbiddenError("This action requires administrator access");
    }

    // Route through the single physical-command boundary. All device control
    // actions are normalized through the generic device_action handler so they
    // reach the device's Action_Catalog uniformly, regardless of action type
    // (pre-promotion-release-gates Req 2.1, 2.2, 2.3). Pass a rest source so
    // the scope resolver is not applied (Req 1.3, 1.4).
    const result = await withTimeout(
      commandService.execute(
        { type: "device_action", target: id, params: { actionType: req.body.type, ...(req.body.params ?? {}) } },
        restSource(),
      ),
      config.restActionTimeoutMs,
      (): ActionResult => ({
        success: false,
        lifecycleState: "TIMED_OUT",
        error: "Device command timed out",
      }),
    );

    if (result.success) {
      logger.info({ deviceId: id, action: req.body.type }, "Action executed");
    } else {
      logger.warn({ deviceId: id, action: req.body.type, error: result.error }, "Action failed");
    }

    // Map the outcome to an expressive HTTP status while keeping the full
    // Command_Result as the authoritative body (success / lifecycleState /
    // error). A timeout is 504, a rejection 4xx, a transport failure 5xx.
    res.status(httpStatusForCommandResult(result)).json(result);
  }));

  router.get("/:id/mqtt-command-preview", requireDevice("read"), (req, res, next) => {
    const id = req.params.id as string;
    const device = registry.getById(id);
    if (!device) return next(new NotFoundError(`Device not found: ${id}`));
    if (device.integration !== "mqtt") {
      return res.status(400).json({ error: "Command preview is only available for MQTT devices" });
    }
    const actions = getActionCatalog(id).map((action) => action.type);
    res.set("Cache-Control", "private, no-store");
    return res.json(previewMqttCommand(device, visibleDevices(req), actions));
  });

  /**
   * GET /api/devices/:id/mqtt-command-profile — read the generic MQTT command
   * profile for an MQTT device (phase-1 Req 2). Returns `null` when unset.
   * Requires device `read`; only MQTT devices carry a profile.
   */
  router.get("/:id/mqtt-command-profile", requireDevice("read"), (req, res, next) => {
    const id = req.params.id as string;
    const device = registry.getById(id);
    if (!device) {
      return next(new NotFoundError(`Device not found: ${id}`));
    }
    if (device.integration !== "mqtt") {
      return res.status(400).json({ error: "MQTT command profile is only available for MQTT devices" });
    }
    return res.json(device.mqttCommandProfile ?? null);
  });

  /**
   * PUT /api/devices/:id/mqtt-command-profile — create/replace/clear the MQTT
   * command profile (phase-1 Req 2, 8.9, 8.10). Configuration is control-
   * relevant, so it requires device `write` (stronger than the `interact`
   * needed to operate the device). Only MQTT devices accept a profile; the body
   * is validated and sanitized (wildcards, unbounded, and unknown fields
   * rejected) before persistence. An empty/omitted profile clears it.
   */
  router.put("/:id/mqtt-command-profile", requireDevice("write"), (req, res, next) => {
    const id = req.params.id as string;
    const device = registry.getById(id);
    if (!device) {
      return next(new NotFoundError(`Device not found: ${id}`));
    }
    if (device.integration !== "mqtt") {
      return res.status(400).json({ error: "MQTT command profile is only available for MQTT devices" });
    }
    const validation = validateMqttCommandProfile(req.body);
    if (!validation.ok) {
      return res.status(400).json({ error: validation.error });
    }
    const updated = registry.setMqttCommandProfile(id, validation.value);
    logger.info({ deviceId: id }, "Updated MQTT command profile");
    return res.json(updated?.mqttCommandProfile ?? null);
  });

  return router;
}
