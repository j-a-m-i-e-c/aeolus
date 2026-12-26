import { expect, it, vi } from "vitest";
import { isolateServer } from "../__test-helpers__/server-lifecycle.js";
import { CommandHistoryStore } from "../automations/command-history-store.js";
import { CommandService } from "../automations/command-service.js";
import { closeDatabase, getDatabase } from "../db/database.js";
import { MqttService } from "../mqtt/mqtt-service.js";

it("settles interrupted commands before MQTT or HTTP startup without replaying device actions", async () => {
  const { connect, listen, start } = isolateServer();
  const history = new CommandHistoryStore(getDatabase());
  for (const effectiveTier of ["acknowledged", "dispatch"] as const) {
    const terminal = effectiveTier === "dispatch";
    history.create({
      commandId: effectiveTier, sourceKind: "rest", targetDeviceId: "pump", actionType: "toggle",
      effectiveTier, lifecycleState: "REQUESTED", requestedAt: 1,
    });
    history.transition({ commandId: effectiveTier, toState: "DISPATCHED", timestamp: 2, terminal, success: terminal || undefined });
  }
  closeDatabase();

  const execute = vi.spyOn(CommandService.prototype, "execute");
  const publish = vi.spyOn(MqttService.prototype, "publish");
  const beforeConnect = vi.fn(() => {
    const records = new CommandHistoryStore(getDatabase());
    return { pending: records.get("acknowledged"), finished: records.get("dispatch") };
  });
  connect.mockImplementationOnce(async () => { beforeConnect(); });
  await start();
  expect(beforeConnect).toHaveBeenCalledBefore(listen);
  expect(beforeConnect.mock.results[0]!.value).toMatchObject({
    pending: {
      lifecycleState: "FAILED", failureKind: "interrupted", success: false,
      transitions: [{ toState: "REQUESTED" }, { toState: "DISPATCHED" }, { toState: "FAILED" }],
    },
    finished: { lifecycleState: "DISPATCHED", success: true, terminalAt: 2 },
  });
  expect(execute).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
}, 15000);
