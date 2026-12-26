import { copyFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { isolateServer } from "../__test-helpers__/server-lifecycle.js";
import { installMachineAccess, machineAccess, startMachineAccess } from "../access/service.js";
import { deleteUser, getUser } from "../auth/user-service.js";
import { BUNDLED_CONNECTOR_MODULES, secretFieldLookup } from "../connectors/bundled.js";
import { closeDatabase, getDatabase } from "../db/database.js";
import logger from "../logger.js";
import { startSecrets } from "../secrets/startup.js";

it("reapplies account withdrawals from the journal before connecting or serving a restored database", async () => {
  const { dbPath, connect, listen, start } = isolateServer();
  const db = getDatabase();
  const { paths, keyring } = startSecrets(db, dbPath, secretFieldLookup(BUNDLED_CONNECTOR_MODULES));
  installMachineAccess(startMachineAccess(db, { secretsDir: paths.dir, keyringFile: paths.keyringFile, keyring }));
  db.exec(`INSERT INTO users (id, username, password_hash, role, created_at) VALUES
    ('retained', 'retained', 'unused', 'admin', 1), ('withdrawn', 'withdrawn', 'unused', 'admin', 1)`);
  const backup = dbPath + ".snapshot";
  db.prepare("VACUUM INTO ?").run(backup);
  deleteUser("withdrawn", { userId: "retained", username: "retained" });
  expect(getUser("withdrawn")).toBeNull();
  closeDatabase();
  installMachineAccess(null);

  // Put back only SQLite. The separate journal is newer than this snapshot.
  copyFileSync(backup, dbPath);
  expect(getUser("withdrawn")?.role).toBe("admin");
  closeDatabase();

  const error = vi.spyOn(logger, "error");
  const beforeConnect = vi.fn(() => ({
    suspended: machineAccess().suspended(),
    withdrawn: getUser("withdrawn"),
    retained: getUser("retained")?.role,
  }));
  connect.mockImplementationOnce(async () => { beforeConnect(); });
  const { port } = await start();
  expect(beforeConnect).toHaveReturnedWith({ suspended: true, withdrawn: null, retained: "admin" });
  expect(beforeConnect).toHaveBeenCalledBefore(listen);
  expect(error).toHaveBeenCalledWith(
    expect.objectContaining({ reason: "restore-detected" }), expect.stringContaining("Machine access is suspended"),
  );
  expect(error).toHaveBeenCalledWith(expect.stringContaining("A restored database was detected"));
  const health = await fetch("http://127.0.0.1:" + port + "/api/health", { signal: AbortSignal.timeout(3000) });
  expect(health.status).toBe(200);
  expect(machineAccess().suspended()).toBe(true);
  expect(getUser("withdrawn")).toBeNull();
}, 15000);
