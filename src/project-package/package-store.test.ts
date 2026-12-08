// src/project-package/package-store.test.ts — the store's own rules, on a migrated database:
// how each trigger type is exported, optional metadata, and what is never written.
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import Database from "better-sqlite3";
import type { Database as DatabaseType } from "better-sqlite3";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import { compileAutomationProject, saveAutomationProject } from "../automations/automation-project.js";
import { decodeProjectPackage } from "./package-codec.js";
import { createPackageStore, PackageStoreError } from "./package-store.js";

const ACTOR = { userId: "u1", username: "admin" };
const DECLARATIONS = { package: { id: "com.example.tank", name: "Tank", version: "0.1.0" }, requirements: { roles: [], connectors: [] } };
let db: DatabaseType;

beforeEach(() => {
  db = new Database(":memory:");
  db.pragma("foreign_keys = ON");
  runMigrations(db, migrations, { skipCheckpoint: true });
});
afterEach(() => db.close());

async function automation(id: string, trigger: { type: string; topic?: string; cron?: string }): Promise<void> {
  db.prepare(`INSERT INTO automation_rules (id, name, trigger_topic, trigger_type, cron_expression, rule_type, enabled, authored_unrestricted, revision, created_at)
    VALUES (?, 'A', ?, ?, ?, 'script', 1, 1, 1, 1)`).run(id, trigger.topic ?? "", trigger.type, trigger.cron ?? null);
  saveAutomationProject(db, id, await compileAutomationProject({ files: [{ path: "logic/index.ts", content: "export default function run() {}" }] }));
}

describe("package store", () => {
  it.each([
    [{ type: "cron", cron: "*/5 * * * *" }, { type: "cron", cronExpression: "*/5 * * * *" }],
    [{ type: "none" }, { type: "none" }],
    [{ type: "shared-state", topic: "site-summary/#" }, { type: "shared-state", topic: "site-summary/#" }],
    [{ type: "mqtt", topic: "sensor/#" }, { type: "mqtt", topic: "sensor/#" }],
    [{ type: "mqtt" }, { type: "mqtt" }],
  ])("exports the trigger %j as %j", async (stored, expected) => {
    await automation("a1", stored);
    const store = createPackageStore(db);
    store.setMetadata("a1", DECLARATIONS, 1, ACTOR);
    const exported = store.exportPackage("a1");
    const decoded = decodeProjectPackage(exported.text);
    expect(decoded.ok && decoded.document.trigger).toEqual(expected);
    expect(exported).toMatchObject({ revision: 2, packageId: "com.example.tank", version: "0.1.0" });
  });

  it("stores optional fields only when given, and replaces metadata on a later save", async () => {
    await automation("a1", { type: "none" });
    const store = createPackageStore(db, { now: () => 42 });
    store.setMetadata("a1", DECLARATIONS, 1, ACTOR);
    expect(store.getMetadata("a1")).toEqual({ automationId: "a1", ...DECLARATIONS, updatedBy: "u1", updatedAt: 42, installedFromDigest: null });
    store.setMetadata("a1", { ...DECLARATIONS, package: { ...DECLARATIONS.package, version: "0.2.0", license: "MIT" } }, 2, ACTOR);
    expect(store.getMetadata("a1")?.package).toEqual({ ...DECLARATIONS.package, version: "0.2.0", license: "MIT" });
    expect(store.getMetadata("other")).toBeNull();
  });

  it("refuses unknown automations, and a failed CAS changes nothing", async () => {
    const store = createPackageStore(db);
    expect(() => store.setMetadata("missing", DECLARATIONS, 1, ACTOR)).toThrow(PackageStoreError);
    expect(() => store.exportPackage("missing")).toThrow(/not found/);
    await automation("a1", { type: "none" });
    expect(() => store.setMetadata("a1", DECLARATIONS, 7, ACTOR)).toThrow(expect.objectContaining({ reason: "revision-changed" }));
    expect(store.getMetadata("a1")).toBeNull();
    expect((db.prepare("SELECT revision FROM automation_rules WHERE id = 'a1'").get() as { revision: number }).revision).toBe(1);
  });

  it("refuses a stored row whose identity no longer matches its document", async () => {
    await automation("a1", { type: "none" });
    const store = createPackageStore(db);
    store.setMetadata("a1", DECLARATIONS, 1, ACTOR);
    const { text } = store.exportPackage("a1");
    const decoded = decodeProjectPackage(text);
    if (!decoded.ok) throw new Error("expected a valid package");
    const { entry } = store.importToLibrary(text, decoded.document, ACTOR);
    expect(store.getLibraryEntry(entry.id)?.entry.id).toBe(entry.id);
    db.prepare("UPDATE library_projects SET version = '9.9.9' WHERE id = ?").run(entry.id);
    expect(() => store.getLibraryEntry(entry.id)).toThrow(expect.objectContaining({ reason: "stored-package-invalid" }));
    expect(store.deleteLibraryEntry("missing")).toBeNull();
    expect(store.findLibraryEntry("com.example.tank", "0.1.0")).toBeNull();
  });
});
