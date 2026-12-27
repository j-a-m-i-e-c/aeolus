import { useEffect, useState } from "react";
import { PUBLIC_DEMO } from "../../lib/env";
import { fetchTabInventory, type TabInventory, type TabResourcesConfig } from "../../lib/tab-resources";
import { useAuthStore } from "../../store/auth-store";

export function inventorySession(state: ReturnType<typeof useAuthStore.getState>) {
  return !PUBLIC_DEMO && !state.demoSession && !state.accountChanged && state.user?.role === "admin"
    ? state.session : null;
}

// Each opening gets a fresh read. Retire outstanding replies on close or sign-out.
export function useInventory(session: symbol) {
  const [inventory, setInventory] = useState<TabInventory>();
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    let live = true;
    const current = () => live && inventorySession(useAuthStore.getState()) === session;
    if (current()) {
      void fetchTabInventory().then(
        data => { if (current()) setInventory(data); },
        () => { if (current()) setFailed(true); },
      );
    }
    return () => { live = false; };
  }, [session]);
  return { inventory, failed };
}

export function missingLinks(inventory: TabInventory) {
  const deviceIds = new Set(inventory.devices.map(d => d.id));
  const projectIds = new Set(inventory.projects.map(p => p.id));
  const generations = new Map(inventory.collections.map(c => [c.name, c.generation]));
  return (config: TabResourcesConfig) => ({
    devices: config.deviceIds.filter(id => !deviceIds.has(id)),
    projects: config.projectIds.filter(id => !projectIds.has(id)),
    collections: config.collections.filter(ref => generations.get(ref.name) !== ref.generation),
  });
}
