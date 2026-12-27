// Only the connector is simulated. Stop after the tracked dispatch commits
// with the SQLite connection still open and the confirmation still pending.
import { writeSync } from "node:fs";
import Database from "better-sqlite3";
import { CommandHistoryStore } from "../automations/command-history-store.js";
import { CommandService, handleDeviceAction, restSource } from "../automations/command-service.js";
import { PendingCommandTracker } from "../automations/pending-command-tracker.js";
import logger from "../logger.js";

const db = new Database(process.argv[2], { fileMustExist: true });
const tracker = new PendingCommandTracker();
let dispatches = 0;
let completed: { commandId: string; terminalAt: number };
const history = new CommandHistoryStore(db, event => {
  if (event.state !== "DISPATCHED") return;
  if (event.terminal) {
    completed = { commandId: event.commandId, terminalAt: event.timestamp };
  } else if (event.correlationId && tracker.has(event.correlationId)) {
    writeSync(1, JSON.stringify({ dispatches, completed, pendingId: event.commandId }));
    process.kill(process.pid, "SIGKILL");
  }
});
const service = new CommandService({
  logger,
  mqttService: {} as never,
  connectorManager: {
    getAcknowledgementCapability: () => ({ supported: true }),
    executeAction: async () => {
      dispatches++;
      return { success: true };
    },
  } as never,
  pendingCommandTracker: tracker,
  commandHistoryStore: history,
});
service.registerHandler("device_action", handleDeviceAction);
const action = { type: "device_action", target: "pump", params: { actionType: "toggle" } };
await service.execute(action, restSource(), undefined, "dispatch");
await service.execute(action, restSource(), undefined, "acknowledged");
throw new Error("Expected to stop while waiting for acknowledgement");
