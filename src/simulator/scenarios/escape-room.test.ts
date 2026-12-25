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

  it("resets the exit, puzzle progress and room devices for the next team", async () => {
    const { devices, fire, command } = bindSimulatorScenario(createEscapeRoomScenario());
    const read = () => Object.values(ESCAPE_ROOM_DEVICE_KEYS).map(key => devices.getController(key)!.read());
    const initial = read();
    for (let i = 0; i < 4; i++) await fire(ESCAPE_ROOM_STIMULUS.solveNext);
    const completed = read();
    await fire(ESCAPE_ROOM_STIMULUS.solveNext);
    expect(read()).toEqual(completed);

    const send = async (key: keyof typeof ESCAPE_ROOM_COMMAND_TOPICS, params: Record<string, unknown>) => {
      const result = await command(ESCAPE_ROOM_DEVICE_KEYS[key], ESCAPE_ROOM_COMMAND_TOPICS[key], params);
      if (!result.accepted || !result.state?.patch) throw new Error("Expected an accepted room command");
      devices.getController(ESCAPE_ROOM_DEVICE_KEYS[key])!.update(result.state.patch);
      return result.state.patch;
    };
    expect(await send("exit", { locked: false })).toEqual({ locked: false });
    expect(await send("hint", { message: "Try the key" })).toMatchObject({ room: "Library", hintsSent: 1, hintId: 0 });
    expect(await send("fx", { scene: "victory" })).toMatchObject({ audio: "fanfare", lightPct: 100 });
    expect(await send("fx", {})).toMatchObject({ scene: "puzzle", smoke: false, lightPct: 62 });
    await send("intercom", { room: "Vault", tx: true });
    expect(await send("intercom", { tx: false })).toMatchObject({ tx: false, room: "Vault", transmissionsToday: 1 });
    await fire(ESCAPE_ROOM_STIMULUS.reset);
    expect(read()).toEqual(initial);
  });
});
