// A write acknowledgement, the current form, and a refresh of the directory
// are independent. In particular a failed read must never replay a write.
import { useCallback, useEffect, useRef, useState } from "react";
import { authFetch } from "../lib/auth-fetch";
import { API_URL } from "../lib/env";

type Resource = "users" | "groups";
type Action = "create" | "update" | "delete";
const outcomes = { create: "created", update: "updated", delete: "deleted" };

export function useAccountList<T extends { id: string }>(
  resource: Resource, valid: (row: T) => boolean, revision = 0,
) {
  const [rows, setRows] = useState<T[] | null>(null);
  const [status, setStatus] = useState<"loading" | "ready" | "failed">("loading");
  const request = useRef<object | null>(null);

  const refresh = useCallback(() => {
    const version = {};
    request.current = version;
    setStatus("loading");
    const load = async () => {
      const response = await authFetch(`${API_URL}/api/auth/${resource}`);
      if (!response.ok) throw new Error();
      const data: unknown = await response.json();
      if (!Array.isArray(data) || !data.every(row => row && typeof row.id === "string" && row.id && valid(row))
          || new Set(data.map(row => row.id)).size !== data.length) throw new Error();
      if (request.current === version) {
        setRows(data);
        setStatus("ready");
      }
    };
    load().catch(() => {
      if (request.current === version) setStatus("failed");
    });
  }, [resource, valid]);

  useEffect(() => {
    refresh();
    return () => { request.current = null; };
  }, [refresh, revision]);

  const warning = (message: string, label: string) => status === "failed" && (
    <div role="alert" className="text-sm text-amber-300">
      <span>{message}</span>{" "}
      <button type="button" className="underline" onClick={refresh}>Refresh {label}</button>
    </div>
  );
  return { rows, status, refresh, warning };
}

type Change = {
  name: string;
  close: () => void;
  refuse: (message: string) => void;
} & (
  | { action: "create"; id?: never; body: Record<string, unknown> }
  | { action: "update"; id: string; body: Record<string, unknown> }
  | { action: "delete"; id: string; body?: never }
);

async function submit(resource: Resource, { action, name, id, body }: Change) {
  const method = { create: "POST", update: "PUT", delete: "DELETE" }[action];
  try {
    const response = await authFetch(`${API_URL}/api/auth/${resource}${id ? "/" + id : ""}`, {
      method, body: JSON.stringify(body),
    });
    const result = await response.json().catch(() => null) as Record<string, unknown> | null;
    if (!response.ok && response.status < 500) {
      return { refusal: typeof result?.error === "string" && result.error.trim()
        ? result.error : `Failed to ${action} ${resource.slice(0, -1)}` };
    }
    if (!response.ok || !result) return { confirmed: false };
    if (action === "delete") return { confirmed: result.success === true };
    if (typeof result.id !== "string" || !result.id.trim() || (id && result.id !== id)) return { confirmed: false };

    // Passwords are write-only. Check the target and the other submitted fields.
    if (resource === "users") return {
      confirmed: result.username === name && Object.entries(body).every(([key, value]) =>
        key === "password" || result[key] === value),
    };
    const received = result.tabAssignments;
    const sent = body.tabAssignments;
    return {
      confirmed: result.name === name && Array.isArray(sent) && Array.isArray(received)
        && received.length === sent.length && sent.every((a, index) =>
          received[index]?.tabId === a.tabId && received[index]?.permission === a.permission),
    };
  } catch {
    // Losing the response does not tell us whether the server committed.
    return { confirmed: false };
  }
}

export function useAccountChange(resource: Resource, refresh: () => void, onChanged?: () => void) {
  // Keep only operation identity here, never form fields or passwords.
  type Operation = { action: Action; id?: string; dismissed: boolean };
  const active = useRef<Operation | null>(null);
  const [pending, setPending] = useState<Operation | null>(null);
  const [notice, setNotice] = useState<{ owner: Operation; error: boolean; text: string } | null>(null);
  useEffect(() => () => { active.current = null; }, []);

  const dismiss = (action: Action) => {
    if (active.current?.action === action) {
      active.current.dismissed = true;
      setPending({ ...active.current });
    }
  };

  const write = (change: Change) => {
    if (active.current) return;
    const { action, name, id } = change;
    const operation = { action, id, dismissed: false };
    active.current = operation;
    setPending({ ...operation });
    setNotice(null);
    submit(resource, change).then(result => {
      if (active.current !== operation) return;
      active.current = null;
      setPending(null);
      if (result.refusal) {
        if (operation.dismissed) setNotice({ owner: operation, error: true, text: `${name} · ${result.refusal}` });
        else change.refuse(result.refusal);
        return;
      }
      if (!operation.dismissed) change.close();
      const passwordWarning = action === "update" && change.body && "password" in change.body
        ? " The list cannot confirm a password reset." : "";
      setNotice(result.confirmed
        ? { owner: operation, error: false, text: `${name} · ${outcomes[action]}` }
        : { owner: operation, error: true, text: `Could not confirm ${action} for ${name}. Check the list before trying again.${passwordWarning}` });
      refresh();
      return onChanged?.();
    }).catch(() => {
      // A sibling refresh can fail after the server has already committed.
      setNotice(previous => previous?.owner === operation
        ? { ...previous, error: true, text: `${previous.text} · Could not refresh related account data.` }
        : previous);
    });
  };

  return {
    write, dismiss, busy: !!pending, lockedId: pending?.id,
    saving: pending?.dismissed ? null : pending?.action,
    notice: notice && <p role={notice.error ? "alert" : "status"} className={notice.error ? "text-xs text-amber-300" : "text-xs text-[#73D99A]"}>{notice.text}</p>,
  };
}
