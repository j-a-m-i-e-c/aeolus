import { useCallback, useEffect, useRef, useState } from "react";
import { Plus } from "lucide-react";
import { authFetch } from "../lib/auth-fetch";
import { API_URL } from "../lib/env";

interface Settings {
  revision: number;
  enabled: boolean;
  networks: string[];
  suggestions: string[];
  projects: { id: string; name: string; allowed: boolean }[];
}

type Change = Pick<Settings, "revision" | "enabled" | "networks"> & { projectIds: string[] };

type Status =
  | { kind: "loading" | "ready" | "saving" | "saved" }
  | { kind: "refused" | "reload"; message: string };

function validSettings(value: Settings | null): value is Settings {
  const strings = (items: unknown) => Array.isArray(items) && items.every(item => typeof item === "string");
  return !!value && Number.isSafeInteger(value.revision) && typeof value.enabled === "boolean" &&
    strings(value.networks) && strings(value.suggestions) && Array.isArray(value.projects) &&
    value.projects.every(p => p && typeof p.id === "string" && typeof p.name === "string" && typeof p.allowed === "boolean");
}

export function AutomationNetworking() {
  const [saved, setSaved] = useState<Settings>();
  const [enabled, setEnabled] = useState(false);
  const [ranges, setRanges] = useState("");
  const [selected, setSelected] = useState<string[]>([]);
  const [status, setStatus] = useState<Status>({ kind: "loading" });
  const pending = useRef<AbortController | null>(null);

  // A lost receipt may mean the new permissions already apply. Require a fresh
  // read before another write and never merge grants across revisions.
  const request = useCallback(async (change?: Change) => {
    if (pending.current) return;
    const controller = new AbortController();
    pending.current = controller;
    const { signal } = controller;
    setStatus({ kind: change ? "saving" : "loading" });
    const failure: Status = { kind: "reload", message: change
      ? "Could not confirm the change. It may already be active. Reload to check the saved settings."
      : "Could not load automation networking settings." };
    const timer = setTimeout(() => {
      pending.current = null;
      controller.abort();
      setStatus(failure);
    }, 30_000);
    signal.addEventListener("abort", () => clearTimeout(timer), { once: true });
    try {
      const res = await authFetch(`${API_URL}/api/system/automation-networking`, change
        ? { method: "PUT", body: JSON.stringify(change), signal }
        : { cache: "no-store", signal });
      if (signal.aborted) return;
      if (change && res.status === 409) {
        setStatus({ kind: "reload", message: "Settings changed elsewhere. Reload to discard your edits and review the saved permissions." });
        return;
      }
      const data = await res.json().catch(() => null);
      if (signal.aborted) return;
      if (change && res.status === 400) {
        const message = typeof data?.error === "string" && data.error !== "Validation failed"
          ? data.error : "Enter up to 32 private IPv4 networks, one per line, such as 192.168.1.0/24.";
        setStatus({ kind: "refused", message });
        return;
      }
      if (!res.ok || !validSettings(data) || (change && data.revision !== change.revision + 1)) {
        setStatus(failure);
        return;
      }
      setSaved(data);
      setEnabled(data.enabled);
      setRanges(data.networks.join("\n"));
      setSelected(data.projects.filter(p => p.allowed).map(p => p.id));
      setStatus({ kind: change ? "saved" : "ready" });
    } catch {
      if (!signal.aborted) setStatus(failure);
    } finally {
      clearTimeout(timer);
      if (pending.current === controller) pending.current = null;
    }
  }, []);

  useEffect(() => {
    void request();
    return () => {
      pending.current?.abort();
      pending.current = null;
    };
  }, [request]);

  const issue = "message" in status && <div className="space-y-2">
    <p role="alert" className="text-red-300">{status.message}</p>
    {status.kind === "reload" && <button type="button" className="text-accent underline"
      onClick={() => void request()}>Reload saved settings</button>}
  </div>;
  if (!saved) return issue || <p role="status" className="text-secondary">Loading automation networking…</p>;

  const networks = ranges.split("\n").map(line => line.trim()).filter(Boolean);
  const suggestions = saved.suggestions.filter(range => !networks.includes(range));
  // Library installations may share a display name. Never leave an admin
  // guessing which copy receives access.
  const names = new Set<string>();
  const duplicates = new Set<string>();
  for (const project of saved.projects) {
    if (names.has(project.name)) duplicates.add(project.name);
    names.add(project.name);
  }
  const dirty = enabled !== saved.enabled || networks.join("\n") !== saved.networks.join("\n") ||
    saved.projects.some(p => p.allowed !== selected.includes(p.id));
  const locked = status.kind === "loading" || status.kind === "saving" || status.kind === "reload";
  const missingNetwork = enabled && networks.length === 0;
  const canSave = dirty && !locked && !missingNetwork;
  const edit = () => setStatus({ kind: "ready" });

  return (
    <section className="max-w-4xl rounded-xl border bg-surface p-4 sm:p-6 text-sm text-primary space-y-5">
      <fieldset aria-label="Automation networking" disabled={locked} className="space-y-5 min-w-0">
        <label className="flex items-center gap-3 cursor-pointer font-semibold text-base">
          <input type="checkbox" role="switch" checked={enabled} aria-describedby="local-http-help"
            className="w-10 h-6 shrink-0 cursor-pointer appearance-none rounded-full bg-slate-600 p-1 checked:bg-primary after:block after:size-4 after:rounded-full after:bg-white after:transition-transform after:content-[''] checked:after:translate-x-4"
            onChange={e => { edit(); setEnabled(e.target.checked); }} />
          Allow local HTTP requests
        </label>
        <p id="local-http-help" className="text-secondary">
          Each selected project can use <code>http.get</code> and <code>http.post</code> in Logic on all approved networks.
          Turn this off to pause local access across this installation without clearing your choices.
        </p>
        <div className="grid gap-6 md:grid-cols-2 border-t pt-5">
          <div className="space-y-2">
            <label htmlFor="approved-networks" className="font-semibold">Approved networks</label>
            <p id="network-help" className="text-secondary text-xs leading-relaxed">
              Enter one private IPv4 network per line in CIDR format. A network may include your router and other services.
            </p>
            <textarea id="approved-networks" rows={4} spellCheck={false} value={ranges}
              aria-describedby="network-help" placeholder="192.168.1.0/24"
              className="block w-full rounded-lg border bg-background px-3 py-2 font-mono text-sm"
              onChange={e => { edit(); setRanges(e.target.value); }} />
            {missingNetwork && <p className="text-amber-300 text-xs">Add a network to enable local HTTP.</p>}
            {suggestions.length > 0 && <div className="flex flex-wrap items-center gap-2 text-xs text-secondary">
              Detected networks
              {suggestions.map(range => <button key={range} type="button" aria-label={`Add ${range}`}
                onClick={() => { edit(); setRanges([...networks, range].join("\n")); }}
                className="flex items-center gap-1 rounded-md bg-elevated border px-2 py-1.5 font-mono text-accent">
                <Plus size={14} aria-hidden="true" />{range}
              </button>)}
            </div>}
          </div>
          <fieldset className="space-y-2 min-w-0" aria-describedby="project-help">
            <legend className="font-semibold">Automation Projects</legend>
            <p id="project-help" className="text-secondary text-xs leading-relaxed">
              Choose projects whose Logic you trust. Only saved, admin-controlled projects appear here.
            </p>
            {saved.projects.length === 0 ? <p className="text-secondary">No eligible projects yet.</p> :
              <div className="max-h-64 overflow-auto rounded-lg border divide-y divide-[#2A3441]">
                {saved.projects.map(p => <label key={p.id} className="flex items-center gap-2.5 cursor-pointer px-3 py-2.5 hover:bg-elevated">
                  <input type="checkbox" checked={selected.includes(p.id)} className="accent-primary shrink-0 size-4"
                    onChange={e => { edit(); setSelected(e.target.checked ? [...selected, p.id] : selected.filter(id => id !== p.id)); }} />
                  <span className="break-words min-w-0">{p.name}{" "}
                    {duplicates.has(p.name) && <code className="block text-xs text-secondary">{p.id}</code>}
                  </span>
                </label>)}
              </div>}
          </fieldset>
        </div>
      </fieldset>
      {issue}
      <div className="flex flex-wrap items-center gap-3 border-t pt-4">
        <button type="button" disabled={!canSave}
          onClick={() => void request({ revision: saved.revision, enabled, networks, projectIds: selected })}
          className="rounded-lg px-4 py-2 bg-primary font-semibold text-background disabled:opacity-50">
          Save changes
        </button>
        <span role="status" className="text-secondary">
          {status.kind === "saving" ? "Saving…" : status.kind === "loading" ? "Reloading…" :
            status.kind === "saved" ? "Changes saved" : dirty ? "Unsaved changes" : null}
        </span>
      </div>
    </section>
  );
}
