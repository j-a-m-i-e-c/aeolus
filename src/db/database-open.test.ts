// Exercise the process-level singleton and real migrations on a private file.
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { config } from "../config.js";
import logger from "../logger.js";
import { closeDatabase, getDatabase } from "./database.js";
import { MigrationError } from "./migration-errors.js";
import { getExpectedVersion, getSchemaVersion } from "./migration-runner.js";
import { migrations } from "./migrations/index.js";

vi.mock("../config.js", () => ({ config: { dbPath: "" } }));
vi.mock("../logger.js", () => ({ default: { info: vi.fn(), warn: vi.fn(), error: vi.fn() } }));

describe("file-backed database startup", () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), "aeolus-open-"));
    config.dbPath = path.join(dir, "data", "aeolus.db");
  });

  afterEach(() => {
    vi.restoreAllMocks();
    closeDatabase();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it("reopens committed data with WAL and foreign keys after an idempotent close", () => {
    const first = getDatabase();
    expect(getDatabase()).toBe(first);
    expect(first.name).toBe(config.dbPath);
    first.exec("INSERT INTO devices (id, name, type, last_seen) VALUES ('a', 'Tank', 'sensor', 1)");
    closeDatabase();
    closeDatabase();
    expect(first.open).toBe(false);

    const reopened = getDatabase();
    expect(reopened).not.toBe(first);
    expect(reopened.pragma("journal_mode", { simple: true })).toBe("wal");
    expect(reopened.pragma("foreign_keys", { simple: true })).toBe(1);
    expect(reopened.prepare("SELECT name FROM devices WHERE id = 'a'").pluck().get()).toBe("Tank");
  });

  it("rolls back an interrupted migration and opens a fresh connection on retry", () => {
    const migration = vi.spyOn(migrations[1], "up").mockImplementationOnce(db => {
      db.exec("CREATE TABLE interrupted(id INTEGER)");
      throw new Error("simulated interruption");
    });
    try {
      expect(getDatabase).toThrow(MigrationError);
      expect(migration).toHaveBeenCalledTimes(1);
      expect(migration.mock.calls[0][0].open).toBe(false);
      const recovered = getDatabase();
      expect(recovered).not.toBe(migration.mock.calls[0][0]);
      expect(migration).toHaveBeenCalledTimes(2);
      expect(getSchemaVersion(recovered)).toBe(getExpectedVersion(migrations));
      expect(recovered.prepare("SELECT name FROM sqlite_schema WHERE name = 'interrupted'").get()).toBeUndefined();
      expect(recovered.pragma("integrity_check", { simple: true })).toBe("ok");
    } finally {
      // The unsuccessful attempt was never assigned to the singleton.
      const failed = migration.mock.calls[0]?.[0];
      if (failed?.open) failed.close();
    }
  });

  it("retains the migration failure if closing the failed connection also throws", () => {
    const primary = new Error("upgrade interrupted");
    const secondary = new Error("close failed");
    const migration = vi.spyOn(migrations[1], "up").mockImplementationOnce(db => {
      vi.spyOn(db, "close").mockImplementationOnce(() => { throw secondary; });
      throw primary;
    });
    try {
      expect(getDatabase).toThrow(expect.objectContaining({
        name: "MigrationError", migrationId: migrations[1].id, cause: primary,
      }));
      expect(logger.warn).toHaveBeenCalledWith({ err: secondary }, expect.stringContaining("close"));
    } finally {
      const failed = migration.mock.calls[0]?.[0];
      if (failed) {
        vi.mocked(failed.close).mockRestore();
        if (failed.open) failed.close();
      }
    }
  });

  it("reports an unwritable WAL directory before creating the file and lets the operator retry", () => {
    // chmod alone does not deny the write for a privileged CI process.
    const access = vi.spyOn(fs, "accessSync").mockImplementationOnce(() => { throw new Error("EACCES"); });
    expect(getDatabase).toThrow(`Data directory is not writable: "${path.dirname(config.dbPath)}"`);
    expect(access).toHaveBeenCalledWith(path.dirname(config.dbPath), fs.constants.W_OK);
    expect(fs.existsSync(config.dbPath)).toBe(false);
    expect(getSchemaVersion(getDatabase())).toBe(getExpectedVersion(migrations));
  });
});
