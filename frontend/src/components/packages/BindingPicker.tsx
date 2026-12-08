// frontend/src/components/packages/BindingPicker.tsx — choose a local device for each
// role a package declares. The candidates come from the server, which applies the same
// rule the enable guard does; this component never decides what can fill a role.
import { useId } from "react";
import { Pill } from "../endpoints/ui";
import type { BindingStatus, DeviceCandidate } from "../../lib/package-api";
import { SELECT_CLASS } from "./PackageDialog";

/** The wording rule: a binding selects hardware, it does not confine the project. */
export const BINDINGS_SELECT_HARDWARE =
  "A binding chooses which local device the project's Logic receives from roles.device(). It does not limit what the project can do: an admin-authored project can still command any device this installation's automations can reach.";

export interface PickerRole {
  name: string;
  description?: string;
  optional: boolean;
  deviceType?: string;
  capabilities: string[];
  candidates: DeviceCandidate[];
  candidateCount: number;
  /** The current binding's state, when there is one to report. */
  status?: BindingStatus;
  problem?: string;
  /** The device currently bound, which may no longer be a candidate. */
  boundDeviceId?: string | null;
}

const STATUS: Record<BindingStatus, { tone: "ok" | "error" | "off"; label: string }> = {
  bound: { tone: "ok", label: "Ready" },
  unbound: { tone: "error", label: "Not bound" },
  "missing-device": { tone: "error", label: "Device missing" },
  incompatible: { tone: "error", label: "Device unsuitable" },
};

function describeRole(role: PickerRole): string {
  const parts = [role.deviceType ? `a ${role.deviceType}` : "any device"];
  if (role.capabilities.length) parts.push(`reporting ${role.capabilities.join(", ")}`);
  return parts.join(" ");
}

export function BindingPicker({ roles, values, onChange, disabled = false }: {
  roles: PickerRole[];
  values: Record<string, string>;
  onChange: (role: string, deviceId: string) => void;
  disabled?: boolean;
}) {
  const baseId = useId();
  if (roles.length === 0) {
    return <p className="text-[11px] text-[#9AA6B2]">This package declares no device roles.</p>;
  }
  return (
    <ul className="space-y-3">
      {roles.map((role) => {
        const selectId = `${baseId}-${role.name}`;
        const value = values[role.name] ?? "";
        const status = role.status ? (role.status === "unbound" && role.optional ? { tone: "off" as const, label: "Not bound (optional)" } : STATUS[role.status]) : null;
        const stale = value && !role.candidates.some((candidate) => candidate.id === value);
        return (
          <li key={role.name} className="space-y-1.5">
            <div className="flex flex-wrap items-center gap-2">
              <label htmlFor={selectId} className="font-mono text-[11px] text-[#E6EDF3]">{role.name}</label>
              <span className="text-[10px] text-[#6B7785]">{role.optional ? "optional" : "required"} · {describeRole(role)}</span>
              {status && <Pill tone={status.tone}>{status.label}</Pill>}
            </div>
            {role.description && <p className="text-[10px] text-[#9AA6B2]">{role.description}</p>}
            <select
              id={selectId}
              value={value}
              disabled={disabled}
              onChange={(event) => onChange(role.name, event.target.value)}
              className={SELECT_CLASS}
            >
              <option value="">Not bound</option>
              {stale && <option value={value}>{value} (no longer suitable)</option>}
              {role.candidates.map((candidate) => (
                <option key={candidate.id} value={candidate.id}>{candidate.name} ({candidate.id})</option>
              ))}
            </select>
            {role.problem && <p className="text-[10px] text-[#FCA5A5]">{role.problem}</p>}
            {role.candidateCount === 0 && <p className="text-[10px] text-amber-300">No device here can fill this role yet.</p>}
            {role.candidateCount > role.candidates.length && (
              <p className="text-[10px] text-[#6B7785]">Showing {role.candidates.length} of {role.candidateCount} suitable devices.</p>
            )}
          </li>
        );
      })}
    </ul>
  );
}
