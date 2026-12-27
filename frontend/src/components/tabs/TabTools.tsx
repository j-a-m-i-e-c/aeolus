import { useState } from "react";
import { getPaneEntry } from "../../lib/pane-registry";
import type { Pane } from "../../types/dashboard";
import { useTabView } from "./tab-view";

const tools = [
  ["automation-rules", "Projects"],
  ["schedule-viewer", "Schedules"],
  ["event-log", "Activity"],
  ["state-history", "Device history"],
  ["data-collection", "Collections"],
] as const;

// These are temporary views, never persisted panes or new tab assignments.
export function TabTools({ panes }: { panes: Pane[] }) {
  const tab = useTabView();
  const [active, setActive] = useState<string>();
  const [selected, setSelected] = useState<string>();
  const [openedProjects, setOpenedProjects] = useState(false);
  const resources = tab?.resources;
  if (!tab || !resources) return null;
  const available = tools.filter(([type]) => type === "data-collection"
    ? resources.collections.length > 0
    : !panes.some(p => p.paneType === type));
  const current = available.find(([type]) => type === active);
  const projectType = "automation-rules";
  const projects = openedProjects && available.some(([type]) => type === projectType) && getPaneEntry(projectType);
  const entry = current && current[0] !== projectType && getPaneEntry(current[0]);
  const collections = resources.collections;
  const collection = collections.find(c => c.name === selected) ?? collections[0];

  return <section className="mx-4 my-2" aria-label={`Tools for ${tab.name}`}>
    <div className="flex flex-wrap gap-1">
      {available.map(([type, label]) => (
        <button key={type} type="button" aria-expanded={type === active}
          onClick={() => {
            if (type === projectType) setOpenedProjects(true);
            setActive(type === active ? undefined : type);
          }}
          className="rounded-md px-3 py-2 text-xs text-secondary hover:bg-elevated aria-expanded:bg-elevated aria-expanded:text-white">{label}</button>
      ))}
    </div>
    {/* Keep drafts and just-created projects when inspecting another tool. */}
    {projects && <div hidden={active !== projectType} className="mt-2 rounded-lg border border-[#2A3441] bg-surface p-3">
      <projects.component config={{}} />
    </div>}
    {entry && <div className="mt-2 max-h-[65vh] overflow-auto rounded-lg border border-[#2A3441] bg-surface p-3">
      {active === "data-collection" && <label className="text-sm text-secondary">Collection
        <select className="mx-2 max-w-full rounded bg-elevated p-2" value={collection.name} onChange={e => setSelected(e.target.value)}>
          {collections.map(c => <option key={c.name}>{c.name}</option>)}
        </select>
      </label>}
      <entry.component config={active === "data-collection" ? { collection: collection.name } : {}} />
    </div>}
  </section>;
}
