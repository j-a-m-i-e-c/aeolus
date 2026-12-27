import { isAutomationToggleReceipt } from "../../lib/automation-contract";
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
    return isAutomationToggleReceipt(await response.json(), enabled);
  } catch {
    return false;
  }
}
