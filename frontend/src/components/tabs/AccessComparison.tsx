import { useState } from "react";
import type { TabInventory } from "../../lib/tab-resources";
import { useDashboardStore } from "../../store/dashboard-store";
import type { Tab } from "../../types/dashboard";
import { missingLinks } from "./use-inventory";

type Project = TabInventory["projects"][number];
type Link = { label: string; tabIds: string[]; proposed: boolean; affectsLogic: boolean };

export default function AccessComparison({ inventory }: { inventory: TabInventory }) {
  const tabs = useDashboardStore(s => s.tabs).filter(t => !t.pinned);
  const unavailable = useDashboardStore(s => s.layoutRevision === null || s.layoutConflict || s.layoutSaveFailed);
  const [id, setId] = useState("");
  const tab = tabs.find(t => t.id === id) ?? tabs.find(t => t.resources) ?? tabs[0];
  if (unavailable) return <p role="alert">Reload the latest saved layout before comparing access.</p>;
  if (!tab) return <p>There are no custom tabs to compare.</p>;

  return <section aria-label="Access comparison" className="space-y-3 rounded-lg border border-[#344254] bg-background p-3">
    <label className="flex flex-wrap items-center gap-2 font-medium text-white">
      Compare tab
      <select className="max-w-full rounded border border-[#344254] bg-surface p-2"
        value={tab.id} onChange={event => setId(event.target.value)}>
        {tabs.map(t => <option key={t.id} value={t.id}>{t.name}</option>)}
      </select>
    </label>
    <p>What if the saved Tab resources list replaced the pane rules for this tab? This preview changes no permissions and runs no Logic.</p>
    {tab.resources
      ? <Comparison key={tab.id} tab={tab} tabs={tabs} inventory={inventory} />
      : <p>This tab uses the defaults. Save a list in Tab resources to compare it with the current pane rules.</p>}
  </section>;
}

function Comparison({ tab, tabs, inventory }: { tab: Tab; tabs: Tab[]; inventory: TabInventory }) {
  const panes = useDashboardStore(s => s.panes);
  const saved = tab.resources!;
  const selectedDevices = new Set(saved.deviceIds);
  const selectedProjects = new Set(saved.projectIds);
  const selectedCollections = new Map(saved.collections.map(c => [c.name, c.generation]));
  const projects = new Map(inventory.projects.map(p => [p.id, p]));
  const devices = new Map(inventory.devices.map(d => [d.id, d]));
  const here = (row: { tabIds: string[] }) => row.tabIds.includes(tab.id);
  const tabName = (id: string) => tabs.find(t => t.id === id)?.name ?? `Missing tab (${id})`;

  // Use server exposure, independent of the dashboard display filters.
  const links: Link[] = [];
  for (const d of devices.values()) {
    links.push({ label: `Device · ${d.name} (${d.id})`, tabIds: d.tabIds, proposed: selectedDevices.has(d.id), affectsLogic: true });
  }
  const sources = new Map<string, string[]>();
  for (const p of projects.values()) {
    // ResourceOwnershipStore includes the owning tab even with no pane.
    // Only the pane rule is replaced in the preview, so keep the owner in both sets.
    const tabIds = new Set(p.tabIds);
    if (p.ownerTabId) tabIds.add(p.ownerTabId);
    links.push({
      label: `Project · ${p.name} (${p.id})`, tabIds: [...tabIds],
      proposed: selectedProjects.has(p.id) || p.ownerTabId === tab.id, affectsLogic: false,
    });
    for (const consumer of p.consumerIds) {
      const producers = sources.get(consumer) ?? [];
      producers.push(p.id);
      sources.set(consumer, producers);
    }
  }
  const missing = missingLinks(inventory)(saved);
  const unresolved = new Set([
    ...missing.devices.map(id => `Device · ${id}`),
    ...missing.projects.map(id => `Project · ${id}`),
    ...missing.collections.map(c => `Collection · ${c.name} (generation ${c.generation})`),
  ]);
  for (const pane of panes) {
    const id = pane.config.ruleId;
    if (pane.tabId === tab.id && pane.paneType === "automation" && typeof id === "string" && id && !projects.has(id)) {
      unresolved.add(`Project · ${id}`);
    }
  }
  for (const c of inventory.collections) {
    if (c.generation === null) {
      if (here(c)) unresolved.add(`Collection · ${c.name}`);
      continue;
    }
    // A replacement with a reused name needs review before comparing the link.
    if (selectedCollections.has(c.name) && selectedCollections.get(c.name) !== c.generation) continue;
    links.push({ label: `Collection · ${c.name}`, tabIds: c.tabIds, proposed: selectedCollections.has(c.name), affectsLogic: true });
  }
  const added = links.filter(r => r.proposed && !here(r));
  const removed = links.filter(r => !r.proposed && here(r));
  const same = links.filter(r => r.proposed && here(r));
  const logicChange = [...added, ...removed].some(r => r.affectsLogic);
  const related = inventory.projects.filter(p => here(p) || selectedProjects.has(p.id) || p.ownerTabId === tab.id);

  function list(title: string, rows: Link[], expanded: boolean) {
    return <details open={expanded && rows.length > 0}>
      <summary className="cursor-pointer py-1 font-semibold text-white">{title} ({rows.length})</summary>
      <ul className="max-h-56 overflow-y-auto">
        {rows.map(row => {
          const otherTabs = row.tabIds.filter(id => id !== tab.id).map(tabName);
          return <li key={row.label} className="py-1">{row.label}
            {otherTabs.length > 0 && <span> · Also accessible through {otherTabs.join(", ")}</span>}
          </li>;
        })}
      </ul>
    </details>;
  }

  function projectName(id: string) {
    return `${projects.get(id)?.name ?? "Missing project"} (${id})`;
  }

  function bindingStatus(p: Project, id: string) {
    const device = devices.get(id);
    if (!device) return "Missing device";
    if (p.unrestricted) return "Site-wide access";
    const current = !!p.ownerTabId && device.tabIds.includes(p.ownerTabId);
    if (p.ownerTabId === tab.id && current !== selectedDevices.has(id)) {
      return current ? "Could lose access" : "Could gain access";
    }
    return current ? "Within owner’s access" : "Outside owner’s access";
  }

  return <>
    <div>
      <h3 className="font-semibold text-white">Access through {tab.name}</h3>
      <p>Projects stay accessible through their owner tab. For each device or project, the strongest group permission among the tabs that expose it applies. One accessible tab showing a collection allows reads. Check group assignments in Security for individual access.</p>
      {!selectedDevices.size && !selectedProjects.size && !selectedCollections.size && <p>The saved list is empty.</p>}
    </div>
    <div>
      {list("Would add access through this tab", added, true)}
      {list("Would remove access through this tab", removed, true)}
      {list("Access retained through this tab", same, false)}
      {unresolved.size > 0 && <div className="mt-2 text-amber-200">
        <p>Missing or replaced links need review. They are excluded from the counts.</p>
        {[...unresolved].map(label => <p key={label}>{label}</p>)}
      </div>}
    </div>
    <div>
      <h3 className="font-semibold text-white">Logic and connected projects ({related.length})</h3>
      <p>Only projects owned by this tab could gain or lose devices and collections here. A project’s display home and other views do not move ownership.</p>
      <p>Check the code for other inputs, including Shared State. Saved grants and approvals do not guarantee a live connection.</p>
      <ul className="max-h-80 divide-y divide-[#30363D] overflow-y-auto">
        {related.map(p => {
          const home = tabs.find(t => t.resources?.homeProjectIds.includes(p.id));
          const owned = !p.unrestricted && p.ownerTabId === tab.id;
          const producers = sources.get(p.id) ?? [];
          return <li key={p.id} className="space-y-1 py-2">
            <p><strong>{projectName(p.id)}</strong> · {p.enabled ? "Enabled" : "Disabled"} · {p.trigger}</p>
            <p>{p.unrestricted ? "Site-wide Logic" : p.ownerTabId ? `Owner · ${tabName(p.ownerTabId)}` : "Owner missing · No device or collection access"} · {home ? `Home · ${home.name}` : "No display home"}</p>
            {owned && logicChange && <p className="text-amber-200">Check this project against the device and collection changes above.</p>}
            {p.bindings.map(b => <p key={b.role}>{b.role} → {devices.get(b.deviceId)?.name ?? "Unknown"} ({b.deviceId}) · {bindingStatus(p, b.deviceId)}</p>)}
            {p.consumerIds.length > 0 && <p>Approved event consumers · {p.consumerIds.map(projectName).join(", ")}</p>}
            {producers.length > 0 && <p>Approved event sources · {producers.map(projectName).join(", ")}</p>}
            <p>{p.lan ? "LAN grant" : "No LAN grant"} · {p.published ? "API published" : "API unpublished"} · Clients with grants · {p.clientIds.join(", ") || "None"}</p>
          </li>;
        })}
      </ul>
    </div>
  </>;
}
