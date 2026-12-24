import { authFetch } from "../../lib/auth-fetch";
import { API_URL } from "../../lib/env";

/** A lost reply is ambiguous. The caller refreshes state without replaying the action. */
export async function requestAutomationToggle(id: string, enabled: boolean): Promise<boolean> {
  try {
    const response = await authFetch(`${API_URL}/api/automations/${id}/toggle`, {
      method: "PATCH",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ enabled }),
    });
    if (!response.ok) return false;
    const receipt = await response.json();
    return receipt?.success === true && receipt.enabled === enabled;
  } catch {
    return false;
  }
}

export function checkAutomationList(rows: unknown): void {
  if (!Array.isArray(rows) || rows.some(row =>
    typeof row?.id !== "string" || !row.id.trim() || typeof row.name !== "string" ||
    typeof row.enabled !== "boolean" ||
    (row.triggerType != null && typeof row.triggerType !== "string") ||
    (row.cronExpression != null && typeof row.cronExpression !== "string") ||
    (row.package != null && typeof row.package.installed !== "boolean")
  ) || new Set(rows.map(row => row.id)).size !== rows.length) {
    throw new Error("Invalid automation list");
  }
}
