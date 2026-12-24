import { describe, expect, it } from "vitest";
import { bindSimulatorScenario } from "../../__test-helpers__/simulator-scenario.js";
import {
  createEscapeRoomScenario,
  ESCAPE_ROOM_COMMAND_TOPICS,
  ESCAPE_ROOM_DEVICE_KEYS,
  ESCAPE_ROOM_STIMULUS,
} from "./escape-room.js";

describe("escape room simulator", () => {
  it("progresses four physical puzzles and records solve metrics", async () => {
    const { devices, fire } = bindSimulatorScenario(createEscapeRoomScenario());
    for (let i = 0; i < 4; i++) await fire(ESCAPE_ROOM_STIMULUS.solveNext);
    const state = devices.getController(ESCAPE_ROOM_DEVICE_KEYS.puzzles)?.read();
    expect(state?.p4).toBe(true);
    expect(state?.currentRoom).toBe("Exit");
    expect(state?.solveSeconds).toEqual([402, 497, 336, 471]);
    expect(state?.attempts).toEqual([2, 3, 1, 4]);
  });

  it("models hint delivery as an ACK-capable physical screen", async () => {
    const { command } = bindSimulatorScenario(createEscapeRoomScenario());
    const hint = { message: "Try the star wheel", room: "Observatory", hintId: 2 };
    const result = await command(ESCAPE_ROOM_DEVICE_KEYS.hint, ESCAPE_ROOM_COMMAND_TOPICS.hint, { ...hint });
    expect(result).toMatchObject({ accepted: true, state: { patch: hint } });
  });

  it("models hold-to-talk room intercom", async () => {
    const { command } = bindSimulatorScenario(createEscapeRoomScenario());
    const settings = { tx: true, room: "Vault" };
    const result = await command(ESCAPE_ROOM_DEVICE_KEYS.intercom, ESCAPE_ROOM_COMMAND_TOPICS.intercom, { ...settings });
    expect(result).toMatchObject({ accepted: true, state: { patch: settings } });
  });

  it("models exit maglock as an ACK-capable actuator", async () => {
    const { command } = bindSimulatorScenario(createEscapeRoomScenario());
    const result = await command(ESCAPE_ROOM_DEVICE_KEYS.exit, ESCAPE_ROOM_COMMAND_TOPICS.exit, { locked: false });
    expect(result).toMatchObject({ accepted: true, state: { patch: { locked: false } } });
  });
});
