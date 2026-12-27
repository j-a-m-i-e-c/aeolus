import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";

// Run the authored project entry with the globals its sandbox normally supplies.
const { default: run } = z.object({
  default: z.function({ input: [z.object({ topic: z.string() })], output: z.promise(z.void()) }),
}).parse(await vi.importActual("../../demo/seed/projects/farm-water/logic/index.ts"));

const meter = "sensor/farm/transfer-flow";
const header = "sensor/farm/header-tank";
const source = "sensor/farm/dam";
const battery = "sensor/farm/energy/battery";

function runningBatch(headerPct = 75, soc = 80) {
  const state = new Map<string, unknown>([
    ["transferActive", true],
    ["transferMode", "manual"],
    ["transferTargetLitres", 500],
    ["transferStartTotalLitres", 18_420],
  ]);
  const action = vi.fn().mockResolvedValue({ success: true, commandId: "stop", lifecycleState: "OBSERVED" });
  vi.stubGlobal("state", state);
  vi.stubGlobal("events", { emit: vi.fn() });
  vi.stubGlobal("devices", {
    list: () => [
      { id: "pump", topic: "switch/farm/dam-pump/state", state: { on: true } },
      { id: "meter", topic: meter, state: { totalLitres: 18_920, litresPerMinute: 120, batchActive: true } },
      { id: "source", topic: source, state: { value: 81 } },
      { id: "header", topic: header, state: { value: headerPct } },
      { id: "battery", topic: battery, state: { soc } },
    ],
    action,
    commandEvidence: (commandId: string) => ({ commandId }),
  });
  return { state, action };
}

afterEach(() => vi.unstubAllGlobals());

describe("Water Management batch stops", () => {
  it("uses only the meter to stop a batch when all three reports see the final total", async () => {
    const { state, action } = runningBatch();
    // The tank reports can both see the latest meter value before its own run starts.
    await Promise.all([run({ topic: source }), run({ topic: header })]);
    expect(action).not.toHaveBeenCalled();
    await run({ topic: meter });
    expect(action).toHaveBeenCalledTimes(1);
    expect(action).toHaveBeenCalledWith("pump", "command", { payload: { on: false } },
      expect.objectContaining({ deviceId: "meter", condition: { field: "litresPerMinute", op: "eq", value: 0 } }));
    expect(state.get("lastTransferLitres")).toBe(500);
  });

  it("retries an unverified stop on the next meter report", async () => {
    const { state, action } = runningBatch();
    action.mockResolvedValueOnce({ success: false, commandId: "first", lifecycleState: "TIMED_OUT" });
    await run({ topic: meter });
    expect(state.get("transferActive")).toBe(true);
    await run({ topic: meter });
    expect(action).toHaveBeenCalledTimes(2);
    expect(state.get("transferActive")).toBe(false);
  });

  it.each([
    [header, 95, 80],
    [battery, 75, 25],
    ["ui/water/pump-stop", 75, 80],
  ] as const)("still stops immediately on %s without a meter trigger", async (topic, headerPct, soc) => {
    const { action } = runningBatch(headerPct, soc);
    await run({ topic });
    expect(action).toHaveBeenCalledTimes(1);
    expect(action.mock.calls[0]?.[2]).toEqual({ payload: { on: false } });
  });
});
