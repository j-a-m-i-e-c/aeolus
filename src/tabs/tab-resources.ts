import type { Database } from "better-sqlite3";
import { z } from "zod";
import type { PermissionResolver } from "../auth/permission-resolver.js";
import { BadRequestError, ConflictError } from "../api/middleware/error-handler.js";
import { readTabResources, replaceTabResources, type TabResourcesConfig } from "./tab-resource-store.js";
import { readTabInventory, type TabInventorySources } from "./tab-inventory.js";

const key = z.string().min(1).max(1024);
const ids = z.array(key).refine(values => new Set(values).size === values.length);
const update = z.strictObject({
  tabId: key,
  resources: z.strictObject({
    deviceIds: ids,
    projectIds: ids,
    homeProjectIds: ids,
    collections: z.array(z.strictObject({ name: key, generation: z.int().positive() })),
    warnings: z.array(z.strictObject({ deviceId: key, field: key, seconds: z.int().min(1).max(31_536_000) })),
  }).nullable(),
});

function validateSelection(db: Database, sources: TabInventorySources, tabId: string, selection: TabResourcesConfig) {
  const devices = new Set(selection.deviceIds);
  const projects = new Set(selection.projectIds);
  if (selection.homeProjectIds.some(id => !projects.has(id))
    || selection.warnings.some(w => !devices.has(w.deviceId))
    || new Set(selection.warnings.map(w => JSON.stringify([w.deviceId, w.field]))).size !== selection.warnings.length
    || new Set(selection.collections.map(c => c.name)).size !== selection.collections.length) {
    throw new BadRequestError("Choose each resource once. Include home projects and devices with warnings in this tab.");
  }
  const homes = db.prepare<[string], { id: string }>(
    "SELECT project_id AS id FROM tab_resource_projects WHERE is_home = 1 AND tab_id <> ?",
  ).all(tabId);
  const taken = new Set(homes.map(h => h.id));
  if (selection.homeProjectIds.some(id => taken.has(id))) {
    throw new ConflictError("A selected project already has a home. Review its other tab before moving it.");
  }
  const inventory = readTabInventory(db, sources);
  const live = new Set(inventory.devices.map(d => d.id));
  const persisted = new Set(db.prepare<[], { id: string }>("SELECT id FROM devices").all().map(d => d.id));
  const installed = new Set(inventory.projects.map(p => p.id));
  const generations = new Map(inventory.collections.map(c => [c.name, c.generation]));
  if (selection.deviceIds.some(id => !live.has(id) || !persisted.has(id))
    || selection.projectIds.some(id => !installed.has(id))
    || selection.collections.some(c => generations.get(c.name) !== c.generation)) {
    throw new ConflictError("A resource changed or is still being registered. Reopen Tab resources and review your choices.");
  }
}

// Shares the layout revision, never the grant-rebuilding layout writer.
export function saveTabResources(db: Database, sources: TabInventorySources, body: unknown, revision: number): number {
  const parsed = update.safeParse(body);
  if (!parsed.success) throw new BadRequestError("Invalid tab selection or warning. Use whole seconds from 1 to 31,536,000.");
  const { tabId, resources } = parsed.data;
  return db.transaction(() => {
    if (!db.prepare("SELECT 1 FROM tabs WHERE id = ? AND pinned = 0").get(tabId)
      || !db.prepare("UPDATE layout_metadata SET revision = revision + 1 WHERE singleton = 1 AND revision = ?").run(revision).changes) {
      throw new ConflictError("This tab changed. Reload the layout and review its resources.");
    }
    if (resources) validateSelection(db, sources, tabId, resources);
    replaceTabResources(db, tabId, resources);
    return revision + 1;
  })();
}

// View links do not expose a device, project or collection to a new reader.
// Batch across the visible tabs, then intersect each list with existing grants.
export function visibleTabResources(
  db: Database, resolver: PermissionResolver, member?: { userId: string; tabs: Set<string> },
): Map<string, TabResourcesConfig> {
  const selections = readTabResources(db);
  if (!member || !selections.size) return selections;
  for (const tabId of selections.keys()) if (!member.tabs.has(tabId)) selections.delete(tabId);
  const all = [...selections.values()];
  const devices = new Set(resolver.filterByPermission(member.userId, "device", [...new Set(all.flatMap(s => s.deviceIds))], "read"));
  const projects = new Set(resolver.filterByPermission(member.userId, "automation", [...new Set(all.flatMap(s => s.projectIds))], "read"));
  const collections = new Set(db.prepare<[], { name: string; tab: string }>(
    "SELECT collection_name AS name, tab_id AS tab FROM collection_tab_assignments",
  ).all().filter(c => member.tabs.has(c.tab)).map(c => c.name));
  for (const [tabId, selected] of selections) {
    selections.set(tabId, {
      deviceIds: selected.deviceIds.filter(id => devices.has(id)),
      projectIds: selected.projectIds.filter(id => projects.has(id)),
      homeProjectIds: selected.homeProjectIds.filter(id => projects.has(id)),
      warnings: selected.warnings.filter(w => devices.has(w.deviceId)),
      collections: selected.collections.filter(c => collections.has(c.name)),
    });
  }
  return selections;
}
