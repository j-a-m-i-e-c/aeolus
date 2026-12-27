import { useRef, useState, type KeyboardEvent } from "react";
import { usePendingAction } from "../../hooks/usePendingAction";
import { ApiRequestError } from "../../lib/api-client";
import { isReportTimeout } from "../../lib/device-reporting";
import { saveTabResources, type TabInventory, type TabResourcesConfig } from "../../lib/tab-resources";
import { useAuthStore } from "../../store/auth-store";
import { hasPendingLayoutEdits, useDashboardStore } from "../../store/dashboard-store";
import type { Tab } from "../../types/dashboard";
import { PackageDialog } from "../packages/PackageDialog";
import { ReadingWarningEditor } from "./ReadingWarningEditor";
import { inventorySession, missingLinks, useInventory } from "./use-inventory";

const EMPTY: TabResourcesConfig = { deviceIds: [], projectIds: [], homeProjectIds: [], collections: [], warnings: [] };
const button = "rounded-lg border border-[#344254] px-3 py-2 text-xs text-[#C1D0DE] hover:bg-elevated disabled:opacity-50";
const staleMessage = "The layout changed. Close this window and review the latest tab before saving.";
const pendingMessage = "Finish saving the dashboard layout before editing tab resources.";

interface Opening {
  session: symbol;
  tab: Tab;
  revision: number;
}

export function TabResources({ tabId }: { tabId: string }) {
  const session = useAuthStore(inventorySession);
  return session ? <ResourceButton key={tabId} tabId={tabId} session={session} /> : null;
}

function ResourceButton({ tabId, session }: { tabId: string; session: symbol }) {
  const [opening, setOpening] = useState<Opening>();
  const [warning, setWarning] = useState("");
  const opener = useRef<HTMLButtonElement>(null);

  function open() {
    const { tabs, layoutRevision } = useDashboardStore.getState();
    const tab = tabs.find(t => t.id === tabId && !t.pinned);
    if (!tab || layoutRevision === null) return setWarning("Reload the dashboard to check this tab.");
    if (hasPendingLayoutEdits()) return setWarning(pendingMessage);
    setWarning("");
    setOpening({ session, tab, revision: layoutRevision });
  }

  return <div>
    <button ref={opener} className={button} type="button" aria-haspopup="dialog" onClick={open}>Tab resources</button>
    {warning && <p className="max-w-52 text-xs text-amber-200" role="alert">{warning}</p>}
    {opening?.session === session && (
      <ResourceDialog opening={opening} onClose={() => { setOpening(undefined); opener.current?.focus(); }} />
    )}
  </div>;
}

// PackageDialog handles heading focus and Escape. Keep Tab and dashboard shortcuts here.
function dialogKeys(event: KeyboardEvent<HTMLDivElement>) {
  if ((event.metaKey || event.ctrlKey) && event.key === "k") {
    event.preventDefault();
    event.stopPropagation();
  }
  if (event.key !== "Tab") return;
  const dialog = (event.target as HTMLElement).closest('[role="dialog"]');
  const stops = Array.from(dialog?.querySelectorAll<HTMLElement>(":is(input, button, select)") ?? []).filter(e => !e.matches(":disabled"));
  if (!stops.length) return event.preventDefault();
  const first = stops[0];
  const last = stops[stops.length - 1];
  if (event.shiftKey && (event.target === first || event.target === dialog?.querySelector("h2"))) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && event.target === last) {
    event.preventDefault();
    first.focus();
  }
}

function ResourceDialog({ opening, onClose }: { opening: Opening; onClose: () => void }) {
  const { tab, session, revision } = opening;
  const { inventory, failed } = useInventory(session);
  const [draft, setDraft] = useState(tab.resources ?? EMPTY);
  const [problem, setProblem] = useState("");
  const { pending, run } = usePendingAction();
  const stale = useDashboardStore(s => s.layoutRevision !== revision || s.layoutConflict || s.layoutSaveFailed);
  const missing = inventory && missingLinks(inventory)(draft);
  const unresolved = !!missing && missing.projects.length + missing.devices.length + missing.collections.length > 0;
  const blocked = !inventory || pending || stale || !!problem;
  const warnings = draft.warnings.filter(w => draft.deviceIds.includes(w.deviceId));
  const invalid = warnings.some(w => !isReportTimeout(w.seconds));
  const lost = draft.warnings.length - warnings.length;

  function save(reset: boolean) {
    const current = () => inventorySession(useAuthStore.getState()) === session;
    if (!current() || blocked || (!reset && (unresolved || invalid))) return;
    if (useDashboardStore.getState().layoutRevision !== revision) return setProblem(staleMessage);
    if (hasPendingLayoutEdits()) return setProblem(pendingMessage);
    if (reset && !window.confirm(`Remove the saved choices, home links and reading warnings for ${tab.name}? The original dashboard defaults will apply again.`)) return;
    run(async () => {
      const result = await saveTabResources(tab.id, reset ? null : { ...draft, warnings }, revision);
      if (!current()) return;
      useDashboardStore.getState().handleRemoteLayoutRevision(result.revision);
      onClose();
    }, error => {
      if (!current()) return;
      const message = error instanceof ApiRequestError && error.status < 500
        ? error.message
        : "Could not confirm the save. Reopen the tab and check its resources before trying again.";
      setProblem(message);
      useDashboardStore.getState().reconcileLayout();
    });
  }

  return <div onKeyDown={dialogKeys}>
    <PackageDialog title={`Tab resources · ${tab.name}`} busy={pending} onClose={onClose}
      subtitle="Choose what belongs here. These choices do not grant access, move panes or change how Logic runs."
      footer={<div className="flex w-full flex-wrap justify-end gap-2">
        {tab.resources && <button type="button" className={button + " mr-auto"} disabled={blocked} onClick={() => save(true)}>Restore defaults</button>}
        <button type="button" className={button} disabled={pending} onClick={onClose}>Cancel</button>
        <button type="button" className={button + " bg-primary/20"} disabled={blocked || unresolved || invalid} onClick={() => save(false)}>
          {pending ? "Saving…" : "Save resources"}
        </button>
      </div>}>
      <div className="space-y-3 break-words p-4 text-xs leading-relaxed text-[#B9C4CF]">
        {failed ? <p role="alert">Could not load the inventory. Check your connection and reopen Tab resources.</p>
          : !inventory && <p role="status">Loading tab resources…</p>}
        {inventory && missing && <fieldset disabled={pending || stale || !!problem} className="min-w-0 space-y-4">
          <Choices missing={missing} tabId={tab.id} draft={draft} update={setDraft} inventory={inventory} />
        </fieldset>}
      </div>
      <div className="sticky bottom-0 space-y-1 border-t border-[#30363D] bg-[#10161F] px-4 py-2 text-xs text-[#B9C4CF]">
        {inventory && <p role="status">
          {draft.projectIds.length || draft.deviceIds.length || draft.collections.length
            ? `${draft.projectIds.length} projects · ${draft.deviceIds.length} devices · ${draft.collections.length} collections`
            : "Saving an empty list keeps this tab’s selection empty."}
        </p>}
        {!!lost && <p role="alert" className="text-amber-200">Saving removes {lost} reading {lost === 1 ? "warning" : "warnings"} for deselected devices.</p>}
        {invalid && <p role="alert" className="text-amber-200">Choose 1 second to 365 days in whole seconds for each reading warning.</p>}
        {(stale || problem) && <p role="alert" className="text-amber-200">{problem || staleMessage}</p>}
      </div>
    </PackageDialog>
  </div>;
}

function toggle(values: string[], id: string) {
  return values.includes(id) ? values.filter(v => v !== id) : [...values, id];
}

function Choices({ tabId, draft, update, inventory, missing }: {
  missing: ReturnType<ReturnType<typeof missingLinks>>;
  tabId: string; draft: TabResourcesConfig; update: (value: TabResourcesConfig) => void; inventory: TabInventory;
}) {
  const [filter, setFilter] = useState("");
  const tabs = useDashboardStore(s => s.tabs);
  const { projects, devices, collections } = inventory;
  const match = (text: string) => text.toLowerCase().includes(filter.trim().toLowerCase());
  const here = (row: { tabIds: string[] }) => row.tabIds.includes(tabId);
  const bound = new Set(projects.filter(p => draft.projectIds.includes(p.id)).flatMap(p => p.bindings.map(b => b.deviceId)));
  const boundIds = devices.filter(d => bound.has(d.id)).map(d => d.id);
  const additions = (ids: string[]) => [...new Set([...draft.deviceIds, ...ids])];

  function addMatches() {
    const matches = projects.filter(p => here(p) || p.ownerTabId === tabId).map(p => p.id);
    const linked = collections.flatMap(({ name, generation, tabIds }) =>
      generation !== null && tabIds.includes(tabId) && !draft.collections.some(ref => ref.name === name) ? [{ name, generation }] : []);
    update({
      ...draft,
      projectIds: [...new Set([...draft.projectIds, ...matches])],
      deviceIds: additions(devices.filter(here).map(d => d.id)),
      collections: [...draft.collections, ...linked],
    });
  }

  function project(id: string) {
    const projectIds = toggle(draft.projectIds, id);
    update({ ...draft, projectIds, homeProjectIds: draft.homeProjectIds.filter(v => projectIds.includes(v)) });
  }

  function collection(name: string, generation: number) {
    const current = draft.collections.filter(c => c.name !== name);
    update({ ...draft, collections: current.length === draft.collections.length ? [...current, { name, generation }] : current });
  }

  return <>
    <div className="flex flex-wrap gap-2">
      <button type="button" className={button} onClick={addMatches}>Add pane matches and owned projects</button>
      <button type="button" className={button} disabled={!boundIds.length}
        onClick={() => update({ ...draft, deviceIds: additions(boundIds) })}>Add devices bound to selected projects</button>
    </div>
    <p>These shortcuts add matches across the whole tab. Check any devices or collections your Logic looks up in code.</p>
    {boundIds.length < bound.size && <p className="text-amber-200">Some bound devices are missing. Check Site inventory in System.</p>}
    <input type="search" value={filter} onChange={e => setFilter(e.target.value)}
      className="w-full rounded-lg border border-[#344254] bg-background p-2 text-sm" aria-label="Filter resources" placeholder="Filter by name or ID" />
    {(missing.devices.length + missing.projects.length + missing.collections.length > 0) && (
      <div className="space-y-2 text-amber-200">
        <p>These saved links are missing. Remove them before saving, or close and check the source.</p>
        {missing.devices.map(id => <button key={id} type="button" className={button}
          onClick={() => update({ ...draft, deviceIds: toggle(draft.deviceIds, id) })}>Remove device {id}</button>)}
        {missing.projects.map(id => <button key={id} type="button" className={button} onClick={() => project(id)}>Remove project {id}</button>)}
        {missing.collections.map(c => <button key={c.name} type="button" className={button}
          onClick={() => collection(c.name, c.generation)}>Remove collection {c.name} (generation {c.generation})</button>)}
      </div>
    )}
    <div>
      <h3 className="font-semibold text-white">Projects</h3>
      <p>Make this the home for a project to show where it belongs. Other tabs can show the same project.</p>
      {projects.filter(p => match(p.name + " " + p.id)).map(p => {
        const home = tabs.find(t => t.id !== tabId && t.resources?.homeProjectIds.includes(p.id));
        const selected = draft.projectIds.includes(p.id);
        const elsewhere = tabs.filter(t => t.id !== tabId && (t.resources?.projectIds.includes(p.id) || p.tabIds.includes(t.id)));
        return <div key={p.id} className="flex flex-wrap items-center justify-between gap-x-2 border-b border-[#273343]">
          <label className="min-w-0 py-2">
            <input type="checkbox" checked={selected} onChange={() => project(p.id)} /> {p.name} ({p.id})
          </label>
          {home ? <span>Home in {home.name}</span> : selected && (
            <label className="py-2">
              <input type="checkbox" aria-label={`Make ${p.name} (${p.id}) home here`} checked={draft.homeProjectIds.includes(p.id)}
                onChange={() => update({ ...draft, homeProjectIds: toggle(draft.homeProjectIds, p.id) })} /> Home here
            </label>
          )}
          {!!elsewhere.length && <p className="w-full pb-2">Also on {elsewhere.map(t => t.name).join(", ")}</p>}
        </div>;
      })}
    </div>
    <div>
      <h3 className="font-semibold text-white">Devices</h3>
      {devices.filter(d => match(d.name + " " + d.id)).map(d => <label key={d.id} className="block border-b border-[#273343] py-2">
        <input type="checkbox" checked={draft.deviceIds.includes(d.id)}
          onChange={() => update({ ...draft, deviceIds: toggle(draft.deviceIds, d.id) })} /> {d.name} ({d.id})
      </label>)}
    </div>
    {!!draft.deviceIds.length && <ReadingWarningEditor draft={draft} update={update} devices={devices} />}
    <div>
      <h3 className="font-semibold text-white">Collections</h3>
      {collections.filter(c => match(c.name)).map(({ name, generation }) => {
        const selected = draft.collections.find(ref => ref.name === name);
        if (generation === null || selected && selected.generation !== generation) return <p key={name}>{name} · {generation === null ? "Missing" : "Recreated. Review the old link first."}</p>;
        return <label key={name} className="block border-b border-[#273343] py-2">
          <input type="checkbox" checked={!!selected} onChange={() => collection(name, generation)} /> {name}
        </label>;
      })}
    </div>
  </>;
}
