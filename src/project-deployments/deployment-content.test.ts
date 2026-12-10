// src/project-deployments/deployment-content.test.ts — deployment content is read from
// what is stored, encoded canonically, and format 1 never changes.
import { describe, expect, it, beforeEach, afterEach } from "vitest";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import { decodeDeployment, encodeDeployment, readDeploymentContent, type DeploymentContent } from "./deployment-content.js";

let db: DatabaseType;
beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db, migrations, { skipCheckpoint: true });
});
afterEach(() => db.close());

const insertRule = (id: string, extra: Record<string, unknown> = {}) => {
  const row = { rule_type: "script", trigger_type: "mqtt", trigger_topic: "sensor/tank", cron_expression: null, condition_type: null, condition_value: null, script_source: null, ui_source: null, ...extra };
  db.prepare(`INSERT INTO automation_rules (id, name, trigger_topic, rule_type, enabled, created_at, trigger_type, cron_expression, condition_type, condition_value, script_source, ui_source)
    VALUES (@id, 'N', @trigger_topic, @rule_type, 1, 1, @trigger_type, @cron_expression, @condition_type, @condition_value, @script_source, @ui_source)`).run({ id, ...row });
};
const addProject = (id: string, files: Array<[string, string]>, uiEntry: string | null = null) => {
  db.prepare("INSERT INTO automation_projects (automation_id, logic_entry, ui_entry, created_at, updated_at) VALUES (?, 'logic/index.ts', ?, 1, 1)").run(id, uiEntry);
  for (const [path, content] of files) db.prepare("INSERT INTO automation_project_files (automation_id, path, content, created_at, updated_at) VALUES (?, ?, ?, 1, 1)").run(id, path, content);
};

const FIXED: DeploymentContent = {
  format: "aeolus.deployment",
  formatVersion: 1,
  project: { logicEntry: "logic/index.ts", uiEntry: null, files: [{ path: "logic/index.ts", content: "export default function run() {}\n" }] },
  trigger: { type: "cron", topic: null, cronExpression: "*/5 * * * *" },
  condition: null,
  declarations: null,
};

describe("deployment content", () => {
  it("is encoded canonically, and format 1's fingerprint is fixed", () => {
    const encoded = encodeDeployment(FIXED);
    expect(encoded.json.startsWith('{"condition":null,"declarations":null,"format":"aeolus.deployment","formatVersion":1,')).toBe(true);
    expect(encoded.bytes).toBe(Buffer.byteLength(encoded.json, "utf8"));
    // Migration 026 wrote baselines with this encoding. If this changes, old fingerprints stop matching.
    expect(encoded.fingerprint).toBe("8a1d1a071f95bd5aae6cec3f75cab38a3be5c32f0714dfb375d11ff22051dbef");
    // Key order in the input does not matter.
    const reordered = { declarations: null, condition: null, trigger: { cronExpression: "*/5 * * * *", topic: null, type: "cron" }, project: { files: FIXED.project.files, uiEntry: null, logicEntry: "logic/index.ts" }, formatVersion: 1, format: "aeolus.deployment" } as unknown as DeploymentContent;
    expect(encodeDeployment(reordered).fingerprint).toBe(encoded.fingerprint);
    expect(decodeDeployment(encoded.json)).toEqual(FIXED);
  });

  it("refuses content of another format", () => {
    expect(() => decodeDeployment(JSON.stringify({ ...FIXED, formatVersion: 2 }))).toThrow(/Unsupported/);
    expect(() => decodeDeployment("null")).toThrow(/Unsupported/);
  });

  it("reads a stored project sorted by path, with the trigger, condition and package declarations", () => {
    insertRule("a1", { condition_type: "threshold", condition_value: "{\"gt\":3}" });
    addProject("a1", [["ui/index.tsx", "export default () => null;"], ["logic/index.ts", "x"], ["lib/a.ts", "y"]], "ui/index.tsx");
    db.prepare(`INSERT INTO automation_package_metadata (automation_id, package_id, name, version, description, license, requirements, updated_by, updated_at)
      VALUES ('a1', 'com.example.tank', 'Tank', '1.0.0', NULL, 'MIT', '{"roles":[{"name":"pump","capabilities":["on/off"]}],"connectors":[]}', 'u1', 1)`).run();
    expect(readDeploymentContent(db, "a1")).toEqual({
      format: "aeolus.deployment", formatVersion: 1,
      project: { logicEntry: "logic/index.ts", uiEntry: "ui/index.tsx", files: [
        { path: "lib/a.ts", content: "y" }, { path: "logic/index.ts", content: "x" }, { path: "ui/index.tsx", content: "export default () => null;" },
      ] },
      trigger: { type: "mqtt", topic: "sensor/tank", cronExpression: null },
      condition: { type: "threshold", value: "{\"gt\":3}" },
      declarations: { package: { id: "com.example.tank", name: "Tank", version: "1.0.0", license: "MIT" }, requirements: { roles: [{ name: "pump", capabilities: ["on/off"] }], connectors: [] } },
    });
  });

  it("projects a script automation without a stored project from its single sources, as the editor does", () => {
    insertRule("legacy", { script_source: "when()", ui_source: "ui()", trigger_type: null });
    expect(readDeploymentContent(db, "legacy")).toMatchObject({
      project: { logicEntry: "logic/index.ts", uiEntry: "ui/index.tsx", files: [{ path: "logic/index.ts", content: "when()" }, { path: "ui/index.tsx", content: "ui()" }] },
      trigger: { type: null, topic: "sensor/tank", cronExpression: null },
      declarations: null,
    });
    insertRule("empty", {});
    expect(readDeploymentContent(db, "empty")!.project).toEqual({ logicEntry: "logic/index.ts", uiEntry: null, files: [] });
  });

  it("has no content for a form rule or a missing automation", () => {
    insertRule("form", { rule_type: "form" });
    expect(readDeploymentContent(db, "form")).toBeNull();
    expect(readDeploymentContent(db, "missing")).toBeNull();
  });
});
