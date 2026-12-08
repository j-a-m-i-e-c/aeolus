// src/project-package/package-store.ts — package metadata per automation, export, and
// the inert Library of imported packages (F1 checkpoint 2, migration 024).
//
// The Library is its own table. Nothing that runs automations, serves APIs, sends
// commands or publishes MQTT reads it: an entry is a stored document and nothing more,
// so it is inert by construction. Every read decodes the stored document again, so a
// row edited behind the application's back is refused, not shown as verified.
import { randomUUID } from "node:crypto";
import type { Database as DatabaseType } from "better-sqlite3";
import { readAutomationProject } from "../automations/automation-project.js";
import {
  decodeProjectPackage,
  encodeProjectPackage,
  type PackageDeclarations,
  type PackageDocument,
  type PackageProblem,
  type PackageSummary,
  type PackageTrigger,
} from "./package-codec.js";

export interface Actor { userId: string; username: string }

export interface PackageMetadataRecord extends PackageDeclarations {
  automationId: string;
  updatedBy: string;
  updatedAt: number;
  /** The Library package this automation was installed from, or null when authored here. */
  installedFromDigest: string | null;
}

export interface LibraryEntry {
  id: string;
  packageId: string;
  version: string;
  name: string;
  digest: string;
  documentBytes: number;
  importedBy: string;
  importedAt: number;
}

/** Why a store operation was refused, as a stable reason the routes map to a status. */
export type PackageStoreReason =
  | "not-found"
  | "not-a-project"
  | "has-condition"
  | "no-package-metadata"
  | "revision-changed"
  | "version-conflict"
  | "stored-package-invalid"
  | "invalid";

export class PackageStoreError extends Error {
  constructor(public readonly reason: PackageStoreReason, message: string, public readonly problems: PackageProblem[] = [], public readonly libraryId?: string) {
    super(message);
    this.name = "PackageStoreError";
  }
}

interface MetadataRow {
  automation_id: string; package_id: string; name: string; version: string; description: string | null;
  license: string | null; requirements: string; updated_by: string; updated_at: number; installed_from_digest: string | null;
}
interface LibraryRow {
  id: string; package_id: string; version: string; name: string; digest: string; document: string;
  document_bytes: number; imported_by_username: string; imported_at: number;
}
interface RuleRow {
  id: string; rule_type: string; trigger_type: string | null; trigger_topic: string | null;
  cron_expression: string | null; condition_type: string | null; revision: number;
}

const toMetadata = (row: MetadataRow): PackageMetadataRecord => {
  const requirements = JSON.parse(row.requirements) as PackageDeclarations["requirements"];
  return {
    automationId: row.automation_id,
    package: {
      id: row.package_id, name: row.name, version: row.version,
      ...(row.description !== null ? { description: row.description } : {}),
      ...(row.license !== null ? { license: row.license } : {}),
    },
    requirements,
    updatedBy: row.updated_by,
    updatedAt: row.updated_at,
    installedFromDigest: row.installed_from_digest ?? null,
  };
};

const toEntry = (row: LibraryRow): LibraryEntry => ({
  id: row.id, packageId: row.package_id, version: row.version, name: row.name, digest: row.digest,
  documentBytes: row.document_bytes, importedBy: row.imported_by_username, importedAt: row.imported_at,
});

/** The automation's trigger as a package suggests it. */
function triggerOf(rule: RuleRow): PackageTrigger {
  const type = rule.trigger_type || "mqtt";
  if (type === "cron") return { type: "cron", cronExpression: rule.cron_expression ?? "" };
  if (type === "none") return { type: "none" };
  if (type === "shared-state") return { type: "shared-state", topic: rule.trigger_topic ?? "" };
  return rule.trigger_topic ? { type: "mqtt", topic: rule.trigger_topic } : { type: "mqtt" };
}

export function createPackageStore(db: DatabaseType, options: { now?: () => number } = {}) {
  const now = options.now ?? Date.now;
  const ruleRow = (automationId: string) =>
    db.prepare("SELECT id, rule_type, trigger_type, trigger_topic, cron_expression, condition_type, revision FROM automation_rules WHERE id = ?")
      .get(automationId) as RuleRow | undefined;
  const metadataRow = (automationId: string) =>
    db.prepare("SELECT * FROM automation_package_metadata WHERE automation_id = ?").get(automationId) as MetadataRow | undefined;
  const libraryRow = (id: string) => db.prepare("SELECT * FROM library_projects WHERE id = ?").get(id) as LibraryRow | undefined;

  return {
    getMetadata(automationId: string): PackageMetadataRecord | null {
      const row = metadataRow(automationId);
      return row ? toMetadata(row) : null;
    },

    /**
     * Set an automation's package metadata. It is part of the authored project, so it
     * takes the project's revision as a compare-and-swap and advances it, like a source
     * save: a concurrent edit of either the source or the metadata gets a conflict, and
     * an export always pairs one revision's source with that revision's metadata.
     * Returns the new revision.
     */
    setMetadata(automationId: string, declarations: PackageDeclarations, expectedRevision: number, actor: Actor): number {
      return db.transaction(() => {
        const rule = ruleRow(automationId);
        if (!rule) throw new PackageStoreError("not-found", "Automation not found");
        if (rule.rule_type !== "script") throw new PackageStoreError("not-a-project", "Only Automation Projects (script automations) can be packaged");
        const bumped = db.prepare("UPDATE automation_rules SET revision = revision + 1 WHERE id = ? AND revision = ?").run(automationId, expectedRevision);
        if (bumped.changes !== 1) throw new PackageStoreError("revision-changed", "This automation changed on the server while you were editing it");
        const { package: meta, requirements } = declarations;
        db.prepare(`INSERT INTO automation_package_metadata
            (automation_id, package_id, name, version, description, license, requirements, updated_by, updated_at)
            VALUES (@automationId, @id, @name, @version, @description, @license, @requirements, @updatedBy, @updatedAt)
            ON CONFLICT(automation_id) DO UPDATE SET package_id = excluded.package_id, name = excluded.name,
              version = excluded.version, description = excluded.description, license = excluded.license,
              requirements = excluded.requirements, updated_by = excluded.updated_by, updated_at = excluded.updated_at`)
          .run({
            automationId, id: meta.id, name: meta.name, version: meta.version,
            description: meta.description ?? null, license: meta.license ?? null,
            requirements: JSON.stringify(requirements), updatedBy: actor.userId, updatedAt: now(),
          });
        return expectedRevision + 1;
      })();
    },

    /**
     * Record the package an automation was just installed from: its metadata and the
     * document digest. Call inside the install transaction, on a new automation.
     */
    insertInstalledMetadata(automationId: string, document: PackageDocument, actor: Actor): void {
      const { package: meta, requirements } = document;
      db.prepare(`INSERT INTO automation_package_metadata
          (automation_id, package_id, name, version, description, license, requirements, updated_by, updated_at, installed_from_digest)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
        .run(automationId, meta.id, meta.name, meta.version, meta.description ?? null, meta.license ?? null,
          JSON.stringify(requirements), actor.userId, now(), document.integrity.document);
    },

    /**
     * Export an automation as a package document. Source, trigger and metadata are read
     * in one transaction, so they belong to one revision, which is returned. With
     * `expectedRevision`, a project that has moved on since is refused.
     */
    exportPackage(automationId: string, expectedRevision?: number): { text: string; revision: number; packageId: string; version: string } {
      const read = db.transaction(() => {
        const rule = ruleRow(automationId);
        if (!rule) throw new PackageStoreError("not-found", "Automation not found");
        if (rule.rule_type !== "script") throw new PackageStoreError("not-a-project", "Only Automation Projects (script automations) can be exported");
        if (expectedRevision !== undefined && rule.revision !== expectedRevision) {
          throw new PackageStoreError("revision-changed", "This automation changed on the server since that revision");
        }
        if (rule.condition_type) {
          throw new PackageStoreError("has-condition", "This automation has a trigger condition, which a package cannot carry yet; remove it or check it in Logic to export");
        }
        const metadata = metadataRow(automationId);
        if (!metadata) throw new PackageStoreError("no-package-metadata", "Set the package name, id and version before exporting");
        return { rule, metadata: toMetadata(metadata), project: readAutomationProject(db, automationId)! };
      });
      const { rule, metadata, project } = read();
      try {
        const text = encodeProjectPackage({
          package: metadata.package,
          project: { files: project.files, logicEntry: project.logicEntry, uiEntry: project.uiEntry },
          trigger: triggerOf(rule),
          requirements: metadata.requirements,
        });
        return { text, revision: rule.revision, packageId: metadata.package.id, version: metadata.package.version };
      } catch (error) {
        const problems = (error as { problems?: PackageProblem[] }).problems;
        if (problems) throw new PackageStoreError("invalid", "This project cannot be exported as a package", problems);
        throw error;
      }
    },

    /**
     * Store a decoded package in the Library. The same id, version and digest again
     * returns the existing entry; the same id and version with a different digest is a
     * conflict. The unique (package_id, version) constraint decides concurrent imports.
     */
    importToLibrary(text: string, document: PackageDocument, actor: Actor): { entry: LibraryEntry; created: boolean } {
      const digest = document.integrity.document;
      return db.transaction(() => {
        const id = randomUUID();
        const inserted = db.prepare(`INSERT INTO library_projects
            (id, package_id, version, name, digest, document, document_bytes, imported_by, imported_by_username, imported_at)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(package_id, version) DO NOTHING`)
          .run(id, document.package.id, document.package.version, document.package.name, digest, text,
            Buffer.byteLength(text, "utf8"), actor.userId, actor.username, now());
        const row = db.prepare("SELECT * FROM library_projects WHERE package_id = ? AND version = ?")
          .get(document.package.id, document.package.version) as LibraryRow;
        if (inserted.changes === 1) return { entry: toEntry(row), created: true };
        if (row.digest !== digest) {
          throw new PackageStoreError("version-conflict",
            `The Library already holds ${document.package.id} ${document.package.version} with different content. Give the changed package a new version.`, [], row.id);
        }
        return { entry: toEntry(row), created: false };
      })();
    },

    /** The entry for a package id and version, if one is stored. */
    findLibraryEntry(packageId: string, version: string): LibraryEntry | null {
      const row = db.prepare("SELECT * FROM library_projects WHERE package_id = ? AND version = ?").get(packageId, version) as LibraryRow | undefined;
      return row ? toEntry(row) : null;
    },

    listLibrary(): LibraryEntry[] {
      return (db.prepare("SELECT * FROM library_projects ORDER BY package_id, imported_at").all() as LibraryRow[]).map(toEntry);
    },

    /** One entry with its document decoded and verified again. */
    getLibraryEntry(id: string): { entry: LibraryEntry; document: PackageDocument; summary: PackageSummary } | null {
      const row = libraryRow(id);
      if (!row) return null;
      const decoded = decodeProjectPackage(row.document);
      if (!decoded.ok || decoded.document.integrity.document !== row.digest
        || decoded.document.package.id !== row.package_id || decoded.document.package.version !== row.version) {
        throw new PackageStoreError("stored-package-invalid", "The stored package no longer verifies; delete it and import it again", decoded.ok ? [] : decoded.problems);
      }
      return { entry: toEntry(row), document: decoded.document, summary: decoded.summary };
    },

    deleteLibraryEntry(id: string): LibraryEntry | null {
      const row = libraryRow(id);
      if (!row) return null;
      db.prepare("DELETE FROM library_projects WHERE id = ?").run(id);
      return toEntry(row);
    },
  };
}

export type PackageStore = ReturnType<typeof createPackageStore>;
