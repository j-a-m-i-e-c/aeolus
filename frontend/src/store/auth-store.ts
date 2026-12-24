// frontend/src/store/auth-store.ts — Zustand store for authentication state

import { create } from "zustand";
import { API_URL, PUBLIC_DEMO } from "../lib/env";

export interface AuthUser {
  id: string;
  username: string;
  role: "admin" | "user";
  groupId: string | null;
}

interface AuthState {
  /** Login and permission scope, independent of ordinary token reissues. */
  session: symbol;
  accessToken: string | null;
  user: AuthUser | null;
  isAuthenticated: boolean;
  needsSetup: boolean;
  loading: boolean;
  connectionInterrupted: boolean;
  accountChanged: boolean;
  demoSession: boolean;

  login: (username: string, password: string) => Promise<void>;
  logout: () => Promise<void>;
  refresh: () => Promise<boolean>;
  setup: (username: string, password: string) => Promise<void>;
  checkSetupNeeded: () => Promise<void>;
  /** Obtain (or renew) an anonymous public-demo session. Only used when PUBLIC_DEMO. */
  initDemoSession: () => Promise<boolean>;
}

/** Interval ID for silent refresh timer */
let refreshTimer: ReturnType<typeof setInterval> | null = null;
let lastUserInteraction = Date.now();
if (typeof window !== "undefined") {
  // Activity means a deliberate gesture, not a silent API poll or open tab.
  for (const event of ["keydown", "pointerdown", "input", "touchstart"]) {
    window.addEventListener(event, () => { lastUserInteraction = Date.now(); }, { passive: true });
  }
}

/** Duration before token expiry to trigger refresh (13 minutes in ms) */
const REFRESH_INTERVAL_MS = 13 * 60 * 1000;

function startRefreshTimer(refresh: () => Promise<boolean>) {
  stopRefreshTimer();
  refreshTimer = setInterval(() => { void refresh(); }, REFRESH_INTERVAL_MS);
}

function stopRefreshTimer() {
  if (refreshTimer) {
    clearInterval(refreshTimer);
    refreshTimer = null;
  }
}

/** Decode JWT payload without verification (client-side only) */
function decodeTokenPayload(token: string): AuthUser | null {
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return null;
    const payload = JSON.parse(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/")));
    if (typeof payload.userId !== "string" || !payload.userId.trim()) return null;
    return {
      id: payload.userId,
      username: payload.username,
      role: payload.role,
      groupId: payload.groupId ?? null,
    };
  } catch {
    return null;
  }
}

// Two App recovery ticks. A hung shared request must not block future recovery.
const REFRESH_TIMEOUT_MS = 30_000;

export const useAuthStore = create<AuthState>((set, get) => {
  let changing: symbol | undefined;
  let pending: { controller: AbortController; result: Promise<boolean> } | undefined;

  function beginChange() {
    const owner = Symbol();
    changing = owner;
    pending?.controller.abort();
    pending = undefined;
    return owner;
  }

  async function signIn(endpoint: "login" | "setup", username: string, password: string) {
    const owner = beginChange();
    try {
      const res = await fetch(`${API_URL}/api/auth/${endpoint}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: "include",
        body: JSON.stringify({ username, password }),
      });
      if (!res.ok) {
        const fallback = endpoint === "login" ? "Login failed" : "Setup failed";
        const body = await res.json().catch(() => ({}));
        throw new Error(body.error || fallback);
      }

      const { accessToken } = await res.json();
      if (changing !== owner) throw new Error("Sign-in superseded");
      const user = decodeTokenPayload(accessToken);
      if (!user) throw new Error("Invalid sign-in response");
      startRefreshTimer(get().refresh);
      set({
        session: owner, accountChanged: false, demoSession: false, accessToken, user,
        isAuthenticated: true, needsSetup: false, loading: false, connectionInterrupted: false,
      });
    } finally {
      if (changing === owner) changing = undefined;
    }
  }

  async function logout() {
    const { accessToken } = get();
    const owner = beginChange();
    stopRefreshTimer();
    // Retire credentials immediately. Wait for the cookie-clearing response
    // before showing the login form, even when recovery events arrive.
    set({
      session: owner, accountChanged: false, demoSession: false, accessToken: null, user: null, isAuthenticated: false,
      loading: true, connectionInterrupted: false,
    });
    try {
      await fetch(`${API_URL}/api/auth/logout`, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
        },
        credentials: "include",
      });
    } catch {
      // Logout is best-effort.
    } finally {
      if (changing === owner) {
        changing = undefined;
        set({ loading: false });
      }
    }
  }

  function interrupted(demo: boolean) {
    if (demo) {
      // An existing two-hour demo token can outlive a failed renewal.
      if (!get().isAuthenticated) set({ loading: false });
    } else {
      // Keep an open editor or the initial reconnect screen on network/5xx errors.
      set({ connectionInterrupted: true });
    }
    return false;
  }

  function accountChanged() {
    // Retire outstanding retries. Preserve the editor and local identity.
    stopRefreshTimer();
    set({ session: Symbol(), accountChanged: true, connectionInterrupted: false });
    return false;
  }

  async function renew(demo: boolean, signal: AbortSignal) {
    const initial = get().loading && !get().isAuthenticated;
    try {
      const res = await fetch(`${API_URL}/api/auth/${demo ? "demo-session" : "refresh"}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        credentials: demo ? "same-origin" : "include",
        // Startup and passive recovery are not deliberate user activity.
        body: demo || initial ? undefined : JSON.stringify({
          active: typeof document !== "undefined" && document.visibilityState === "visible"
            && Date.now() - lastUserInteraction < 14 * 60_000,
          expectedUserId: get().user?.id,
        }),
        signal,
      });
      if (signal.aborted) return false;
      if (!demo && (res.status === 401 || res.status === 403)) {
        let needsSetup = false;
        if (initial) {
          // Only a definitive rejection warrants asking about first-run setup.
          const status = await fetch(`${API_URL}/api/auth/status`, {
            headers: { "Content-Type": "application/json" }, signal,
          });
          if (!status.ok) throw new Error("Status unavailable");
          needsSetup = (await status.json()).needsSetup === true;
          if (signal.aborted) return false;
        }
        stopRefreshTimer();
        set({
          session: Symbol(), accessToken: null, user: null, isAuthenticated: false,
          needsSetup, loading: false, connectionInterrupted: false,
        });
        return false;
      }
      if (!demo && res.status === 409) {
        const body = await res.json();
        if (signal.aborted) return false;
        if (body?.details?.reason === "refresh-account-changed") return accountChanged();
      }
      if (!res.ok) return interrupted(demo);

      const { accessToken } = await res.json();
      if (signal.aborted) return false;
      const user = decodeTokenPayload(accessToken);
      // A different tab may have replaced the shared cookie. Never switch
      // principals underneath a viewer or retry a command as someone else.
      const current = get().user;
      if (!user) return interrupted(demo);
      if (current && current.id !== user.id) return accountChanged();
      // A valid renewal can also grant or remove permissions. Authorize new
      // requests with those grants, never retry an earlier request under them.
      const changedScope = current && (current.role !== user.role || current.groupId !== user.groupId);
      if (demo || initial) startRefreshTimer(demo ? get().initDemoSession : get().refresh);
      set({
        session: changedScope ? Symbol() : get().session,
        accessToken, user, demoSession: demo, isAuthenticated: true, needsSetup: false,
        loading: false, connectionInterrupted: false,
      });
      return true;
    } catch {
      return signal.aborted ? false : interrupted(demo);
    }
  }

  // StrictMode startup, the timer, focus/online recovery and API 401s all
  // share one attempt. Release waiters even when the transport ignores abort.
  function refresh(demo: boolean) {
    if (changing || get().accountChanged || (!demo && !get().loading && !get().isAuthenticated)) return Promise.resolve(false);
    if (pending) return pending.result;

    const controller = new AbortController();
    const { signal } = controller;
    const cancelled = new Promise<boolean>(resolve => {
      signal.addEventListener("abort", () => resolve(false), { once: true });
    });
    const deadline = setTimeout(() => {
      controller.abort();
      interrupted(demo);
    }, REFRESH_TIMEOUT_MS);
    const result = Promise.race([renew(demo, signal), cancelled]).finally(() => {
      clearTimeout(deadline);
      if (pending?.controller === controller) pending = undefined;
    });
    pending = { controller, result };
    return result;
  }

  return {
    session: Symbol(),
    accountChanged: false,
    demoSession: false,
    accessToken: null,
    user: null,
    isAuthenticated: false,
    needsSetup: false,
    loading: true,
    connectionInterrupted: false,

    login: (username, password) => signIn("login", username, password),
    setup: (username, password) => signIn("setup", username, password),
    logout,
    refresh: () => refresh(get().demoSession),
    initDemoSession: async () => {
      // Keeping a still-valid demo session is allowed. Only an actual
      // renewal counts as success for an API retry through refresh().
      const { session } = get();
      if (await refresh(true)) return true;
      return get().session === session && get().isAuthenticated && get().user?.username === "demo";
    },
    checkSetupNeeded: async () => {
      // A credential login after demo sign-out still renews via its cookie.
      if (PUBLIC_DEMO && get().loading && !get().isAuthenticated) await get().initDemoSession();
      else await get().refresh();
    },
  };
});
