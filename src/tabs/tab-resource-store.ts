import type { Database } from "better-sqlite3";

export interface TabResourcesConfig {
  deviceIds: string[];
  projectIds: string[];
  homeProjectIds: string[];
  collections: { name: string; generation: number }[];
  warnings: { deviceId: string; field: string; seconds: number }[];
}

/** Saved display choices only. The caller must separately apply current permissions. */
export function readTabResources(db: Database): Map<string, TabResourcesConfig> {
  return db.transaction(() => {
    const configs = new Map<string, TabResourcesConfig>();
    for (const { tabId } of db.prepare<[], { tabId: string }>(
      "SELECT tab_id AS tabId FROM tab_resource_sets",
    ).all()) {
      configs.set(tabId, { deviceIds: [], projectIds: [], homeProjectIds: [], collections: [], warnings: [] });
    }
    if (!configs.size) return configs;

    for (const { tabId, deviceId } of db.prepare<[], { tabId: string; deviceId: string }>(
      "SELECT tab_id AS tabId, device_id AS deviceId FROM tab_resource_devices ORDER BY tab_id, device_id",
    ).all()) configs.get(tabId)!.deviceIds.push(deviceId);

    for (const { tabId, projectId, home } of db.prepare<[], { tabId: string; projectId: string; home: number }>(
      "SELECT tab_id AS tabId, project_id AS projectId, is_home AS home FROM tab_resource_projects ORDER BY tab_id, project_id",
    ).all()) {
      const config = configs.get(tabId)!;
      config.projectIds.push(projectId);
      if (home) config.homeProjectIds.push(projectId);
    }

    for (const { tabId, ...warning } of db.prepare<[], { tabId: string; deviceId: string; field: string; seconds: number }>(
      "SELECT tab_id AS tabId, device_id AS deviceId, field, seconds FROM tab_resource_warnings ORDER BY tab_id, device_id, field",
    ).all()) configs.get(tabId)!.warnings.push(warning);

    // Legacy collections start at 1. Compare the canonical decimal string,
    // so a malformed stored value cannot be coerced into a match.
    if (db.prepare("SELECT count(*) FROM sqlite_schema WHERE type = 'table' AND name IN ('ds_collections','ds_config')").pluck().get() === 2) {
      for (const { tabId, name, generation } of db.prepare<[], { tabId: string; name: string; generation: number }>(`
        SELECT r.tab_id AS tabId, r.name, r.generation FROM tab_resource_collections r
        JOIN ds_collections c ON c.name = r.name
        LEFT JOIN ds_config g ON g.key = 'generation:collection:' || c.name
        WHERE CAST(r.generation AS TEXT) = COALESCE(g.value, '1')
        ORDER BY r.tab_id, r.name
      `).all()) configs.get(tabId)!.collections.push({ name, generation });
    }
    return configs;
  })();
}

/** The enclosing route validates the revision and selections in the same transaction. */
export function replaceTabResources(db: Database, tabId: string, resources: TabResourcesConfig | null): void {
  db.transaction(() => {
    db.prepare("DELETE FROM tab_resource_sets WHERE tab_id = ?").run(tabId);
    if (resources === null) return;
    db.prepare("INSERT INTO tab_resource_sets (tab_id) VALUES (?)").run(tabId);

    const addDevice = db.prepare("INSERT INTO tab_resource_devices (tab_id, device_id) VALUES (?, ?)");
    for (const id of resources.deviceIds) addDevice.run(tabId, id);

    const addProject = db.prepare("INSERT INTO tab_resource_projects (tab_id, project_id, is_home) VALUES (?, ?, ?)");
    const homes = new Set(resources.homeProjectIds);
    for (const id of resources.projectIds) addProject.run(tabId, id, homes.delete(id) ? 1 : 0);
    if (homes.size) throw new Error("A home project must be included in the tab");

    const addCollection = db.prepare("INSERT INTO tab_resource_collections (tab_id, name, generation) VALUES (?, ?, ?)");
    for (const { name, generation } of resources.collections) addCollection.run(tabId, name, generation);

    const addWarning = db.prepare("INSERT INTO tab_resource_warnings (tab_id, device_id, field, seconds) VALUES (?, ?, ?, ?)");
    for (const { deviceId, field, seconds } of resources.warnings) addWarning.run(tabId, deviceId, field, seconds);
  })();
}
