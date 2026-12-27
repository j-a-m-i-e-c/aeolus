import type { Migration } from "./index.js";

// Grants belong to an installed automation, never a package or a saved deployment.
// The empty table gives every existing and newly installed project public HTTP only.
export const automationNetworkGrants: Migration = {
  id: 32,
  name: "automation-network-grants",
  up(db) {
    db.exec(`
      CREATE TABLE IF NOT EXISTS automation_network_grants (
        automation_id TEXT PRIMARY KEY NOT NULL REFERENCES automation_rules(id) ON DELETE CASCADE
      )
    `);
  },
};
