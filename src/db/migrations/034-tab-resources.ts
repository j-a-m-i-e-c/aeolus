import type { Migration } from "./index.js";

// A row in tab_resource_sets means the admin has chosen a list, even if it
// is empty. Existing tabs stay unconfigured. None of these rows grants access.
export const tabResources: Migration = {
  id: 34,
  name: "tab-resources",
  up(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS tab_resource_sets (
        tab_id TEXT PRIMARY KEY NOT NULL REFERENCES tabs(id) ON DELETE CASCADE
      );

      CREATE TABLE IF NOT EXISTS tab_resource_projects (
        tab_id TEXT NOT NULL REFERENCES tab_resource_sets(tab_id) ON DELETE CASCADE,
        project_id TEXT NOT NULL REFERENCES automation_rules(id) ON DELETE CASCADE,
        is_home INTEGER NOT NULL CHECK (is_home IN (0, 1)),
        PRIMARY KEY (tab_id, project_id)
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_tab_resource_home ON tab_resource_projects(project_id) WHERE is_home = 1;
      CREATE INDEX IF NOT EXISTS idx_tab_resource_project ON tab_resource_projects(project_id);

      CREATE TABLE IF NOT EXISTS tab_resource_devices (
        tab_id TEXT NOT NULL REFERENCES tab_resource_sets(tab_id) ON DELETE CASCADE,
        device_id TEXT NOT NULL REFERENCES devices(id) ON DELETE CASCADE,
        PRIMARY KEY (tab_id, device_id)
      );
      CREATE INDEX IF NOT EXISTS idx_tab_resource_device ON tab_resource_devices(device_id);

      -- Data Store creates its own schema after startup migrations. A name
      -- can be reused, so a link must also match the collection's generation.
      CREATE TABLE IF NOT EXISTS tab_resource_collections (
        tab_id TEXT NOT NULL REFERENCES tab_resource_sets(tab_id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (typeof(generation) = 'integer' AND generation BETWEEN 1 AND 9007199254740991),
        PRIMARY KEY (tab_id, name)
      );

      CREATE TABLE IF NOT EXISTS tab_resource_warnings (
        tab_id TEXT NOT NULL,
        device_id TEXT NOT NULL,
        field TEXT NOT NULL CHECK (length(field) > 0),
        seconds INTEGER NOT NULL CHECK (typeof(seconds) = 'integer' AND seconds BETWEEN 1 AND 31536000),
        PRIMARY KEY (tab_id, device_id, field),
        FOREIGN KEY (tab_id, device_id) REFERENCES tab_resource_devices(tab_id, device_id) ON DELETE CASCADE
      );

      -- A cascaded unlink is also a selection edit. Reject older drafts if
      -- a replacement is registered under the same ID before they are saved.
      CREATE TRIGGER IF NOT EXISTS tab_device_removed BEFORE DELETE ON devices
      WHEN EXISTS (SELECT 1 FROM tab_resource_devices WHERE device_id = OLD.id)
      BEGIN
        UPDATE layout_metadata SET revision = revision + 1 WHERE singleton = 1;
      END;
      CREATE TRIGGER IF NOT EXISTS tab_project_removed BEFORE DELETE ON automation_rules
      WHEN EXISTS (SELECT 1 FROM tab_resource_projects WHERE project_id = OLD.id)
      BEGIN
        UPDATE layout_metadata SET revision = revision + 1 WHERE singleton = 1;
      END;
    `);
  },
};
