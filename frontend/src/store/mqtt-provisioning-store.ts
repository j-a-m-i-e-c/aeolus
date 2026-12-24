// frontend/src/store/mqtt-provisioning-store.ts — Zustand store for MQTT provisioning state

import { create } from "zustand";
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
  const { authFetch } = await import("../lib/auth-fetch");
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

interface MqttProvisioningState {
  level: SecurityLevel;
  sharedCredential: { username: string; password: string } | null;
  credentials: MqttCredentialListItem[];
  credentialListStatus: "idle" | "loading" | "ready" | "error";
  credentialWritePending: boolean;
  unconfirmedWrite: "creation" | "revocation" | null;
  loading: boolean;
  brokerManagementAvailable: boolean;

  fetchStatus: () => Promise<void>;
  setLevel: (level: SecurityLevel) => Promise<void>;
  regenerateSharedPassword: () => Promise<void>;
  createCredential: (deviceName: string) => Promise<MqttCredential>;
  revokeCredential: (id: string) => Promise<void>;
  fetchCredentials: () => Promise<void>;
}

// ---- Store ----

let credentialRead = 0;

export const useMqttProvisioningStore = create<MqttProvisioningState>((set, get) => ({
  // Initial state
  level: "open",
  sharedCredential: null,
  credentials: [],
  credentialListStatus: "idle",
  credentialWritePending: false,
  unconfirmedWrite: null,
  loading: false,
  brokerManagementAvailable: false,

  // ---- Actions ----

  fetchStatus: async () => {
    set({ loading: true });
    try {
      const status = await request<SecurityStatus>("/api/mqtt/provisioning/status");
      set({
        level: status.level,
        sharedCredential: status.sharedCredential,
        brokerManagementAvailable: status.brokerManagementAvailable,
        loading: false,
      });
    } catch (err) {
      console.warn("[mqtt-provisioning-store] Failed to fetch status:", err);
      set({ loading: false });
    }
  },

  setLevel: async (level) => {
    set({ loading: true });
    try {
      const status = await request<SecurityStatus>("/api/mqtt/provisioning/level", {
        method: "PUT",
        body: JSON.stringify({ level }),
      });
      set({
        level: status.level,
        sharedCredential: status.sharedCredential,
        loading: false,
      });
    } catch (err) {
      console.warn("[mqtt-provisioning-store] Failed to set level:", err);
      set({ loading: false });
    }
  },

  regenerateSharedPassword: async () => {
    set({ loading: true });
    try {
      const credential = await request<{ username: string; password: string }>(
        "/api/mqtt/provisioning/shared/regenerate",
        { method: "POST" },
      );
      set({ sharedCredential: credential, loading: false });
    } catch (err) {
      console.warn("[mqtt-provisioning-store] Failed to regenerate shared password:", err);
      set({ loading: false });
    }
  },

  createCredential: async (deviceName) => {
    if (get().credentialWritePending) throw new Error("Credential update already in progress");
    credentialRead++;
    set({ loading: true, credentialWritePending: true });
    try {
      const credential = await request<MqttCredential>("/api/mqtt/provisioning/credentials", {
        method: "POST",
        body: JSON.stringify({ deviceName }),
      });
      if (!hasIdentity(credential) || typeof credential.password !== "string" || !credential.password.trim()) {
        throw new Error("Incomplete credential response");
      }
      // The password exists only in this response. Hand it straight to the
      // dialog even if the metadata refresh stalls or fails.
      void get().fetchCredentials();
      return credential;
    } catch (err) {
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
    if (get().credentialWritePending) return;
    credentialRead++;
    set({ loading: true, credentialWritePending: true });
    try {
      const result = await request<{ success: boolean }>(`/api/mqtt/provisioning/credentials/${encodeURIComponent(id)}`, {
        method: "DELETE",
      });
      if (result?.success !== true) throw new Error("Revocation was not confirmed");
      set((prev) => ({ credentials: prev.credentials.filter((c) => c.id !== id) }));
      // A pending snapshot may still contain the revoked row.
      if (get().credentialListStatus === "loading") void get().fetchCredentials();
    } catch {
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
