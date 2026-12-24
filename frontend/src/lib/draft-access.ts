import { authFetch } from "./auth-fetch";
import { API_URL } from "./env";
import { useAuthStore } from "../store/auth-store";

// Only the identity of an existing project goes over the wire. For an unsaved
// project, verify the original authoring tab against freshly fetched grants.
export async function canRecoverDraft(
  userId: string, automationId: string | null, ownerTabId?: string, paneTabId?: string | null,
): Promise<boolean> {
  const owner = useAuthStore.getState();
  if (!owner.isAuthenticated || owner.accountChanged || owner.user?.id !== userId || owner.demoSession) return false;
  const path = automationId ? "/api/automations/" + encodeURIComponent(automationId) + "/draft-access" : "/api/auth/me";
  try {
    const response = await authFetch(API_URL + path, { cache: "no-store" });
    if (!response.ok) return false;
    const result = await response.json();
    const current = useAuthStore.getState();
    if (current.session !== owner.session || current.user?.id !== userId || current.accountChanged ||
        !current.isAuthenticated || current.user.role !== owner.user.role || current.user.groupId !== owner.user.groupId) return false;
    if (automationId) return result?.userId === userId && result.automationId === automationId;

    if (result?.id !== userId || result.role !== owner.user.role || result.groupId !== owner.user.groupId) return false;
    if (result.role === "admin") return true;
    if (!ownerTabId || (paneTabId !== undefined && paneTabId !== ownerTabId)) return false;
    return Array.isArray(result.accessibleTabs) && result.accessibleTabs.some((tab: { tabId: string; permission: string }) =>
      tab?.tabId === ownerTabId && tab.permission === "write");
  } catch {
    return false;
  }
}
