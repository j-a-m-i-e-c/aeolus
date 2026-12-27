// frontend/src/store/dashboard-store.ts — Zustand store for dashboard layout state

import { create } from "zustand";
import type { Tab, Pane, PaneConfig } from "../types/dashboard";
import { DEFAULT_TABS, DEFAULT_PANES } from "../types/dashboard";
import { getPaneMetadata, isPaneType } from "../lib/pane-metadata";
import { ApiRequestError, fetchLayout, saveLayout } from "../lib/api-client";
import { PUBLIC_DEMO } from "../lib/env";

/** Generate a UUID that works in non-secure contexts (HTTP) */
function generateId(): string {
  if (typeof crypto !== "undefined" && crypto.randomUUID) {
    return crypto.randomUUID();
  }
  // Fallback for non-secure contexts (HTTP on LAN)
  return "xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx".replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === "x" ? r : (r & 0x3) | 0x8).toString(16);
  });
}

interface DashboardState {
  sessionVersion: number;
  tabs: Tab[];
  panes: Pane[];
  activeTabId: string | null;
  initialized: boolean;
  layoutRevision: number | null;
  layoutConflict: boolean;
  layoutSaveFailed: boolean;

  // Tab actions
  // Return the accepted local slug, or null if the layout rejected the edit.
  addTab: (name: string, icon: string) => string | null;
  renameTab: (tabId: string, name: string) => string | null;
  reorderTabs: (orderedIds: string[]) => void;
  deleteTab: (tabId: string) => void;
  setActiveTab: (tabId: string) => void;

  // Pane actions
  addPane: (tabId: string, paneType: string, config?: PaneConfig) => void;
  updatePanePosition: (paneId: string, x: number, y: number) => void;
  updatePaneSize: (paneId: string, w: number, h: number) => void;
  updatePaneConfig: (paneId: string, config: PaneConfig) => void;
  removePane: (paneId: string) => void;

  // Persistence
  initialize: () => Promise<void>;
  resetLayout: () => Promise<void>;
  persistLayout: () => void;
  handleRemoteLayoutRevision: (revision: number) => void;
  reconcileLayout: () => void;
}

// ---------------------------------------------------------------------------
// Debounced persist — actual API call added in task 5.2
// ---------------------------------------------------------------------------

// In-flight requests retain their original queue, never the next login's.
interface LayoutQueue {
  debounceTimer: ReturnType<typeof setTimeout> | null;
  persistInFlight: boolean;
  persistRequested: boolean;
  persistPromise: Promise<void> | null;
  remoteConflictEpoch: number;
  editVersion: number;
}

function layoutQueue(): LayoutQueue {
  return {
    debounceTimer: null,
    persistInFlight: false,
    persistRequested: false,
    persistPromise: null,
    remoteConflictEpoch: 0,
    editVersion: 0,
  };
}

let queue = layoutQueue();

export function hasPendingLayoutEdits(): boolean {
  const { layoutConflict, layoutSaveFailed } = useDashboardStore.getState();
  return layoutConflict || layoutSaveFailed || queue.persistInFlight || queue.persistRequested || !!queue.debounceTimer;
}

export function clearDashboardLayout(): void {
  if (queue.debounceTimer) clearTimeout(queue.debounceTimer);
  queue = layoutQueue();
  useDashboardStore.setState(state => ({
    ...useDashboardStore.getInitialState(),
    sessionVersion: state.sessionVersion + 1,
    updatePaneConfig: paneConfigWriter(state.sessionVersion + 1),
  }), true);
}

const DEBOUNCE_MS = 2000;

function debouncedPersist(getState: () => DashboardState): void {
  // The hosted public demo is a shared account. Let visitors rearrange panes in
  // their own in-memory session, but never write those experiments back to the
  // shared server layout. A refresh/reset restores the seeded workspace.
  if (PUBLIC_DEMO) return;
  const owner = queue;
  owner.editVersion++;
  if (getState().layoutConflict) return;
  if (owner.debounceTimer) clearTimeout(owner.debounceTimer);
  owner.debounceTimer = setTimeout(() => {
    if (owner !== queue) return;
    owner.debounceTimer = null;
    getState().persistLayout();
  }, DEBOUNCE_MS);
}

// ---------------------------------------------------------------------------
// Store
// ---------------------------------------------------------------------------

/** Convert a tab name to a URL-safe slug */
export function tabNameToSlug(name: string): string {
  return name.trim().toLowerCase().replace(/\s+/g, "-").replace(/[^a-z0-9-]/g, "");
}

/** Reserved slugs that cannot be used for custom tabs */
const RESERVED_SLUGS = new Set(["dashboard", "connectors", "data-store", "security", "library"]);

export function availableTabSlug(name: string, tabs: readonly Tab[], renamingId?: string): string | null {
  const slug = tabNameToSlug(name);
  if (!slug || RESERVED_SLUGS.has(slug)) return null;
  if (tabs.some((tab) => tab.id !== renamingId && tabNameToSlug(tab.name) === slug)) return null;
  return slug;
}

// A confirmed save may complete after a panel unmounts. Its callback can
// still bind a pane in this session, never a reused pane under new grants.
function paneConfigWriter(sessionVersion: number): DashboardState["updatePaneConfig"] {
  return (paneId, config) => {
    const { getState, setState } = useDashboardStore;
    if (getState().sessionVersion !== sessionVersion) return;
    setState(state => ({
      panes: state.panes.map(pane => pane.id === paneId ? { ...pane, config } : pane),
    }));
    if (getState().sessionVersion === sessionVersion) debouncedPersist(getState);
  };
}

export const useDashboardStore = create<DashboardState>((set, get) => ({
  sessionVersion: 0,
  tabs: [],
  panes: [],
  activeTabId: null,
  initialized: false,
  layoutRevision: null,
  layoutConflict: false,
  layoutSaveFailed: false,

  // ---- Tab actions ----

  addTab: (name, icon) => {
    const state = get();
    const slug = availableTabSlug(name, state.tabs);
    if (!slug) return null;

    const newTab: Tab = {
      id: generateId(),
      name: name.trim(),
      icon,
      order: state.tabs.length,
      pinned: false,
      createdAt: Date.now(),
    };
    set({ tabs: [...state.tabs, newTab], activeTabId: newTab.id });
    debouncedPersist(get);
    return slug;
  },

  renameTab: (tabId, name) => {
    const { tabs } = get();
    const slug = availableTabSlug(name, tabs, tabId);
    if (!slug || !tabs.some((tab) => tab.id === tabId)) return null;

    set((s) => ({
      tabs: s.tabs.map((t) => (t.id === tabId ? { ...t, name: name.trim() } : t)),
    }));
    debouncedPersist(get);
    return slug;
  },

  reorderTabs: (orderedIds) => {
    set((state) => {
      const pinned = state.tabs.filter((t) => t.pinned);
      const unpinned = state.tabs.filter((t) => !t.pinned);

      // Only reorder unpinned tabs according to orderedIds
      const unpinnedById = new Map(unpinned.map((t) => [t.id, t]));
      const reordered: Tab[] = [];
      for (const id of orderedIds) {
        const tab = unpinnedById.get(id);
        if (tab) reordered.push(tab);
      }
      // Append any unpinned tabs not in orderedIds (preserve them)
      for (const tab of unpinned) {
        if (!orderedIds.includes(tab.id)) reordered.push(tab);
      }

      // Reassign order: pinned first, then reordered unpinned
      const allTabs = [
        ...pinned.map((t, i) => ({ ...t, order: i })),
        ...reordered.map((t, i) => ({ ...t, order: pinned.length + i })),
      ];
      return { tabs: allTabs };
    });
    debouncedPersist(get);
  },

  deleteTab: (tabId) => {
    const state = get();
    const tab = state.tabs.find((t) => t.id === tabId);
    if (!tab || tab.pinned) return;

    const remaining = state.tabs.filter((t) => t.id !== tabId);

    set({
      tabs: remaining,
      panes: state.panes.filter((p) => p.tabId !== tabId),
      // Fall back to the first REMAINING tab. Picking from the pre-delete list
      // selected the tab just deleted whenever it happened to be first — masked
      // today only because pinned system tabs sort ahead of deletable ones.
      activeTabId: state.activeTabId === tabId ? (remaining[0]?.id ?? null) : state.activeTabId,
    });
    debouncedPersist(get);
  },

  setActiveTab: (tabId) => {
    set({ activeTabId: tabId });
  },

  // ---- Pane actions ----

  addPane: (tabId, paneType, config) => {
    const entry = getPaneMetadata(paneType);
    const defaultSize = entry?.defaultSize ?? { w: 6, h: 4 };
    const defaultConfig = entry?.defaultConfig ?? {};

    const newPane: Pane = {
      id: generateId(),
      tabId,
      paneType,
      config: { ...defaultConfig, ...config },
      x: 0,
      y: 0,
      w: defaultSize.w,
      h: defaultSize.h,
      createdAt: Date.now(),
    };
    set((state) => {
      if (paneType !== "automation") {
        // Append below the panes sharing the new pane's columns. A responsive
        // projection no longer writes the grid's collision corrections back.
        const y = state.panes.reduce((row, pane) =>
          pane.tabId === tabId && pane.x < newPane.w ? Math.max(row, pane.y + pane.h) : row,
        0);
        return { panes: [...state.panes, { ...newPane, y }] };
      }

      // New automations are the primary creative act on a custom tab. Put the
      // fresh editor first instead of letting grid collision resolution bury it
      // under the first seeded pane.
      const shifted = state.panes.map((pane) =>
        pane.tabId === tabId ? { ...pane, y: pane.y + defaultSize.h } : pane,
      );
      return { panes: [newPane, ...shifted] };
    });
    debouncedPersist(get);
  },

  updatePanePosition: (paneId, x, y) => {
    set((state) => ({
      panes: state.panes.map((p) => (p.id === paneId ? { ...p, x, y } : p)),
    }));
    debouncedPersist(get);
  },

  updatePaneSize: (paneId, w, h) => {
    set((state) => ({
      panes: state.panes.map((p) => (p.id === paneId ? { ...p, w, h } : p)),
    }));
    debouncedPersist(get);
  },

  updatePaneConfig: paneConfigWriter(0),

  removePane: (paneId) => {
    // Remove the pane from the layout only — do NOT delete the linked automation.
    // Automation deletion is now a separate explicit, confirmed operation
    // (pre-promotion-release-gates Req 6.1, 6.4).
    set((state) => ({ panes: state.panes.filter((p) => p.id !== paneId) }));
    debouncedPersist(get);
  },

  // ---- Persistence (API integration added in task 5.2) ----

  initialize: async () => {
    const owner = queue;
    try {
      const layout = await fetchLayout();
      if (queue !== owner) return;
      // Always include pinned tabs from DEFAULT_TABS — they're hardcoded system navigation
      const pinnedTabs = DEFAULT_TABS.filter((t) => t.pinned);
      const savedCustomTabs = (layout.tabs || []).filter((t: Tab) => !t.pinned);
      const allTabs = [...pinnedTabs, ...savedCustomTabs];
      // Drop panes whose type is no longer registered (e.g. the removed
      // "device-grid" pane) so legacy layouts don't render broken/empty tiles.
      const panes = (layout.panes || DEFAULT_PANES).filter((p: Pane) => isPaneType(p.paneType));
      set({ tabs: allTabs, panes, activeTabId: allTabs[0]?.id ?? null, initialized: true, layoutRevision: layout.revision, layoutConflict: false });
    } catch (err) {
      if (queue !== owner) return;
      console.warn("[dashboard-store] Failed to fetch layout, using defaults:", err);
      set({ tabs: DEFAULT_TABS, panes: DEFAULT_PANES, activeTabId: DEFAULT_TABS[0]?.id ?? null, initialized: true, layoutRevision: null });
    }
  },

  resetLayout: async () => {
    const owner = queue;
    const editsAtStart = owner.editVersion;
    if (queue.debounceTimer) {
      clearTimeout(queue.debounceTimer);
      queue.debounceTimer = null;
    }
    queue.persistRequested = false;
    if (queue.persistPromise) await queue.persistPromise;
    if (queue !== owner) return;
    try {
      const layout = await fetchLayout();
      if (queue !== owner) return;
      // A read the server could not version carries its empty fallback, and this
      // path runs on remote invalidations. Adopting it would strip every custom
      // tab from passive viewers because of one transient database read error.
      if (layout.revision == null) return;
      const currentRevision = get().layoutRevision;
      if (currentRevision != null && layout.revision < currentRevision) return;
      // A passive refresh can be in flight when the operator starts editing.
      // Even an explicit reload only discards edits made before the click.
      if (owner.editVersion !== editsAtStart) {
        get().handleRemoteLayoutRevision(layout.revision);
        return;
      }
      const pinnedTabs = DEFAULT_TABS.filter((t) => t.pinned);
      const savedCustomTabs = (layout.tabs || []).filter((t: Tab) => !t.pinned);
      const allTabs = [...pinnedTabs, ...savedCustomTabs];
      const panes = (layout.panes || DEFAULT_PANES).filter((p: Pane) => isPaneType(p.paneType));
      set((state) => ({
        tabs: allTabs,
        panes,
        activeTabId: state.activeTabId && allTabs.some((t) => t.id === state.activeTabId)
          ? state.activeTabId
          : (allTabs[0]?.id ?? null),
        initialized: true,
        layoutRevision: layout.revision,
        layoutConflict: false,
        layoutSaveFailed: false,
      }));
    } catch (err) {
      console.warn("[dashboard-store] Failed to reset layout:", err);
    }
  },

  persistLayout: () => {
    if (PUBLIC_DEMO || get().layoutConflict) return;
    const owner = queue;
    if (owner.debounceTimer) {
      clearTimeout(owner.debounceTimer);
      owner.debounceTimer = null;
    }
    owner.persistRequested = true;
    if (owner.persistInFlight) return;
    owner.persistInFlight = true;

    owner.persistPromise = (async () => {
      try {
        while (owner === queue && owner.persistRequested) {
          owner.persistRequested = false;
          const { tabs, panes, layoutRevision } = get();
          if (layoutRevision == null) {
            set({ layoutSaveFailed: true });
            return;
          }
          if (get().layoutSaveFailed) set({ layoutSaveFailed: false });
          // Resource selections have their own admin write, never a side effect of dragging a pane.
          const customTabs = tabs.filter(t => !t.pinned).map(({ resources: _resources, ...tab }) => tab);
          const conflictEpochAtStart = owner.remoteConflictEpoch;
          try {
            const result = await saveLayout({ tabs: customTabs, panes }, layoutRevision);
            if (owner !== queue) return;
            set({
              layoutRevision: result.revision,
              layoutConflict: owner.remoteConflictEpoch !== conflictEpochAtStart,
            });
          } catch (err) {
            if (owner !== queue) return;
            owner.persistRequested = false;
            if (err instanceof ApiRequestError && err.status === 409) {
              set({ layoutConflict: true });
              console.warn("[dashboard-store] Dashboard changed elsewhere; local layout was not persisted.");
              return;
            }
            set({ layoutSaveFailed: true });
            console.warn("[dashboard-store] Failed to persist layout:", err);
            return;
          }
        }
      } finally {
        owner.persistInFlight = false;
        owner.persistPromise = null;
      }
    })();
  },

  handleRemoteLayoutRevision: (revision) => {
    const current = get().layoutRevision;
    if (current != null && revision <= current) return;

    // A remote commit arriving while local layout work is queued means this
    // browser's base snapshot is stale. Preserve local state and force an
    // explicit reload instead of silently discarding either operator's work.
    if (get().layoutConflict || get().layoutSaveFailed || queue.persistInFlight || queue.persistRequested || queue.debounceTimer) {
      queue.remoteConflictEpoch += 1;
      if (queue.debounceTimer) {
        clearTimeout(queue.debounceTimer);
        queue.debounceTimer = null;
      }
      queue.persistRequested = false;
      set({ layoutConflict: true });
      return;
    }

    // Passive viewers have no unsaved layout work, so converge automatically.
    void get().resetLayout();
  },

  reconcileLayout: () => {
    const owner = queue;
    void (async () => {
      try {
        const layout = await fetchLayout();
        if (queue !== owner) return;
        // Nothing to reconcile against when the server could not supply a
        // revision; the next reconnect cycle retries.
        if (layout.revision == null) return;
        const current = get().layoutRevision;
        if (current != null && layout.revision <= current) return;
        get().handleRemoteLayoutRevision(layout.revision);
      } catch {
        // Reconciliation is best-effort; the normal reconnect cycle will retry.
      }
    })();
  },
}));
