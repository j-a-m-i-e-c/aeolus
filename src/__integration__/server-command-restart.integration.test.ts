import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it, vi } from "vitest";
import { isolateServer } from "../__test-helpers__/server-lifecycle.js";
import { CommandHistoryStore } from "../automations/command-history-store.js";
import { CommandService } from "../automations/command-service.js";
import { closeDatabase, getDatabase } from "../db/database.js";
import { MqttService } from "../mqtt/mqtt-service.js";

it("settles interrupted commands before MQTT or HTTP startup without replaying device actions", async () => {
  const { dbPath, connect, listen, start } = isolateServer();
  // Create the disposable schema, then let the child own the only connection.
  getDatabase();
  closeDatabase();
  const child = spawnSync(process.execPath, [
    "--no-node-snapshot", "--import", "tsx", "src/__test-helpers__/pending-command-child.ts", dbPath,
  ], {
    cwd: fileURLToPath(new URL("../../", import.meta.url)),
    env: { ...process.env, LOG_LEVEL: "silent", DB_PATH: dbPath },
    encoding: "utf8", timeout: 15_000,
  });
  expect(child.error).toBeUndefined();
  if (process.platform === "win32") expect(child.status).not.toBe(0);
  else expect(child.signal, child.stderr).toBe("SIGKILL");
  const { completed, pendingId, dispatches } = JSON.parse(child.stdout) as {
    completed: { commandId: string; terminalAt: number };
    pendingId: string;
    dispatches: number;
  };
  expect(dispatches).toBe(2);
  expect(completed.terminalAt).toBeGreaterThan(0);

  const execute = vi.spyOn(CommandService.prototype, "execute");
  const publish = vi.spyOn(MqttService.prototype, "publish");
  const beforeConnect = vi.fn(() => {
    const records = new CommandHistoryStore(getDatabase());
    return { pending: records.get(pendingId), finished: records.get(completed.commandId) };
  });
  connect.mockImplementationOnce(async () => { beforeConnect(); });
  await start();
  expect(beforeConnect).toHaveBeenCalledBefore(listen);
  expect(beforeConnect.mock.results[0]!.value).toMatchObject({
    pending: {
      lifecycleState: "FAILED", failureKind: "interrupted", success: false,
      transitions: [{ toState: "REQUESTED" }, { toState: "DISPATCHED" }, { toState: "FAILED" }],
    },
    finished: { ...completed, lifecycleState: "DISPATCHED", success: true },
  });
  expect(execute).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
}, 30_000);
