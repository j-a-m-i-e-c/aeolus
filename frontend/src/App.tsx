// frontend/src/App.tsx — Main application component with client-side routing and auth guard

import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { Routes, Route, Navigate, useParams, useMatch, useNavigate } from "react-router-dom";
import { useTabPermission } from "./hooks/useTabPermission";
import { TabViewContext, useTabView } from "./components/tabs/tab-view";
import { Layout } from "./components/Layout";
import { DeviceDetail } from "./components/DeviceDetail";
import { ToastContainer } from "./components/ToastContainer";
import { CommandPalette } from "./components/CommandPalette";
import { ConnectorsPage } from "./components/ConnectorsPage";
import { DataStorePage } from "./pages/DataStorePage";
import SecurityPage from "./pages/SecurityPage";
import LibraryPage from "./pages/LibraryPage";
import { PUBLIC_DEMO } from "./lib/env";
import { SiteInventory } from "./components/tabs/Inventory";
import { SystemPage } from "./components/SystemPage";
import { LoginPage } from "./pages/LoginPage";
import { SetupPage } from "./pages/SetupPage";
import { AnimatePresence } from "framer-motion";
import { connectWebSocket, disconnectWebSocket } from "./lib/ws-client";
import { fetchDevices } from "./lib/api-client";
import { useDeviceStore } from "./store/device-store";
import { useDashboardStore, tabNameToSlug } from "./store/dashboard-store";
import { useAuthStore } from "./store/auth-store";
import { usePermissionsStore } from "./store/permissions-store";
import type { Device } from "./store/device-store";

// ---------------------------------------------------------------------------
// Dashboard page (pinned)
// ---------------------------------------------------------------------------

const MqttTools = lazy(() => import("./components/MqttInspector")
  .then(({ MqttInspector }) => ({ default: MqttInspector }))
  .catch(() => ({ default: () => <p role="alert">MQTT tools are unavailable. Reload the page to try again.</p> })));

const AllProjects = lazy(() => import("./components/AutomationsPage")
  .then(({ AutomationsPage }) => ({ default: AutomationsPage }))
  .catch(() => ({ default: () => <p role="alert">Projects are unavailable. Reload the page to try again.</p> })));

function SiteProjects() {
  const allowed = useAuthStore(s => !PUBLIC_DEMO && !s.demoSession && s.user?.role === "admin");
  if (!allowed) return <Navigate to="/dashboard" replace />;
  return <section className="space-y-3">
    <h1 className="text-2xl font-bold">All site projects</h1>
    <p className="text-sm text-secondary">Includes background projects and projects without a tab. Edits apply everywhere this project runs.</p>
    <Suspense fallback={<p role="status">Loading projects…</p>}><AllProjects /></Suspense>
  </section>;
}

function DashboardPage() {
  const navigate = useNavigate();
  return (
    <div className="space-y-6">
      <SystemPage onOpenMqtt={() => navigate("/dashboard/mqtt")} />
      <SiteInventory onOpenProjects={() => navigate("/dashboard/projects")} />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Custom tab page — resolves slug from URL to tab ID
// ---------------------------------------------------------------------------

// Only a custom tab needs the grid and pane registry. Keep navigation available
// if a connection drops or a deployment replaces the requested asset.
const DeferredTabLayout = lazy(async () => {
  try {
    const { TabLayout } = await import("./components/TabLayout");
    return { default: TabLayout };
  } catch {
    return { default: TabUnavailable };
  }
});

function TabUnavailable() {
  return (
    <p role="alert" className="text-sm text-amber-300">
      Could not load this tab. Check your connection and reload the page when ready.
    </p>
  );
}

function CustomTabPage({ onSearchDevices }: { onSearchDevices: () => void }) {
  const { slug } = useParams<{ slug: string }>();
  const tabs = useDashboardStore((s) => s.tabs);
  const setActiveTab = useDashboardStore((s) => s.setActiveTab);

  const tab = tabs.find((t) => !t.pinned && tabNameToSlug(t.name) === slug);

  useEffect(() => {
    if (tab) setActiveTab(tab.id);
  }, [tab, setActiveTab]);

  if (!tab) {
    return (
      <div className="flex items-center justify-center h-full min-h-[60vh]">
        <div className="text-[#6B7785] text-sm">Tab not found</div>
      </div>
    );
  }

  return (
    <Suspense fallback={<p role="status" className="text-sm text-[#9AA6B2]">Loading tab…</p>}>
      <DeferredTabLayout key={tab.id} tabId={tab.id} onSearchDevices={onSearchDevices} />
    </Suspense>
  );
}

// ---------------------------------------------------------------------------
// Authenticated App — shown when user is logged in
// ---------------------------------------------------------------------------

function AuthenticatedApp() {
  const navigate = useNavigate();
  const setDevices = useDeviceStore((s) => s.setDevices);
  const initialized = useDashboardStore((s) => s.initialized);
  const initialize = useDashboardStore((s) => s.initialize);
  const fetchPermissions = usePermissionsStore((s) => s.fetchPermissions);
  const permissionsLoaded = usePermissionsStore((s) => s.loaded);
  const authUser = useAuthStore((s) => s.user);
  const accountChanged = useAuthStore((s) => s.accountChanged);
  const connectionInterrupted = useAuthStore((s) => s.connectionInterrupted);
  const openDeviceSearch = useRef<() => void>(null);
  const match = useMatch("/tab/:slug");
  const tab = useDashboardStore(s => match && s.tabs.find(t => !t.pinned && tabNameToSlug(t.name) === match.params.slug));
  const view = tab ? { tabId: tab.id, name: tab.name, resources: tab.resources } : null;
  const search = () => openDeviceSearch.current?.();
  const scope = match ? tab?.id : null;

  useEffect(() => { void initialize(); }, [initialize]);
  useEffect(() => { void fetchPermissions(); }, [fetchPermissions]);

  useEffect(() => {
    let active = true;
    const initialVersion = useDeviceStore.getState().snapshotVersion;
    fetchDevices()
      .then((data) => {
        const devices: Record<string, Device> = {};
        for (const d of data as unknown as Device[]) {
          devices[d.id] = d;
        }
        if (active) setDevices(devices, { initialVersion });
      })
      .catch(() => {});

    connectWebSocket();
    return () => { active = false; disconnectWebSocket(); };
  }, [setDevices]);

  // Non-admin navigation and interaction permissions arrive asynchronously.
  // Hold the authenticated shell until both layout and permissions are ready so
  // visitors never see the misleading "pinned tabs only / read-only" phase.
  if (!initialized || (authUser?.role !== "admin" && !permissionsLoaded)) {
    // Do not mount Layout/Sidebar until permissions are hydrated. Mounting the
    // shell early produces a misleading pinned-tabs-only flash in public demo.
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#0B0F14]">
        <div className="text-[#6B7785] text-sm animate-pulse">Loading demo workspace…</div>
      </div>
    );
  }

  return (
    <TabViewContext.Provider value={view}>
    <Layout onSearchDevices={match ? undefined : search}>
      {accountChanged && <div role="alert" className="mx-4 mt-2 rounded-md border border-amber-500/50 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
        The account in this browser has changed. Save a local copy of your work before reloading to use the new account.
        Signing out here also signs out the current browser session.
      </div>}
      {connectionInterrupted && <div role="status" className="mx-4 mt-2 rounded-md border border-amber-500/50 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">
        Aeolus connection interrupted. Your session and local editor remain available; server saves may fail until connectivity returns.
      </div>}
      <Routes>
        <Route path="/" element={<Navigate to="/dashboard" replace />} />
        <Route path="/dashboard" element={<DashboardPage />} />
        <Route path="/dashboard/projects" element={<SiteProjects />} />
        <Route path="/dashboard/mqtt" element={
          <section className="space-y-3">
            <h1 className="text-2xl font-bold">MQTT tools</h1>
            <p className="text-sm text-secondary">Site-wide broker activity. Publishing can operate devices and trigger automations across tabs.</p>
            <Suspense fallback={<p role="status">Loading MQTT tools…</p>}><MqttTools /></Suspense>
          </section>
        } />
        <Route path="/connectors" element={<ConnectorsPage />} />
        <Route path="/data-store" element={<DataStorePage />} />
        <Route path="/users" element={<Navigate to="/security" replace />} />
        <Route path="/mqtt-security" element={<Navigate to="/security" replace />} />
        <Route path="/security" element={<SecurityPage />} />
        <Route path="/library" element={<LibraryPage />} />
        <Route path="/system" element={<Navigate to="/dashboard" replace />} />
        <Route path="/tab/:slug" element={<CustomTabPage onSearchDevices={search} />} />
        <Route path="*" element={<Navigate to="/dashboard" replace />} />
      </Routes>

      <ToastContainer />
      {(!match || tab) && (
        <DeviceSearch key={JSON.stringify([authUser?.id, scope, tab?.resources?.deviceIds])}
          openDeviceSearch={openDeviceSearch} onOpenMqtt={match ? undefined : () => navigate("/dashboard/mqtt")} />
      )}
    </Layout>
    </TabViewContext.Provider>
  );
}

function DeviceSearch({ openDeviceSearch, onOpenMqtt }: {
  openDeviceSearch: React.Ref<() => void>;
  onOpenMqtt?: () => void;
}) {
  const tab = useTabView();
  const { canInteract } = useTabPermission(tab?.tabId ?? null);
  const [selectedDeviceId, setSelectedDeviceId] = useState<string | null>(null);
  return (
    <>
      <AnimatePresence>
        {selectedDeviceId && <DeviceDetail readOnly={!!tab && !canInteract} deviceId={selectedDeviceId} onClose={() => setSelectedDeviceId(null)} />}
      </AnimatePresence>
      <CommandPalette ref={openDeviceSearch} onSelectDevice={setSelectedDeviceId} onOpenMqtt={onOpenMqtt} />
    </>
  );
}

// ---------------------------------------------------------------------------
// App — auth routing guard
// ---------------------------------------------------------------------------

export default function App() {
  const loading = useAuthStore((s) => s.loading);
  const connectionInterrupted = useAuthStore((s) => s.connectionInterrupted);
  const needsSetup = useAuthStore((s) => s.needsSetup);
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const dashboardSession = useDashboardStore(s => s.sessionVersion);
  const checkSetupNeeded = useAuthStore((s) => s.checkSetupNeeded);

  useEffect(() => {
    void checkSetupNeeded();
    // Local-first installations can vanish temporarily when the Pi reboots or
    // the laptop changes Wi-Fi. Recheck without discarding an in-progress editor.
    const recover = () => {
      const auth = useAuthStore.getState();
      if (auth.loading) void auth.checkSetupNeeded();
      else if (auth.connectionInterrupted) void auth.refresh();
    };
    const onVisibility = () => { if (document.visibilityState === "visible") recover(); };
    window.addEventListener("online", recover);
    window.addEventListener("focus", recover);
    document.addEventListener("visibilitychange", onVisibility);
    const timer = window.setInterval(recover, 15_000);
    return () => {
      window.removeEventListener("online", recover);
      window.removeEventListener("focus", recover);
      document.removeEventListener("visibilitychange", onVisibility);
      window.clearInterval(timer);
    };
  }, [checkSetupNeeded]);

  // Show loading spinner while checking auth state
  if (loading) {
    return (
      <div className="min-h-screen flex items-center justify-center bg-[#0B0F14]">
        <div role="status" className="text-[#9AA6B2] text-sm">{connectionInterrupted ? "Aeolus is unreachable. Reconnecting without discarding your session…" : "Loading…"}</div>
      </div>
    );
  }

  // First-run setup — no admin exists
  if (needsSetup) {
    return <SetupPage />;
  }

  // Not authenticated — show login
  if (!isAuthenticated) {
    return <LoginPage />;
  }

  // Rehydrate after an account or permission scope change, even when React
  // batches multiple auth transitions and never renders the login form.
  return <AuthenticatedApp key={dashboardSession} />;
}
