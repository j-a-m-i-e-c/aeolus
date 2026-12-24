// frontend/src/store/mqtt-provisioning-store.ts — Zustand store for MQTT provisioning state

import { create, type StoreApi } from "zustand";
import { authFetch } from "../lib/auth-fetch";
import { API_URL } from "../lib/env";

// ---- Types ----

export type SecurityLevel = "open" | "shared_password" | "per_device";

export interface MqttCredentialListItem {
  id: string;
  deviceName: string;
  username: string;
  createdAt: number;
}

export interface MqttCredential {
  id: string;
  deviceName: string;
  username: string;
  password: string;
}

export interface SecurityStatus {
  level: SecurityLevel;
  sharedCredential: { username: string; password: string } | null;
  backendConnected: boolean;
  brokerManagementAvailable: boolean;
}

// ---- API helpers ----

async function request<T>(path: string, options?: RequestInit): Promise<T> {
  const res = await authFetch(`${API_URL}${path}`, {
    headers: { "Content-Type": "application/json" },
    ...options,
  });
  if (!res.ok) {
    const body = await res.json().catch(() => ({ error: res.statusText }));
    throw new Error(body.error || `Request failed: ${res.status}`);
  }
  return res.json();
}

function hasIdentity(item: Pick<MqttCredential, "id" | "username" | "deviceName">): boolean {
  return [item?.id, item?.username, item?.deviceName].every(value => typeof value === "string" && value.trim() !== "");
}

// ---- State interface ----

type SecurityWrite = "level change" | "password regeneration";

interface MqttProvisioningState {
  status: "idle" | "reading" | "ready" | "error";
  pendingChange: SecurityWrite | null;
  unconfirmedChange: SecurityWrite | null;
  leavePanel: () => void;
  level: SecurityLevel;
  sharedCredential: { username: string; password: string } | null;
  credentials: MqttCredentialListItem[];
  credentialListStatus: "idle" | "loading" | "ready" | "error";
  credentialWritePending: boolean;
  unconfirmedWrite: "creation" | "revocation" | null;
  loading: boolean;
  brokerManagementAvailable: boolean;

  fetchStatus: (preview?: boolean) => Promise<void>;
  setLevel: (level: SecurityLevel) => Promise<void>;
  regenerateSharedPassword: () => Promise<void>;
  createCredential: (deviceName: string) => Promise<MqttCredential>;
  revokeCredential: (id: string) => Promise<void>;
  fetchCredentials: () => Promise<void>;
}

// ---- Store ----

let credentialRead = 0;
let statusRequest = 0;
let panelSession = 0;

function credential(value: SecurityStatus["sharedCredential"]) {
  if (typeof value?.username !== "string" || !value.username.trim()
    || typeof value.password !== "string" || !value.password.trim()) {
    throw new Error("Invalid shared credential");
  }
  return { username: value.username, password: value.password };
}

// GET describes saved settings, not live broker verification. A write owns
// status until it settles, even if its panel goes away in the meantime.
async function updateSecurity(
  set: StoreApi<MqttProvisioningState>["setState"],
  get: StoreApi<MqttProvisioningState>["getState"],
  operation: "read" | "regenerate" | SecurityLevel, preview = false,
) {
  const write = operation === "read" ? null : operation === "regenerate" ? "password regeneration" : "level change";
  if (get().pendingChange || get().credentialWritePending || (write && get().status === "error")) return;
  const version = ++statusRequest;
  credentialRead++;
  set({ status: "reading", sharedCredential: null, pendingChange: write, loading: true,
    credentials: [], credentialListStatus: "idle" });
  try {
    let result: Pick<SecurityStatus, "level" | "sharedCredential" | "brokerManagementAvailable">;
    if (operation === "regenerate") {
      const value = await request<SecurityStatus["sharedCredential"]>(
        "/api/mqtt/provisioning/shared/regenerate", { method: "POST" },
      );
      result = { level: "shared_password", sharedCredential: credential(value),
        brokerManagementAvailable: get().brokerManagementAvailable };
    } else {
      // Only GET includes brokerManagementAvailable. PUT returns the service status directly.
      const status = operation === "read"
        ? await request<SecurityStatus>("/api/mqtt/provisioning/status")
        : await request<SecurityStatus>("/api/mqtt/provisioning/level", {
          method: "PUT", body: JSON.stringify({ level: operation }),
        });
      const managed = operation === "read" ? status.brokerManagementAvailable : get().brokerManagementAvailable;
      if (typeof managed !== "boolean" || typeof status.backendConnected !== "boolean"
        || !["open", "shared_password", "per_device"].includes(status.level)
        || (write && status.level !== operation)) throw new Error("Invalid security status");
      result = {
        level: status.level, brokerManagementAvailable: managed,
        sharedCredential: status.level === "shared_password" && !preview && (write || status.sharedCredential !== null)
          ? credential(status.sharedCredential) : null,
      };
    }
    if (version === statusRequest) set({ ...result, status: "ready", pendingChange: null,
      unconfirmedChange: write ? null : get().unconfirmedChange, loading: get().credentialListStatus === "loading" });
  } catch {
    if (version === statusRequest) set({ status: "error", pendingChange: null,
      unconfirmedChange: write ?? get().unconfirmedChange, loading: get().credentialListStatus === "loading" });
  } finally {
    if (write && version !== statusRequest) set({ pendingChange: null, loading: false });
  }
}

export const useMqttProvisioningStore = create<MqttProvisioningState>((set, get) => ({
  status: "idle",
  pendingChange: null,
  unconfirmedChange: null,
  level: "open",
  sharedCredential: null,
  credentials: [],
  credentialListStatus: "idle",
  credentialWritePending: false,
  unconfirmedWrite: null,
  loading: false,
  brokerManagementAvailable: false,

  leavePanel: () => {
    panelSession++;
    credentialRead++;
    statusRequest++;
    set({ status: "idle", sharedCredential: null, credentials: [], credentialListStatus: "idle",
      unconfirmedChange: null, unconfirmedWrite: null, brokerManagementAvailable: false,
      loading: Boolean(get().pendingChange || get().credentialWritePending) });
  },

  fetchStatus: (preview) => updateSecurity(set, get, "read", preview),
  setLevel: level => updateSecurity(set, get, level),
  regenerateSharedPassword: () => updateSecurity(set, get, "regenerate"),

  createCredential: async (deviceName) => {
    if (get().credentialWritePending || get().pendingChange) throw new Error("Credential update already in progress");
    const session = panelSession;
    credentialRead++;
    set({ loading: true, credentialWritePending: true });
    try {
      const credential = await request<MqttCredential>("/api/mqtt/provisioning/credentials", {
        method: "POST",
        body: JSON.stringify({ deviceName }),
      });
      if (session !== panelSession) throw new Error("Credential panel closed");
      if (!hasIdentity(credential) || typeof credential.password !== "string" || !credential.password.trim()) {
        throw new Error("Incomplete credential response");
      }
      // The password exists only in this response. Hand it straight to the
      // dialog even if the metadata refresh stalls or fails.
      void get().fetchCredentials();
      return credential;
    } catch (err) {
      if (session !== panelSession) throw err;
      // A lost response does not prove the write failed. Only a new list
      // request may replace this warning, never an earlier snapshot.
      credentialRead++;
      set({ credentialListStatus: "idle", unconfirmedWrite: "creation" });
      throw err;
    } finally {
      set({ credentialWritePending: false, loading: get().credentialListStatus === "loading" });
    }
  },

  revokeCredential: async (id) => {
    if (get().credentialWritePending || get().pendingChange) return;
    const session = panelSession;
    credentialRead++;
    set({ loading: true, credentialWritePending: true });
    try {
      const result = await request<{ success: boolean }>(`/api/mqtt/provisioning/credentials/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      if (session !== panelSession) return;
      if (result?.success !== true) throw new Error("Revocation was not confirmed");
      set((prev) => ({ credentials: prev.credentials.filter((c) => c.id !== id) }));
      // A pending snapshot may still contain the revoked row.
      if (get().credentialListStatus === "loading") void get().fetchCredentials();
    } catch {
      if (session !== panelSession) return;
      credentialRead++;
      set({ credentialListStatus: "idle", unconfirmedWrite: "revocation" });
    } finally {
      set({ credentialWritePending: false, loading: get().credentialListStatus === "loading" });
    }
  },

  fetchCredentials: async () => {
    const read = ++credentialRead;
    set({ loading: true, credentialListStatus: "loading" });
    try {
      const rows = await request<MqttCredentialListItem[]>("/api/mqtt/provisioning/credentials");
      if (read !== credentialRead) return;
      if (!Array.isArray(rows) || !rows.every(row => hasIdentity(row)
        && Number.isSafeInteger(row.createdAt) && Number.isFinite(new Date(row.createdAt).getTime()))) {
        throw new Error("Invalid credential list");
      }
      const credentials = rows.map(({ id, deviceName, username, createdAt }) => ({ id, deviceName, username, createdAt }));
      set({ credentials, credentialListStatus: "ready", unconfirmedWrite: null, loading: get().credentialWritePending });
    } catch {
      if (read !== credentialRead) return;
      set({ credentialListStatus: "error", loading: get().credentialWritePending });
    }
  },
}));
