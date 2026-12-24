// These stores outlive the authenticated React tree. Retire them synchronously
// before a new login can render or a queued layout write can borrow its token.
import { useAuthStore } from "../store/auth-store";
import { clearAutomationState } from "../store/automation-state-store";
import { useConfigurationInvalidationStore } from "../store/configuration-invalidation-store";
import { clearDashboardLayout } from "../store/dashboard-store";
import { useDeviceStore } from "../store/device-store";
import { usePermissionsStore } from "../store/permissions-store";
import { disconnectWebSocket } from "./ws-client";

export function bindDashboardSession() {
  return useAuthStore.subscribe((next, previous) => {
    if (!previous.isAuthenticated) return;
    const sameScope = next.user?.id === previous.user?.id && next.user?.role === previous.user?.role
      && next.user?.groupId === previous.user?.groupId;
    if (next.isAuthenticated && sameScope) return;
    disconnectWebSocket();
    clearDashboardLayout();
    usePermissionsStore.getState().clear();
    clearAutomationState();
    useDeviceStore.setState(state => ({
      ...useDeviceStore.getInitialState(),
      // An outstanding initial HTTP snapshot must not match the next login.
      snapshotVersion: state.snapshotVersion + 1,
    }), true);
    useConfigurationInvalidationStore.setState(useConfigurationInvalidationStore.getInitialState(), true);
  });
}
