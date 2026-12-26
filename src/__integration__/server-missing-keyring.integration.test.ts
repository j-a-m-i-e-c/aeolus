import { existsSync, renameSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { isolateServer } from "../__test-helpers__/server-lifecycle.js";
import { startMachineAccess } from "../access/service.js";
import { BUNDLED_CONNECTOR_MODULES, secretFieldLookup } from "../connectors/bundled.js";
import { closeDatabase, getDatabase } from "../db/database.js";
import logger from "../logger.js";
import { readSecretSetting, writeSecretSetting } from "../secrets/secret-store.js";
import { startSecrets } from "../secrets/startup.js";

it("refuses a bound database with a missing secrets volume and preserves recovery with the original volume", async () => {
  const { dbPath, exit, connect, listen } = isolateServer();
  const lookup = secretFieldLookup(BUNDLED_CONNECTOR_MODULES);
  const db = getDatabase();
  const { paths, keyring } = startSecrets(db, dbPath, lookup);
  const access = { secretsDir: paths.dir, keyringFile: paths.keyringFile, keyring };
  startMachineAccess(db, access);
  writeSecretSetting(db, "mqtt_shared_password", "synthetic-setting");
  closeDatabase();

  const detached = paths.dir + ".detached";
  renameSync(paths.dir, detached);
  const fatal = vi.spyOn(logger, "fatal");
  await import("../index.js");
  await vi.waitFor(() => expect(exit).toHaveBeenCalledExactlyOnceWith(1));
  expect(fatal).toHaveBeenCalledWith(
    { error: expect.stringContaining("bound to a keyring that is missing") },
    expect.stringContaining("Refusing to start"),
  );
  expect(connect).not.toHaveBeenCalled();
  expect(listen).not.toHaveBeenCalled();
  expect(existsSync(paths.keyringFile)).toBe(false);
  closeDatabase();

  // Reattach the original files and verify the original binding, value and journal.
  renameSync(detached, paths.dir);
  const restored = getDatabase();
  const ready = startSecrets(restored, dbPath, lookup);
  expect(ready.outcome).toBe("ready");
  expect(readSecretSetting(restored, "mqtt_shared_password")).toBe("synthetic-setting");
  expect(startMachineAccess(restored, { ...access, keyring: ready.keyring }).suspended()).toBe(false);
}, 15000);
