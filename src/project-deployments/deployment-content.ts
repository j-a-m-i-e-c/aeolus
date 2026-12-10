// src/project-deployments/deployment-content.ts — what one deployment of an automation
// contains, read from what is stored, and its whole-project fingerprint (F2, ADR-0028).
//
// A deployment is the deployable part of a script automation: the source tree and its
// entries, the trigger and condition (one pair), and the package declarations. It holds
// no name, bindings, enablement, state, API publication or credential data. The source
// is copied as authored, so it is as sensitive as the automation's current source.
//
// The encoding is versioned. Migration 026 uses this module to write baselines, so
// format 1 must never change: a new shape is format 2, read alongside format 1.
import { createHash } from "node:crypto";
import type { Database as DatabaseType } from "better-sqlite3";
import { canonicalJson } from "../project-package/package-codec.js";
import { DEFAULT_LOGIC_ENTRY, DEFAULT_UI_ENTRY } from "../automations/automation-project.js";

export const DEPLOYMENT_FORMAT = "aeolus.deployment";
export const DEPLOYMENT_FORMAT_VERSION = 1;

export interface DeploymentTrigger {
  /** The stored columns, as they are: restoring writes them back unchanged. */
  type: string | null;
  topic: string | null;
  cronExpression: string | null;
}

export interface DeploymentCondition {
  type: string;
  value: string | null;
}

export interface DeploymentDeclarations {
  package: { id: string; name: string; version: string; description?: string; license?: string };
  requirements: unknown;
}

export interface DeploymentContent {
  format: typeof DEPLOYMENT_FORMAT;
  formatVersion: typeof DEPLOYMENT_FORMAT_VERSION;
  project: {
    logicEntry: string;
    uiEntry: string | null;
    /** Sorted by path. */
    files: Array<{ path: string; content: string }>;
  };
  trigger: DeploymentTrigger;
  /** The trigger condition, which travels with the trigger. Null when there is none. */
  condition: DeploymentCondition | null;
  /** The package identity and requirements, when the automation has package metadata. */
  declarations: DeploymentDeclarations | null;
}

export interface EncodedDeployment {
  content: DeploymentContent;
  /** Canonical JSON: what is stored, and what the fingerprint covers. */
  json: string;
  /** SHA-256 of `json`, hex. */
  fingerprint: string;
  /** UTF-8 bytes of `json`, which retention counts. */
  bytes: number;
}

interface RuleRow {
  rule_type: string | null;
  script_source: string | null;
  ui_source: string | null;
  trigger_type: string | null;
  trigger_topic: string | null;
  cron_expression: string | null;
  condition_type: string | null;
  condition_value: string | null;
}

interface MetadataRow {
  package_id: string;
  name: string;
  version: string;
  description: string | null;
  license: string | null;
  requirements: string;
}

const byPath = (a: { path: string }, b: { path: string }) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0);

export function encodeDeployment(content: DeploymentContent): EncodedDeployment {
  const json = canonicalJson(content);
  return {
    content,
    json,
    fingerprint: createHash("sha256").update(json, "utf8").digest("hex"),
    bytes: Buffer.byteLength(json, "utf8"),
  };
}

/** Parse stored content. Throws on anything that is not format 1. */
export function decodeDeployment(json: string): DeploymentContent {
  const content = JSON.parse(json) as DeploymentContent;
  if (content?.format !== DEPLOYMENT_FORMAT || content.formatVersion !== DEPLOYMENT_FORMAT_VERSION) {
    throw new Error("Unsupported deployment content format");
  }
  return content;
}

/**
 * The deployable content of an automation as it is stored now, or null when it is not a
 * script automation. A script automation without a stored project is read the way
 * `readAutomationProject` projects it (its single Logic and UI sources).
 */
export function readDeploymentContent(db: DatabaseType, automationId: string): DeploymentContent | null {
  const rule = db.prepare(`SELECT rule_type, script_source, ui_source, trigger_type, trigger_topic, cron_expression,
      condition_type, condition_value FROM automation_rules WHERE id = ?`).get(automationId) as RuleRow | undefined;
  if (!rule || rule.rule_type !== "script") return null;

  const project = db.prepare("SELECT logic_entry, ui_entry FROM automation_projects WHERE automation_id = ?").get(automationId) as
    { logic_entry: string; ui_entry: string | null } | undefined;
  let files: Array<{ path: string; content: string }>;
  let logicEntry: string;
  let uiEntry: string | null;
  if (project) {
    files = db.prepare("SELECT path, content FROM automation_project_files WHERE automation_id = ?").all(automationId) as Array<{ path: string; content: string }>;
    logicEntry = project.logic_entry;
    uiEntry = project.ui_entry;
  } else {
    files = [];
    if (rule.script_source != null) files.push({ path: DEFAULT_LOGIC_ENTRY, content: rule.script_source });
    if (rule.ui_source != null) files.push({ path: DEFAULT_UI_ENTRY, content: rule.ui_source });
    logicEntry = DEFAULT_LOGIC_ENTRY;
    uiEntry = rule.ui_source != null ? DEFAULT_UI_ENTRY : null;
  }

  const hasMetadata = (db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'automation_package_metadata'").get()) !== undefined;
  const metadata = hasMetadata
    ? db.prepare("SELECT package_id, name, version, description, license, requirements FROM automation_package_metadata WHERE automation_id = ?").get(automationId) as MetadataRow | undefined
    : undefined;

  return {
    format: DEPLOYMENT_FORMAT,
    formatVersion: DEPLOYMENT_FORMAT_VERSION,
    project: { logicEntry, uiEntry, files: files.map(({ path, content }) => ({ path, content })).sort(byPath) },
    trigger: { type: rule.trigger_type, topic: rule.trigger_topic, cronExpression: rule.cron_expression },
    condition: rule.condition_type ? { type: rule.condition_type, value: rule.condition_value } : null,
    declarations: metadata
      ? {
          package: {
            id: metadata.package_id, name: metadata.name, version: metadata.version,
            ...(metadata.description !== null ? { description: metadata.description } : {}),
            ...(metadata.license !== null ? { license: metadata.license } : {}),
          },
          requirements: JSON.parse(metadata.requirements) as unknown,
        }
      : null,
  };
}
