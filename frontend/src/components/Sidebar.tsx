// frontend/src/components/Sidebar.tsx — Left sidebar navigation with dynamic tabs

import { AeolusLogo } from "./AeolusLogo";
import { AeolusWordmark } from "./AeolusWordmark";
import { useDeviceStore } from "../store/device-store";
import { availableTabSlug, useDashboardStore, tabNameToSlug } from "../store/dashboard-store";
import { useDataStoreStore } from "../store/data-store-store";
import { useAuthStore } from "../store/auth-store";
import { usePermissionsStore } from "../store/permissions-store";
import { useNavigate, useLocation } from "react-router-dom";
import * as icons from "lucide-react";
import { Plus, Trash2, GripVertical, LogOut, X } from "lucide-react";
import { useState, useEffect, useRef, useCallback } from "react";
import { PUBLIC_DEMO } from "../lib/env";
import { CAPTURE_MODE } from "../lib/capture-mode";

// ---------------------------------------------------------------------------
// Dynamic Lucide icon helper
// ---------------------------------------------------------------------------

function DynamicIcon({ name, size, className }: { name: string; size?: number; className?: string }) {
  const Icon = (icons as Record<string, unknown>)[
    name.charAt(0).toUpperCase() + name.slice(1).replace(/-([a-z])/g, (_, c: string) => c.toUpperCase())
  ] as React.ComponentType<{ size?: number; className?: string }> | undefined;
  if (!Icon) return <icons.Layout size={size} className={className} />;
  return <Icon size={size} className={className} />;
}

// Showcase tabs driven by real public data rather than the simulator, badged so a
// visitor can tell measured numbers from simulated ones before opening the tab.
const REAL_DATA_TABS = new Set(["tab-space", "tab-regional-conditions"]);

// ---------------------------------------------------------------------------
// Icon choices for the "Add Tab" form
// ---------------------------------------------------------------------------

const ICON_CHOICES = [
  "cpu", "lightbulb", "zap", "server", "thermometer", "home",
  "radio", "eye", "shield", "droplets", "flame", "wind",
  "sun", "moon", "cloud", "leaf",
];

// ---------------------------------------------------------------------------
// Sidebar component
// ---------------------------------------------------------------------------

interface SidebarProps {
  mobileOpen?: boolean;
  onClose?: () => void;
}

function isComposing(event: React.KeyboardEvent) {
  return event.nativeEvent.isComposing || event.nativeEvent.keyCode === 229;
}

function tabNameError(name: string) {
  return tabNameToSlug(name)
    ? "A tab with this name already exists"
    : "Use a letter (A–Z), number or hyphen in the tab name.";
}

export function Sidebar({ mobileOpen = false, onClose }: SidebarProps) {
  const wsConnected = useDeviceStore((s) => s.wsConnected);
  const health = useDeviceStore((s) => s.health);
  const dataStoreConfig = useDataStoreStore((s) => s.config);
  const dataStoreEnabled = useDataStoreStore((s) => s.enabled);
  const fetchDataStoreConfig = useDataStoreStore((s) => s.fetchConfig);
  const navigate = useNavigate();
  const location = useLocation();

  // Auth state
  const user = useAuthStore((s) => s.user);
  const logout = useAuthStore((s) => s.logout);
  const isAdmin = user?.role === "admin";
  // Subscribe to permission data so the sidebar rerenders as soon as the
  // public-demo session receives its tab assignments. Selecting only the
  // stable hasTabAccess function leaves the first render stale until some
  // unrelated navigation/health update occurs.
  const accessibleTabs = usePermissionsStore((s) => s.accessibleTabs);
  const permissionsLoaded = usePermissionsStore((s) => s.loaded);
  const hasTabAccess = (tabId: string) => isAdmin || (permissionsLoaded && accessibleTabs.some((entry) => entry.tabId === tabId));

  // Fetch data store config once on mount so the sidebar dot is accurate
  useEffect(() => { void fetchDataStoreConfig(); }, [fetchDataStoreConfig]);

  const tabs = useDashboardStore((s) => s.tabs);
  const addTab = useDashboardStore((s) => s.addTab);
  const renameTab = useDashboardStore((s) => s.renameTab);
  const reorderTabs = useDashboardStore((s) => s.reorderTabs);
  const deleteTab = useDashboardStore((s) => s.deleteTab);

  // Add-tab form state
  const [showAddForm, setShowAddForm] = useState(false);
  const [newTabName, setNewTabName] = useState("");
  const [newTabIcon, setNewTabIcon] = useState("cpu");
  const addNameRef = useRef<HTMLInputElement>(null);

  // Inline rename state
  const [renamingTabId, setRenamingTabId] = useState<string | null>(null);
  const [renameValue, setRenameValue] = useState("");
  const renameRef = useRef<HTMLInputElement>(null);

  // Drag state
  const [dragTabId, setDragTabId] = useState<string | null>(null);
  const [dragOverTabId, setDragOverTabId] = useState<string | null>(null);

  // Derived tab lists — filtered by user permissions. In public-demo mode every
  // pinned/admin tab (System, Connectors, Data Store, Security) is shown so the
  // demo can present the whole platform; the backend serves those reads scrubbed
  // and blocks writes, and the admin pages render read-only (useReadOnlyDemo).
  const canSeeAdminTabs = isAdmin || PUBLIC_DEMO;
  // The Library is admin only and has no public-demo view: the server refuses packages there.
  const pinnedTabs = tabs.filter((t) => t.pinned && (canSeeAdminTabs || hasTabAccess(t.id)) && (t.id !== "default-security" || canSeeAdminTabs) && (t.id !== "default-library" || (isAdmin && !PUBLIC_DEMO))).sort((a, b) => a.order - b.order);
  const customTabs = tabs.filter((t) => !t.pinned && (isAdmin || hasTabAccess(t.id))).sort((a, b) => a.order - b.order);

  // Tab arranging (add, rename, reorder, delete). Showcase capture mode hides it so a
  // recording shows someone operating the dashboard, not editing it; the drag grip
  // and delete button would otherwise appear whenever the cursor crosses a tab.
  const canEditTabs = isAdmin && !CAPTURE_MODE;

  // Route helpers
  const PINNED_ROUTES: Record<string, string> = {
    "default-dashboard": "/dashboard",
    "default-connectors": "/connectors",
    "default-data-store": "/data-store",
    "default-security": "/security",
    "default-library": "/library",
  };

  const getTabRoute = (tab: { id: string; name: string; pinned: boolean }): string => {
    if (tab.pinned) return PINNED_ROUTES[tab.id] || "/dashboard";
    return `/tab/${tabNameToSlug(tab.name)}`;
  };

  const isTabActive = (tab: { id: string; name: string; pinned: boolean }): boolean => {
    const route = getTabRoute(tab);
    return location.pathname === route;
  };

  // Focus add-tab input when form opens
  useEffect(() => {
    if (showAddForm) addNameRef.current?.focus();
  }, [showAddForm]);

  // Focus rename input when renaming starts
  useEffect(() => {
    if (renamingTabId) renameRef.current?.focus();
  }, [renamingTabId]);

  // ---- Add tab handlers ----

  const canAdd = !!availableTabSlug(newTabName, tabs);
  const showAddError = !canAdd && !!newTabName.trim();

  const handleAddSubmit = () => {
    if (!canAdd) return;
    const slug = addTab(newTabName, newTabIcon);
    if (!slug) return;
    setNewTabName("");
    setNewTabIcon("cpu");
    setShowAddForm(false);
    navigate(`/tab/${slug}`);
    onClose?.();
  };

  const handleAddKeyDown = (e: React.KeyboardEvent) => {
    if (isComposing(e)) return;
    if (e.key === "Enter") handleAddSubmit();
    if (e.key === "Escape") {
      setShowAddForm(false);
      setNewTabName("");
      setNewTabIcon("cpu");
    }
  };

  // ---- Rename handlers ----

  const startRename = (tabId: string, currentName: string) => {
    setRenamingTabId(tabId);
    setRenameValue(currentName);
  };

  const canRename = renamingTabId !== null && !!availableTabSlug(renameValue, tabs, renamingTabId);

  const confirmRename = () => {
    if (renamingTabId && canRename) {
      const tab = tabs.find((t) => t.id === renamingTabId);
      const newSlug = renameTab(renamingTabId, renameValue);
      if (newSlug && tab && isTabActive(tab)) {
        navigate(`/tab/${newSlug}`, { replace: true });
        onClose?.();
      }
    }
    setRenamingTabId(null);
    setRenameValue("");
  };

  const handleRenameKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (isComposing(e)) return;
    // Blur is the single commit path. Keep focus for corrections on invalid Enter.
    if (e.key === "Enter" && canRename) e.currentTarget.blur();
    if (e.key === "Escape") {
      setRenamingTabId(null);
      setRenameValue("");
    }
  };

  // ---- Drag handlers (custom tabs only) ----

  const handleDragStart = useCallback((e: React.DragEvent, tabId: string) => {
    setDragTabId(tabId);
    e.dataTransfer.effectAllowed = "move";
    e.dataTransfer.setData("text/plain", tabId);
  }, []);

  const handleDragOver = useCallback((e: React.DragEvent, tabId: string) => {
    e.preventDefault();
    e.dataTransfer.dropEffect = "move";
    setDragOverTabId(tabId);
  }, []);

  const handleDrop = useCallback(
    (e: React.DragEvent, targetTabId: string) => {
      e.preventDefault();
      setDragOverTabId(null);
      if (!dragTabId || dragTabId === targetTabId) {
        setDragTabId(null);
        return;
      }
      // Build new order: move dragTabId before targetTabId
      const ids = customTabs.map((t) => t.id);
      const fromIdx = ids.indexOf(dragTabId);
      const toIdx = ids.indexOf(targetTabId);
      if (fromIdx === -1 || toIdx === -1) {
        setDragTabId(null);
        return;
      }
      const reordered = [...ids];
      reordered.splice(fromIdx, 1);
      reordered.splice(toIdx, 0, dragTabId);
      reorderTabs(reordered);
      setDragTabId(null);
    },
    [dragTabId, customTabs, reorderTabs],
  );

  const handleDragEnd = useCallback(() => {
    setDragTabId(null);
    setDragOverTabId(null);
  }, []);

  // ---- Delete handler ----

  const handleDelete = (tabId: string, tabName: string) => {
    if (window.confirm(`Delete tab "${tabName}"? This will remove all its panes.`)) {
      const tab = tabs.find((t) => t.id === tabId);
      const wasActive = tab && isTabActive({ ...tab, pinned: false });
      deleteTab(tabId);
      if (wasActive) navigate("/dashboard");
      onClose?.();
    }
  };

  // ---- Sidebar destinations ----

  const tabButton = (tab: { id: string; name: string; icon: string; pinned: boolean }, isPinned: boolean) => {
    const isActive = isTabActive(tab);
    const isRenaming = renamingTabId === tab.id;
    const isDragOver = dragOverTabId === tab.id;
    const historyHint = tab.id === "default-data-store" && dataStoreConfig !== null && !dataStoreEnabled
      ? "Historical Collections are not enabled" : undefined;

    const icon = (
      <>
        {/* Drag handle for custom tabs — admin only */}
        {!isPinned && canEditTabs && (
          <GripVertical aria-hidden="true" size={12} className="text-[#6B7785] opacity-0 group-hover:opacity-100 transition-opacity shrink-0 cursor-grab" />
        )}

        <span aria-hidden="true" className="relative shrink-0">
          <DynamicIcon name={tab.icon} size={16} />
          {historyHint && (
            <span className="absolute -top-0.5 -right-0.5 w-2 h-2 rounded-full bg-[#F59E0B]" title={historyHint} />
          )}
        </span>
      </>
    );

    return (
      <div
        key={tab.id}
        className={`group flex items-center rounded-lg text-sm font-medium transition-colors ${
          isActive ? "bg-elevated text-[#E6EDF3]" : "text-[#9AA6B2] hover:text-[#E6EDF3] hover:bg-elevated/50"
        } ${isDragOver ? "border border-primary/50" : ""} ${dragTabId === tab.id ? "opacity-50" : ""}`}
        onDoubleClick={!isPinned && canEditTabs ? () => startRename(tab.id, tab.name) : undefined}
        draggable={!isPinned && canEditTabs}
        onDragStart={!isPinned && canEditTabs ? (e) => handleDragStart(e, tab.id) : undefined}
        onDragOver={!isPinned && canEditTabs ? (e) => handleDragOver(e, tab.id) : undefined}
        onDrop={!isPinned && canEditTabs ? (e) => handleDrop(e, tab.id) : undefined}
        onDragEnd={!isPinned && canEditTabs ? handleDragEnd : undefined}
      >
        {isRenaming ? (
          <div className="flex min-w-0 flex-1 items-start gap-2 px-3 py-2">
            {icon}
            <div className="flex-1 min-w-0">
              <input
                ref={renameRef}
                type="text"
                aria-label="Rename tab"
                aria-invalid={!canRename}
                aria-describedby={canRename ? undefined : "rename-tab-error"}
                value={renameValue}
                onChange={(e) => setRenameValue(e.target.value)}
                onKeyDown={handleRenameKeyDown}
                onBlur={confirmRename}
                className="w-full bg-transparent border-b border-primary text-[#E6EDF3] text-sm outline-none"
                onClick={(e) => e.stopPropagation()}
                onDoubleClick={(e) => e.stopPropagation()}
              />
              {!canRename && <p id="rename-tab-error" className="text-xs text-[#EF7777]">{tabNameError(renameValue)}</p>}
            </div>
          </div>
        ) : (
          <a
            href={getTabRoute(tab)}
            aria-current={isActive ? "page" : undefined}
            aria-description={historyHint}
            draggable={false}
            className="flex min-w-0 flex-1 items-center gap-2 rounded-lg px-3 py-2 focus-visible:outline focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-primary"
            onClick={(event) => {
              if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
              event.preventDefault();
              // A double-click before rename must not push the old slug twice.
              if (event.detail > 1) return;
              if (!isActive) navigate(getTabRoute(tab));
              onClose?.();
            }}
          >
            {icon}
            <span className="flex-1 truncate">{tab.name}</span>
            {REAL_DATA_TABS.has(tab.id) && (
              <span className="text-[8px] font-semibold uppercase tracking-wide rounded-full border border-[#4A7A66] bg-[#153328] px-1.5 py-0.5 text-[#88D9AD]">real data</span>
            )}
          </a>
        )}

        {/* Delete button for custom tabs — admin only */}
        {!isPinned && !isRenaming && canEditTabs && (
          <button
            onClick={(e) => {
              e.stopPropagation();
              handleDelete(tab.id, tab.name);
            }}
            className="self-stretch pl-1 pr-3 opacity-0 group-hover:opacity-100 focus-visible:opacity-100 transition-opacity text-[#9AA6B2] hover:text-[#EF4444] shrink-0"
            aria-label={`Delete tab ${tab.name}`}
            title="Delete tab"
          >
            <Trash2 aria-hidden="true" size={14} />
          </button>
        )}
      </div>
    );
  };

  return (
    <aside className={`${mobileOpen ? "flex" : "hidden"} md:flex w-[min(86vw,20rem)] md:w-64 h-dvh md:h-full bg-surface border-r border-[#2A3441] flex-col p-4 gap-6 fixed md:sticky inset-y-0 left-0 z-50 md:z-auto top-0 overflow-hidden shadow-2xl md:shadow-none`} aria-label="Aeolus navigation">
      {/* Logo */}
      <div className="flex items-center gap-3 px-2 shrink-0">
        <AeolusLogo size={40} />
        <AeolusWordmark className="flex-1" />
        <button type="button" onClick={onClose} className="md:hidden w-9 h-9 inline-flex items-center justify-center rounded-lg text-[#6B7785] hover:text-[#E6EDF3] hover:bg-elevated/60" aria-label="Close navigation"><X size={18} /></button>
      </div>

      {/* Pinned system tabs */}
      <nav aria-label="System pages" className="flex flex-col gap-1 shrink-0">
        {pinnedTabs.map((tab) => tabButton(tab, true))}
      </nav>

      {/* Separator */}
      <div className="border-t border-[#2A3441] shrink-0" />

      {/* Custom tabs — scrollable */}
      <nav aria-label="Custom tabs" className="flex flex-col gap-1 flex-1 overflow-y-auto min-h-0">
        {customTabs.map((tab) => tabButton(tab, false))}

        {/* Add Tab button / inline form — admin only */}
        {canEditTabs && (showAddForm ? (
          <div className="flex flex-col gap-2 px-2 py-2 rounded-lg bg-elevated">
            <input
              ref={addNameRef}
              type="text"
              placeholder="Tab name…"
              aria-label="Tab name"
              aria-invalid={showAddError}
              aria-describedby={showAddError ? "add-tab-error" : undefined}
              value={newTabName}
              onChange={(e) => setNewTabName(e.target.value)}
              onKeyDown={handleAddKeyDown}
              className={`w-full bg-transparent border-b text-[#E6EDF3] text-sm outline-none py-1 ${showAddError ? "border-[#EF4444]" : "border-[#2A3441] focus:border-primary"}`}
            />
            {showAddError && <p id="add-tab-error" className="text-xs text-[#EF7777]">{tabNameError(newTabName)}</p>}
            <div className="grid grid-cols-8 gap-1">
              {ICON_CHOICES.map((iconName) => (
                <button
                  key={iconName}
                  onClick={() => setNewTabIcon(iconName)}
                  className={`p-1 rounded transition-colors ${
                    newTabIcon === iconName
                      ? "bg-primary/20 text-primary"
                      : "text-[#6B7785] hover:text-[#9AA6B2] hover:bg-elevated/50"
                  }`}
                  title={iconName}
                >
                  <DynamicIcon name={iconName} size={14} />
                </button>
              ))}
            </div>
            <div className="flex gap-2">
              <button
                onClick={handleAddSubmit}
                disabled={!canAdd}
                className="flex-1 text-xs px-2 py-1 rounded bg-primary/20 text-primary hover:bg-primary/30 transition-colors disabled:opacity-50 disabled:cursor-not-allowed"
              >
                Add
              </button>
              <button
                onClick={() => {
                  setShowAddForm(false);
                  setNewTabName("");
                  setNewTabIcon("cpu");
                }}
                className="flex-1 text-xs px-2 py-1 rounded text-[#6B7785] hover:text-[#9AA6B2] hover:bg-elevated/50 transition-colors"
              >
                Cancel
              </button>
            </div>
          </div>
        ) : (
          <button
            onClick={() => setShowAddForm(true)}
            className="flex items-center gap-2 px-3 py-2 rounded-lg text-sm text-[#6B7785] hover:text-[#9AA6B2] hover:bg-elevated/50 transition-colors"
          >
            <Plus size={16} />
            Add Tab
          </button>
        ))}
      </nav>

      {/* System status — pinned to bottom */}
      <div className="px-2 space-y-2 shrink-0">
        <div className="flex items-center gap-2 text-xs text-[#9AA6B2]">
          <div className="w-4 h-4 flex items-center justify-center shrink-0">
            {health?.mqtt === "connected" ? (
              <div className="w-2 h-2 rounded-full bg-[#22C55E]" />
            ) : (
              <div className="w-2 h-2 rounded-full bg-[#EF4444]" />
            )}
          </div>
          MQTT {health?.mqtt === "connected" ? "Connected" : "Disconnected"}
        </div>
        <div className="flex items-center gap-2 text-xs text-[#9AA6B2]">
          <div className="w-4 h-4 flex items-center justify-center shrink-0">
            <div className={`w-2 h-2 rounded-full ${wsConnected ? "bg-[#22C55E]" : "bg-[#EF4444]"}`} />
          </div>
          WebSocket {wsConnected ? "Live" : "Offline"}
        </div>

        {/* User info and logout */}
        {user && (
          <div className="flex items-center justify-between pt-2 border-t border-[#2A3441]">
            <span className="text-xs text-[#9AA6B2] truncate">
              {user.username} {isAdmin && <span className="text-[#3BA4FF]">(admin)</span>}
            </span>
            <button
              onClick={() => { void logout(); onClose?.(); }}
              className="text-[#6B7785] hover:text-[#EF4444] transition-colors shrink-0"
              title="Sign out"
            >
              <LogOut size={14} />
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}
