import { lazy, Suspense, useState } from "react";
import type { TabResourcesConfig } from "../../lib/tab-resources";
import { useAuthStore } from "../../store/auth-store";
import { useDashboardStore } from "../../store/dashboard-store";
import { inventorySession, missingLinks, useInventory } from "./use-inventory";

const AccessComparison = lazy(() => import("./AccessComparison")
  .catch(() => ({ default: () => <p role="alert">Could not load the comparison. Reload the dashboard and try again.</p> })));

export function SiteInventory({ onOpenProjects }: { onOpenProjects?: () => void }) {
  const session = useAuthStore(inventorySession);
  const [opened, setOpened] = useState<symbol>();
  const [refresh, setRefresh] = useState(0);
  const revision = useDashboardStore(s => s.layoutRevision);
  if (!session) return null;
  const open = opened === session;
  return (
    <section className="rounded-xl border border-[#30363D] bg-[#161B22] p-4">
      <div className="flex items-center justify-between gap-3">
        <button type="button" className="py-2 text-sm font-semibold text-[#E6EDF3]" aria-expanded={open}
          onClick={() => setOpened(open ? undefined : session)}>Site inventory <span aria-hidden>{open ? "−" : "+"}</span></button>
        {open && <button type="button" className="py-2 text-xs text-accent" onClick={() => setRefresh(r => r + 1)}>Refresh inventory</button>}
      </div>
      <p className="text-xs text-[#A7B6C5]">Check where projects, devices and collections appear, including anything missing or without a tab.</p>
      {open && onOpenProjects && <button type="button" className="mt-2 py-2 text-xs text-accent" onClick={onOpenProjects}>
        Open all projects
      </button>}
      {open && <InventoryList key={`${revision}-${refresh}`} session={session} />}
    </section>
  );
}

function InventoryList({ session }: { session: symbol }) {
  const { inventory, failed } = useInventory(session);
  const [compare, setCompare] = useState(false);
  const tabs = useDashboardStore(s => s.tabs);
  const panes = useDashboardStore(s => s.panes);
  if (failed) return <p role="alert">Could not load the inventory. Check your connection and refresh the inventory.</p>;
  if (!inventory) return <p role="status">Loading site inventory…</p>;

  const name = (id: string) => tabs.find(tab => tab.id === id)?.name ?? `Missing tab (${id})`;
  const placements = (ids: string[]) => ids.length ? `Panes in ${ids.map(name).join(", ")}` : "No panes";
  const linked = (match: (resources: TabResourcesConfig) => boolean) =>
    tabs.filter(t => t.resources && match(t.resources)).map(t => t.name).join(", ");
  const devices = new Map(inventory.devices.map(d => [d.id, d.name]));
  const missing = new Set<string>();
  const missingFrom = missingLinks(inventory);
  for (const tab of tabs) {
    if (!tab.resources) continue;
    const refs = missingFrom(tab.resources);
    for (const id of refs.devices) missing.add(`${tab.name} · Device ${id}`);
    for (const id of refs.projects) missing.add(`${tab.name} · Project ${id}`);
    for (const ref of refs.collections) missing.add(`${tab.name} · Collection ${ref.name} (generation ${ref.generation})`);
  }
  for (const pane of panes) {
    const id = pane.config.ruleId;
    if (pane.paneType === "automation" && typeof id === "string" && id && !inventory.projects.some(p => p.id === id)) {
      missing.add(`${name(pane.tabId)} · Project ${id}`);
    }
  }
  return (
    <div className="mt-3 space-y-3 break-words text-xs leading-relaxed text-[#B9C4CF]">
      <p>These links show saved choices and declared dependencies. Logic can also look up devices and data in code.</p>
      <button type="button" aria-expanded={compare} onClick={() => setCompare(!compare)}
        className="rounded-lg border border-[#344254] px-3 py-2 font-medium text-accent hover:bg-elevated">
        Compare access by tab <span aria-hidden>{compare ? "−" : "+"}</span>
      </button>
      {compare && <Suspense fallback={<p role="status">Loading comparison…</p>}>
        <AccessComparison inventory={inventory} />
      </Suspense>}
      {missing.size > 0 && <div className="text-amber-200">
        <h3>Missing links</h3>
        {[...missing].map(label => <p key={label}>{label}</p>)}
      </div>}
      <details open>
        <summary className="cursor-pointer py-1 font-semibold">Projects ({inventory.projects.length})</summary>
        <ul className="max-h-96 divide-y divide-[#30363D] overflow-y-auto">
          {inventory.projects.map(p => {
            const selected = linked(r => r.projectIds.includes(p.id));
            const home = linked(r => r.homeProjectIds.includes(p.id));
            const unplaced = !p.tabIds.length && !p.ownerTabId && !selected;
            return <li key={p.id} className="py-2">
              <strong>{p.name}</strong> ({p.id}) · {p.enabled ? "Enabled" : "Disabled"} · {p.trigger}
              {unplaced && <span className="text-amber-200"> · Unplaced</span>}
              <p>{home ? `Home in ${home}` : "No home chosen"} · {placements(p.tabIds)}{selected && ` · Selected in ${selected}`}</p>
              <p>Logic · {p.unrestricted ? "Site-wide" : p.ownerTabId ? `Owned by ${name(p.ownerTabId)}` : "Missing owner"} · {p.lan ? "LAN grant" : "No LAN grant"}</p>
              <p>{p.published ? "API published" : "API unpublished"} · Clients with grants ({p.clientIds.length}) · Approved event consumers ({p.consumerIds.length})</p>
              {p.bindings.map(b => <p key={b.role}>{b.role} → {devices.get(b.deviceId) ?? "Missing device"} ({b.deviceId})</p>)}
            </li>;
          })}
        </ul>
      </details>
      <details>
        <summary className="cursor-pointer py-1 font-semibold">Devices ({inventory.devices.length})</summary>
        <ul className="max-h-80 divide-y divide-[#30363D] overflow-y-auto">
          {inventory.devices.map(d => <li key={d.id} className="py-2">
            <strong>{d.name}</strong> ({d.id}) · {placements(d.tabIds)} · Selected in {linked(r => r.deviceIds.includes(d.id)) || "no tabs"}
          </li>)}
        </ul>
      </details>
      <details>
        <summary className="cursor-pointer py-1 font-semibold">Collections ({inventory.collections.length})</summary>
        <ul className="max-h-80 divide-y divide-[#30363D] overflow-y-auto">
          {inventory.collections.map(c => <li key={c.name} className="py-2">
            <strong>{c.name}</strong> · {c.generation === null ? "Missing collection" : `Generation ${c.generation}`}
            {" · "}{placements(c.tabIds)} · Selected in {linked(r => r.collections.some(ref => ref.name === c.name && ref.generation === c.generation)) || "no tabs"}
          </li>)}
        </ul>
      </details>
    </div>
  );
}
