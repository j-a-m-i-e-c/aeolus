import { expect, it, vi } from "vitest";
import type { CommandService } from "./command-service.js";
import { dispatchScriptAction, rejectedDispatch, toPlainJson, transferableReceipt } from "./sandbox-commands.js";

it("forwards confirmation and intent once and keeps the original receipt available to the host", async () => {
  const result = { success: true, commandId: "cmd-1" };
  const execute = vi.fn<CommandService["execute"]>().mockResolvedValue(result);
  const action = { type: "device_action", target: "pump", params: { actionType: "on" } };
  const confirm = { condition: () => true, deviceId: "meter", timeoutMs: 750 };
  const intent = { intent: "Start pump", observedLabel: "Flow detected" };
  expect(await dispatchScriptAction({ execute }, action, "rule", confirm, "observed", intent)).toBe(result);
  expect(execute).toHaveBeenCalledExactlyOnceWith(action, "rule", confirm, "observed", intent);
});

it("drops only untransferable payloads while keeping failures, siblings and original reports intact", () => {
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  const failed = { success: false, commandId: "cmd-1", error: "offline" };
  const sibling = { success: true, commandId: "cmd-2", data: { flow: 5 } };
  for (const data of [cyclic, { counter: 1n }]) {
    const receipt = { ...failed, data };
    const copied = [receipt, sibling].map(transferableReceipt);
    expect(copied).toEqual([failed, sibling]);
    expect(copied[1]).not.toBe(sibling);
    expect(receipt.data).toBe(data);
  }
});

it("retains the distinct single and bulk diagnostic formats for ordinary failures", () => {
  const reason = new Error("offline");
  const record = vi.fn();
  expect(rejectedDispatch(reason, "single", record)).toEqual({
    success: false, failureKind: "execution", error: "Unexpected error in devices.action(): offline",
  });
  expect(rejectedDispatch(reason, "bulk", record)).toEqual({ success: false, failureKind: "execution", error: "offline" });
  expect(rejectedDispatch(null, "bulk", record).error).toBe("Command execution failed");
  expect(record).not.toHaveBeenCalled();
});

it.each(["single", "bulk"] as const)("records exactly one failure before rethrowing an unreadable %s error", kind => {
  const reason = Object.defineProperty(new Error(), "message", { get() { throw new Error("private"); } });
  const record = vi.fn();
  expect(() => rejectedDispatch(reason, kind, record)).toThrow("Command execution failed");
  expect(record).toHaveBeenCalledExactlyOnceWith({
    success: false, failureKind: "execution", error: "Command execution failed",
  });
});

it("returns the serialised value even when toJSON changes the input shape", () => {
  const data = { level: 5, toJSON: () => ["tank", 5] };
  expect(toPlainJson(data)).toEqual(["tank", 5]);
  expect(toPlainJson({ toJSON: () => { throw new Error("unavailable"); } })).toBeNull();
});
