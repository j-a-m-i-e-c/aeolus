import type { RequestHandler } from "express";
import type { PermissionResolver } from "../auth/permission-resolver.js";

// Only for focused handler tests. Access tests must use the real middleware.
export const passThrough: RequestHandler = (_req, _res, next) => next();
export const passthroughGuard = (): RequestHandler => passThrough;

export const permissiveResolver: PermissionResolver = {
  hasResourcePermission: () => true,
  filterByPermission: (_userId, _kind, ids) => ids,
  effectivePermission: () => "write",
  accessibleTabIds: () => [],
};

export const denyingResolver: PermissionResolver = {
  hasResourcePermission: () => false,
  filterByPermission: () => [],
  effectivePermission: () => "none",
  accessibleTabIds: () => [],
};
