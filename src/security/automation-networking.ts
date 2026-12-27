// Local, admin-managed permission for one installed project's Logic. The site
// switch pauses grants without deleting them. Neither piece travels with source.
import type { Database as DatabaseType } from "better-sqlite3";
import { z } from "zod";
import { automationNetworkPolicy, parseAutomationNetworks, suggestedAutomationNetworks } from "./automation-networks.js";
import { requestHttpWithPolicy, requestPublicHttp, type PublicHttpRequestOptions } from "./outbound-http.js";

const KEY = "automation.networking";
const site = z.object({
  enabled: z.boolean(),
  networks: z.array(z.string().max(18)).max(32),
  revision: z.number().int().nonnegative(),
}).strict();
export const networkingUpdate = site.extend({ projectIds: z.array(z.string().min(1)) });
type Settings = z.infer<typeof site>;

function readSettings(row: { value: string } | undefined): Settings {
  if (!row) return { enabled: false, networks: [], revision: 0 };
  const settings = site.parse(JSON.parse(row.value));
  return { ...settings, networks: parseAutomationNetworks(settings.networks) };
}

export function createAutomationNetworking(db: DatabaseType, publicDemo: boolean) {
  // Public demo installations have neither an administration surface nor a
  // runtime LAN capability, even if started on a database containing grants.
  if (publicDemo) return undefined;
  const read = db.prepare<[string], { value: string }>("SELECT value FROM system_settings WHERE key = ?");
  const projects = db.prepare<[], { id: string; name: string; allowed: number }>(`
    SELECT r.id, r.name, g.automation_id IS NOT NULL AS allowed
    FROM automation_rules r LEFT JOIN automation_network_grants g ON g.automation_id = r.id
    WHERE r.rule_type = 'script' AND r.authored_unrestricted = 1
    ORDER BY r.name COLLATE NOCASE, r.id
  `);
  const grant = db.prepare("INSERT INTO automation_network_grants (automation_id) VALUES (?)");
  const get = db.transaction(() => ({
    ...readSettings(read.get(KEY)),
    projects: projects.all().map(({ id, name, allowed }) => ({ id, name, allowed: allowed === 1 })),
    suggestions: suggestedAutomationNetworks(),
  }));

  const set = db.transaction((input: z.infer<typeof networkingUpdate>) => {
    const previous = readSettings(read.get(KEY));
    if (previous.revision !== input.revision) return { conflict: true } as const;
    const ids = new Set(input.projectIds);
    const eligible = new Set(projects.all().map(project => project.id));
    for (const id of ids) {
      if (!eligible.has(id)) return { conflict: true } as const;
    }
    let networks: string[];
    try {
      networks = parseAutomationNetworks(input.networks);
    } catch (error) {
      return { error: (error as Error).message };
    }
    if (input.enabled && networks.length === 0) return { error: "Add an approved network before enabling local HTTP." };
    const updated = { enabled: input.enabled, networks, revision: previous.revision + 1 };
    db.prepare("INSERT INTO system_settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(KEY, JSON.stringify(updated));
    db.prepare("DELETE FROM automation_network_grants").run();
    for (const id of ids) grant.run(id);
    return { settings: get() };
  });

  // Resolve both halves of the permission in one snapshot for each new call,
  // even for an execution which began before the administrator changed access.
  const permission = db.prepare<[string, string], { value: string }>(`
    SELECT s.value FROM automation_network_grants g
    JOIN automation_rules r ON r.id = g.automation_id
    JOIN system_settings s ON s.key = ?
    WHERE g.automation_id = ? AND r.rule_type = 'script' AND r.authored_unrestricted = 1
  `);
  function request(ruleId: string, url: string, options: PublicHttpRequestOptions) {
    const row = permission.get(KEY, ruleId);
    if (row) {
      let current: Settings;
      try {
        current = readSettings(row);
      } catch {
        // Never extend network reach from malformed settings.
        return requestPublicHttp(url, options);
      }
      if (current.enabled && current.networks.length) {
        return requestHttpWithPolicy(url, options, automationNetworkPolicy(current.networks));
      }
    }
    return requestPublicHttp(url, options);
  }
  return { get: get.deferred, set: set.immediate, request };
}

export type AutomationNetworking = NonNullable<ReturnType<typeof createAutomationNetworking>>;
