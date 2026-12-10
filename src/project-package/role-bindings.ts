// src/project-package/role-bindings.ts — which local device fills each role an
// automation's package declares (F1 checkpoint 3, migration 025).
//
// One rule decides whether a binding is usable, and it is used in three places: when a
// binding is made, when an automation is enabled, and on every `roles.device()` call
// from Logic. A binding is usable only while its device is in the registry and still
// reports the role's declared type and capabilities. Otherwise the role resolves to
// nothing: never to another device, never by name or similarity.
//
// A binding selects hardware. It grants nothing: what the automation may command is
// still decided by its authority (CommandService, AutomationScopeResolver), and an
// admin-authored automation can still address any device through `devices.*`. The
// registry is in memory, so a check reads a moment in time; the runtime lookup checks
// again at each call rather than trusting an earlier answer.
import type { Database as DatabaseType } from "better-sqlite3";
import type { Device } from "../core/types.js";
import type { PackageRole } from "./package-codec.js";

export type BindingStatus = "bound" | "unbound" | "missing-device" | "incompatible";

export interface RoleBindingView {
  role: string;
  optional: boolean;
  deviceType?: string;
  capabilities: string[];
  deviceId: string | null;
  status: BindingStatus;
  /** Why a bound role is not usable, without naming any other device. */
  problem?: string;
}

export interface BindingProblem { role: string; message: string }

interface BindingRow { role: string; device_id: string }

/** Whether `device` can fill `role` right now, and if not, why. */
export function deviceProblem(role: PackageRole, device: Device | undefined): string | null {
  if (!device) return "The bound device no longer exists";
  if (role.deviceType && device.type !== role.deviceType) return `The device is a ${device.type}, not a ${role.deviceType}`;
  const missing = role.capabilities.filter((capability) => !device.capabilities.includes(capability));
  if (missing.length) return `The device does not report ${missing.join(", ")}`;
  return null;
}

export function createRoleBindings(db: DatabaseType, getDevice: (id: string) => Device | undefined) {
  // Prepared on first use, so constructing this needs no particular schema.
  const lazy = (sql: string) => { let statement: ReturnType<DatabaseType["prepare"]> | undefined; return () => (statement ??= db.prepare(sql)); };
  const rolesStatement = lazy("SELECT requirements FROM automation_package_metadata WHERE automation_id = ?");
  const bindingsStatement = lazy("SELECT role, device_id FROM automation_role_bindings WHERE automation_id = ?");
  const bindingStatement = lazy("SELECT device_id FROM automation_role_bindings WHERE automation_id = ? AND role = ?");
  const installedStatement = lazy("SELECT installed_from_digest FROM automation_package_metadata WHERE automation_id = ?");
  const packagesStatement = lazy("SELECT automation_id, installed_from_digest FROM automation_package_metadata");

  /** The roles the automation's package metadata declares, or null without metadata. */
  function declaredRoles(automationId: string): PackageRole[] | null {
    const row = rolesStatement().get(automationId) as { requirements: string } | undefined;
    if (!row) return null;
    return (JSON.parse(row.requirements) as { roles?: PackageRole[] }).roles ?? [];
  }

  function view(role: PackageRole, deviceId: string | null): RoleBindingView {
    const base = { role: role.name, optional: role.optional === true, ...(role.deviceType ? { deviceType: role.deviceType } : {}), capabilities: role.capabilities, deviceId };
    if (deviceId === null) return { ...base, status: "unbound" };
    const device = getDevice(deviceId);
    const problem = deviceProblem(role, device);
    if (!problem) return { ...base, status: "bound" };
    return { ...base, status: device ? "incompatible" : "missing-device", problem };
  }

  return {
    declaredRoles,

    /** Whether the automation was installed from a Library package (its provenance digest is recorded). */
    isInstalledPackage(automationId: string): boolean {
      const row = installedStatement().get(automationId) as { installed_from_digest: string | null } | undefined;
      return Boolean(row?.installed_from_digest);
    },

    /** Every automation with package metadata, and whether it was installed from a Library package. */
    packageKinds(): Map<string, { installed: boolean }> {
      const rows = packagesStatement().all() as Array<{ automation_id: string; installed_from_digest: string | null }>;
      return new Map(rows.map((row) => [row.automation_id, { installed: row.installed_from_digest !== null }]));
    },

    /**
     * How the automation's current bindings would fill `roles` (for example a historical
     * version's roles), by the same rule as `list`. Reads only; never picks a device.
     */
    evaluate(automationId: string, roles: PackageRole[]): RoleBindingView[] {
      const bound = new Map((bindingsStatement().all(automationId) as BindingRow[]).map((row) => [row.role, row.device_id]));
      return roles.map((role) => view(role, bound.get(role.name) ?? null));
    },

    /** Every declared role with its binding and whether it is usable now. Null without metadata. */
    list(automationId: string): RoleBindingView[] | null {
      const roles = declaredRoles(automationId);
      if (!roles) return null;
      const bound = new Map((bindingsStatement().all(automationId) as BindingRow[]).map((row) => [row.role, row.device_id]));
      return roles.map((role) => view(role, bound.get(role.name) ?? null));
    },

    /**
     * The device bound to `role` for this automation, only while the binding is usable.
     * Undefined for an undeclared role, an unbound role, a removed device or one that no
     * longer reports the role's type and capabilities. This backs `roles.device()`.
     */
    resolve(automationId: string, role: string): string | undefined {
      const declared = declaredRoles(automationId)?.find((candidate) => candidate.name === role);
      if (!declared) return undefined;
      const row = bindingStatement().get(automationId, role) as { device_id: string } | undefined;
      if (!row) return undefined;
      return deviceProblem(declared, getDevice(row.device_id)) ? undefined : row.device_id;
    },

    /**
     * Problems with proposed bindings for `roles`: an undeclared role, or a device that
     * cannot fill its role now. `allowedDevice`, when given, also refuses a device the
     * automation could not reach (a scoped automation's tab does not expose it).
     */
    proposalProblems(roles: PackageRole[], bindings: Record<string, string | null>, allowedDevice?: (deviceId: string) => boolean): BindingProblem[] {
      const problems: BindingProblem[] = [];
      for (const [roleName, deviceId] of Object.entries(bindings)) {
        const role = roles.find((candidate) => candidate.name === roleName);
        if (!role) { problems.push({ role: roleName, message: "The package declares no such role" }); continue; }
        if (deviceId === null) continue;
        const problem = deviceProblem(role, getDevice(deviceId));
        if (problem) problems.push({ role: roleName, message: problem === "The bound device no longer exists" ? "No such device" : problem });
        else if (allowedDevice && !allowedDevice(deviceId)) problems.push({ role: roleName, message: "This automation cannot reach that device" });
      }
      return problems;
    },

    /** Required roles that are not usable now: what stops the automation being enabled. */
    activationProblems(automationId: string): BindingProblem[] {
      return (this.list(automationId) ?? [])
        .filter((binding) => !binding.optional && binding.status !== "bound")
        .map((binding) => ({ role: binding.role, message: binding.status === "unbound" ? "This required role is not bound to a device" : binding.problem! }));
    },

    /** Set or clear bindings. Call inside the caller's transaction, after validating them. */
    write(automationId: string, bindings: Record<string, string | null>, actorUserId: string, at: number): void {
      const upsert = db.prepare(`INSERT INTO automation_role_bindings (automation_id, role, device_id, bound_by, bound_at) VALUES (?, ?, ?, ?, ?)
        ON CONFLICT(automation_id, role) DO UPDATE SET device_id = excluded.device_id, bound_by = excluded.bound_by, bound_at = excluded.bound_at`);
      const remove = db.prepare("DELETE FROM automation_role_bindings WHERE automation_id = ? AND role = ?");
      for (const [role, deviceId] of Object.entries(bindings)) {
        if (deviceId === null) remove.run(automationId, role);
        else upsert.run(automationId, role, deviceId, actorUserId, at);
      }
    },
  };
}

export type RoleBindings = ReturnType<typeof createRoleBindings>;
