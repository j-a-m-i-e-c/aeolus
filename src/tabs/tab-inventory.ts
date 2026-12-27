import type { Database } from "better-sqlite3";
import type { DeviceExposureResolver } from "../auth/device-exposure-resolver.js";
import type { DeviceRegistry } from "../core/device-registry.js";

export interface TabInventorySources {
  registry: Pick<DeviceRegistry, "getAll">;
  exposure: Pick<DeviceExposureResolver, "getExposingTabsBatch">;
}

interface ProjectRow {
  id: string;
  name: string;
  ownerTabId: string | null;
  trigger: string;
  enabled: number;
  unrestricted: number;
  lan: number;
  published: number;
}

// Match Data Store's revision contract. Never round or silently reuse a
// collection identity if its saved generation is damaged.
function collectionGeneration(raw: string | null) {
  if (raw === null) return null;
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || String(value) !== raw) {
    throw new Error("Invalid stored collection generation");
  }
  return value;
}

function grouped<T>(rows: Array<{ id: string; value: T }>) {
  const result = new Map<string, T[]>();
  for (const { id, value } of rows) {
    const values = result.get(id);
    if (values) values.push(value);
    else result.set(id, [value]);
  }
  return result;
}

// Keep placements, owner and declared dependencies separate. None of these
// lists can tell us every device or collection arbitrary Logic might use.
export function readTabInventory(db: Database, { registry, exposure }: TabInventorySources) {
  return db.transaction(() => {
    const projectTabs = grouped(db.prepare<[], { id: string; value: string }>(
      "SELECT automation_id AS id, tab_id AS value FROM automation_tab_assignments ORDER BY tab_id",
    ).all());
    const consumers = grouped(db.prepare<[], { id: string; value: string }>(`
      SELECT DISTINCT producer_automation_id AS id, subscriber_automation_id AS value
      FROM project_event_subscriptions WHERE status = 'approved' ORDER BY value
    `).all());
    const clients = grouped(db.prepare<[], { id: string; value: string }>(`
      SELECT DISTINCT a.automation_id AS id, g.client_id AS value
      FROM project_apis a JOIN api_grants g ON g.api_id = a.id WHERE g.revoked_at IS NULL ORDER BY value
    `).all());
    const bindings = grouped(db.prepare<[], { id: string; role: string; deviceId: string }>(`
      SELECT automation_id AS id, role, device_id AS deviceId FROM automation_role_bindings ORDER BY role
    `).all().map(({ id, role, deviceId }) => ({ id, value: { role, deviceId } })));
    const projects = db.prepare<[], ProjectRow>(`
      SELECT r.id, r.name, r.enabled, r.owner_tab_id AS ownerTabId, r.authored_unrestricted AS unrestricted,
        COALESCE(r.trigger_type, 'mqtt') AS trigger, n.automation_id IS NOT NULL AS lan,
        a.published_snapshot_id IS NOT NULL AS published
      FROM automation_rules r
      LEFT JOIN automation_network_grants n ON n.automation_id = r.id
      LEFT JOIN project_apis a ON a.automation_id = r.id
      ORDER BY r.name, r.id
    `).all().map(row => ({
      id: row.id, name: row.name, enabled: row.enabled === 1, ownerTabId: row.ownerTabId,
      unrestricted: row.unrestricted === 1, trigger: row.trigger,
      lan: row.lan === 1, published: row.published === 1,
      tabIds: projectTabs.get(row.id) ?? [], bindings: bindings.get(row.id) ?? [],
      consumerIds: consumers.get(row.id) ?? [], clientIds: clients.get(row.id) ?? [],
    }));

    const all = registry.getAll();
    const tabs = exposure.getExposingTabsBatch(all.map(device => device.id));
    const devices = all.map(({ id, name }) => ({ id, name, tabIds: tabs.get(id) ?? [] }));

    // Include missing pane targets. Read only Data Store metadata, avoiding
    // listCollections()'s aggregate over the entire record history.
    const collectionTabs = grouped(db.prepare<[], { id: string; value: string }>(
      "SELECT collection_name AS id, tab_id AS value FROM collection_tab_assignments ORDER BY tab_id",
    ).all());
    const collections = db.prepare<[], { name: string; generation: string | null }>(`
      SELECT names.name, CASE WHEN c.name IS NOT NULL THEN COALESCE(g.value, '1') END AS generation
      FROM (SELECT name FROM ds_collections UNION SELECT collection_name FROM collection_tab_assignments) names
      LEFT JOIN ds_collections c ON c.name = names.name
      LEFT JOIN ds_config g ON g.key = 'generation:collection:' || c.name
      ORDER BY names.name
    `).all().map(({ name, generation }) => ({
      name, generation: collectionGeneration(generation), tabIds: collectionTabs.get(name) ?? [],
    }));
    return { projects, devices, collections };
  })();
}
