import { copyFileSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { expect, it, vi } from "vitest";
import { isolateServer } from "../__test-helpers__/server-lifecycle.js";
import { installMachineAccess, machineAccess, startMachineAccess } from "../access/service.js";
import { createCredential, deleteCredential, getPasswordFilePath } from "../auth/mqtt-credential-service.js";
import { deleteUser, getUser } from "../auth/user-service.js";
import { BUNDLED_CONNECTOR_MODULES, secretFieldLookup } from "../connectors/bundled.js";
import { closeDatabase, getDatabase } from "../db/database.js";
import logger from "../logger.js";
import { startSecrets } from "../secrets/startup.js";

it("reapplies account and MQTT withdrawals before connecting or serving a restored database", async () => {
  const { dbPath, connect, listen, start } = isolateServer();
  const passwordFile = getPasswordFilePath();
  vi.stubEnv("MQTT_PASSWORD_FILE", passwordFile);
  vi.stubEnv("MQTT_CONFIG_FILE", join(dirname(passwordFile), "mosquitto.conf"));
  vi.stubEnv("MQTT_RELOAD_STRATEGY", "none");
  const brokerUsers = () => readFileSync(passwordFile, "utf8").trim().split("\n").map(line => line.split(":")[0]);
  const db = getDatabase();
  const { paths, keyring } = startSecrets(db, dbPath, secretFieldLookup(BUNDLED_CONNECTOR_MODULES));
  installMachineAccess(startMachineAccess(db, { secretsDir: paths.dir, keyringFile: paths.keyringFile, keyring }));
  db.exec(`INSERT INTO users (id, username, password_hash, role, created_at) VALUES
    ('retained', 'retained', 'unused', 'admin', 1), ('withdrawn', 'withdrawn', 'unused', 'admin', 1)`);
  db.prepare("INSERT INTO system_settings (key, value) VALUES ('mqtt_security_level', 'per_device')").run();
  await createCredential("retained");
  const removed = await createCredential("withdrawn");
  const backup = dbPath + ".snapshot";
  db.prepare("VACUUM INTO ?").run(backup);
  copyFileSync(passwordFile, passwordFile + ".snapshot");
  deleteUser("withdrawn", { userId: "retained", username: "retained" });
  deleteCredential(removed.id);
  expect(getUser("withdrawn")).toBeNull();
  expect(brokerUsers()).toEqual(["mqtt-retained"]);
  closeDatabase();
  installMachineAccess(null);

  // The journal is newer than both restored files.
  copyFileSync(backup, dbPath);
  copyFileSync(passwordFile + ".snapshot", passwordFile);
  expect(brokerUsers()).toEqual(["mqtt-retained", "mqtt-withdrawn"]);
  expect(getUser("withdrawn")?.role).toBe("admin");
  closeDatabase();

  const error = vi.spyOn(logger, "error");
  const warn = vi.spyOn(logger, "warn");
  const beforeConnect = vi.fn(() => ({
    suspended: machineAccess().suspended(),
    withdrawn: getUser("withdrawn"),
    retained: getUser("retained")?.role,
    brokerUsers: brokerUsers(),
  }));
  connect.mockImplementationOnce(async () => { beforeConnect(); });
  const { port } = await start();
  expect(beforeConnect).toHaveReturnedWith({
    suspended: true, withdrawn: null, retained: "admin", brokerUsers: ["aeolus-backend", "mqtt-retained"],
  });
  expect(beforeConnect).toHaveBeenCalledBefore(listen);
  expect(warn).toHaveBeenCalledWith(
    { usernames: ["mqtt-withdrawn"], level: "per_device", reloadStrategy: "none" },
    expect.stringContaining("once it has reloaded"),
  );
  expect(error).toHaveBeenCalledWith(
    expect.objectContaining({ reason: "restore-detected" }), expect.stringContaining("Machine access is suspended"),
  );
  expect(error).toHaveBeenCalledWith(expect.stringContaining("A restored database was detected"));
  const health = await fetch("http://127.0.0.1:" + port + "/api/health", { signal: AbortSignal.timeout(3000) });
  expect(health.status).toBe(200);
  expect(machineAccess().suspended()).toBe(true);
  expect(getUser("withdrawn")).toBeNull();
}, 15000);
