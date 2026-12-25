import { describe, expect, it } from "vitest";
import { gameMasterAutomation as gameMasterManifest } from "../../demo/seed/tabs/escape-room/game-master.mjs";
import { puzzleProgressAutomation as puzzleProgressManifest } from "../../demo/seed/tabs/escape-room/puzzles.mjs";
import { roomFxAutomation as roomFxManifest } from "../../demo/seed/tabs/escape-room/room-fx.mjs";
import { emittedTopics } from "../__test-helpers__/seed-event-topics.js";
import { matchesTopicFilter } from "../mqtt/topic-filter.js";
import { RESERVED_EVENT_NAMESPACE } from "./automation-event-service.js";
import { withSeedProjectSource } from "../__test-helpers__/seed-project-source.js";

const gameMasterAutomation = withSeedProjectSource(gameMasterManifest);
const puzzleProgressAutomation = withSeedProjectSource(puzzleProgressManifest);
const roomFxAutomation = withSeedProjectSource(roomFxManifest);

const rules=[gameMasterAutomation,puzzleProgressAutomation,roomFxAutomation];
describe("Escape Room showcase",()=>{
  it("separates Game Master, physical puzzle progression and room systems",()=>expect(rules).toHaveLength(3));
  it("keeps physical participant actions on the puzzle system",()=>{expect(puzzleProgressAutomation.uiSource).toContain("DEMO SCENARIO");expect(gameMasterAutomation.uiSource).not.toContain("DEMO SCENARIO")});
  it("tracks four puzzles with attempts and solve times",()=>{expect(puzzleProgressAutomation.scriptSource).toContain('"p4"');expect(puzzleProgressAutomation.uiSource).toContain("ATTEMPTS");expect(puzzleProgressAutomation.uiSource).toMatch(/SOLVE|TIME/)});
  it("gives Game Master persistent hints and a room-targeted hold-to-talk intercom",()=>{expect(gameMasterAutomation.scriptSource).toContain("switch/escape/intercom/state");expect(gameMasterAutomation.uiSource).toContain("HOLD TO TALK");expect(gameMasterAutomation.uiSource).toContain("HINT")});
  it("makes room look requests command a visible physical room system",()=>{expect(roomFxAutomation.scriptSource).toContain("devices.action(");expect(roomFxAutomation.uiSource).toContain("ROOM SYSTEMS")});
  it("keeps UIs exposure independent",()=>{for(const r of rules)expect(r.uiSource).not.toContain("aeolus.devices")});

  // The look used to appear only as "ROOM LOOK REQUEST · TENSION" in the comms card,
  // which told an operator nothing about the room they were running.
  it("shows the room look on the depicted room, not in the comms card",()=>{
    expect(gameMasterAutomation.uiSource).not.toContain("ROOM LOOK REQUEST");
    for(const look of ["calm","puzzle","tension","victory"]){
      expect(gameMasterAutomation.uiSource,`no visual treatment for the ${look} look`).toContain(look);
    }
    expect(gameMasterAutomation.uiSource).toMatch(/APPLIED/);
    expect(gameMasterAutomation.uiSource).toMatch(/PENDING/);
  });

  // One automation asks; the other owns the hardware. Game Master may observe the
  // controller to know whether its request landed, but must never command it.
  it("lets Game Master observe the room controller without ever commanding it",()=>{
    expect(gameMasterAutomation.scriptSource).toContain('state.set("appliedLook"');
    expect(gameMasterAutomation.scriptSource).toContain("switch/escape/fx/state");
    expect(gameMasterAutomation.scriptSource).not.toContain("switch/escape/fx/set");
    // The request itself still travels as a domain event, not a direct call.
    expect(gameMasterAutomation.scriptSource).toContain('events.emit("escape/game/look-request"');
    expect(roomFxAutomation.triggerTopic).toBe("aeolus/events/+/escape/game/#");
  });

  // Game Master published its request and read the controller in the same execution,
  // which could only see the room as it was before Room Systems commanded it — and
  // nothing triggered Game Master again afterwards. A requested look therefore sat at
  // PENDING until an unrelated puzzle event happened to re-run the automation.
  it("re-runs Game Master from current physical puzzle and room Shared State",()=>{
    expect(roomFxAutomation.scriptSource).toContain('shared.set("escape-observed", "room"');
    expect(puzzleProgressAutomation.scriptSource).toContain('shared.set("escape-observed", "puzzles"');
    expect(gameMasterAutomation.triggerType).toBe("shared-state");
    expect(gameMasterAutomation.triggerTopic).toBe("escape-observed/#");
    expect(gameMasterAutomation.scriptSource).toContain('topic === "escape-observed/room"');
    expect(gameMasterAutomation.scriptSource).toContain('topic !== "escape-observed/puzzles"');
  });

  // A look the room could not reach has to be IN the value, because it is invisible in
  // telemetry: the room simply stayed where it was. Carried as a condition — the look
  // currently unreached — it stays legible for as long as it is true and costs nothing
  // when a retry fails the same way. Carried as a settle timestamp instead, every write
  // would differ, which is an event queue of depth one wearing a state value's clothes.
  it("describes the room as a condition, not as a stream of look attempts",()=>{
    const value=/shared\.set\("escape-observed", "room", \{([^}]*)\}/.exec(String(roomFxAutomation.scriptSource));
    expect(value,"Room Systems no longer writes the observed room").not.toBeNull();
    const fields=String(value?.[1]);
    expect(fields).toContain("unreached");
    expect(fields).not.toContain("Date.now()");
    expect(gameMasterAutomation.scriptSource).toContain("payload.unreached");
  });

  // Use the seed key for the publisher's single topic level. Game Master wakes
  // on Shared State, whose feedback check lives in showcase-shared-state.test.ts.
  it("routes look requests to Room Systems without routing any event back to its producer", () => {
    const routes = [];
    for (const sender of rules) {
      for (const event of emittedTopics(sender.scriptSource)) {
        const topic = `${RESERVED_EVENT_NAMESPACE}/${sender.key}/${event}`;
        for (const receiver of rules) {
          if ("triggerType" in receiver && receiver.triggerType !== "mqtt") continue;
          if (matchesTopicFilter(receiver.triggerTopic, topic)) {
            routes.push({ from: sender.key, to: receiver.key, event });
          }
        }
      }
    }
    expect(routes).toContainEqual({
      from: gameMasterAutomation.key, to: roomFxAutomation.key, event: "escape/game/look-request",
    });
    expect(routes.filter(route => route.from === route.to)).toEqual([]);
  });

  // showcase-cleanup §8.1 — the game waits in READY. Behaviour is covered in
  // escape-room-session.test.ts; this pins the wiring the pane and the seed depend on.
  it("waits in READY until an operator starts the game",()=>{
    const script=String(gameMasterAutomation.scriptSource);
    for(const state of ["ready","running","paused","completed","expired"]){
      expect(script,`no ${state} session state`).toContain(`"${state}"`);
    }
    // The clock cannot be started by initialising, only by the action.
    expect(script).toContain('state.set("timerStartedAt", 0)');
    expect(gameMasterAutomation.demoAccess?.fireEvents).toContain("start-game");
    expect(gameMasterAutomation.uiSource).toContain("START GAME");
    expect(gameMasterAutomation.uiSource).toContain("START NEW GAME");
  });

  // §8.2 — a start establishes a known room, and does it through each owner's own path
  // rather than by reaching into another automation's state.
  it("resets the room on start without touching another automation's state",()=>{
    const script=String(gameMasterAutomation.scriptSource);
    expect(script).toContain('events.emit("escape/sim/reset"');
    expect(script).toContain('events.emit("escape/game/look-request"');
    // The puzzle network is still owned by Puzzle Progress: Game Master neither reads
    // its sensor nor writes its projection.
    expect(script).not.toContain("sensor/escape/puzzles");
  });

  // §8.3 — the browser no longer decides how much time is left. It used to pass the
  // remaining seconds back with every session action, which on the public demo made a
  // visitor-supplied number authoritative over the session clock.
  it("keeps the session clock out of the browser's hands",()=>{
    expect(gameMasterAutomation.scriptSource).not.toContain("payload.remaining");
    expect(gameMasterAutomation.uiSource).not.toMatch(/fire\(\s*event\s*,\s*\{\s*remaining/);
  });

  it("treats puzzle reset as a reset, never as a fictional puzzle zero solve",()=>{
    const script=String(puzzleProgressAutomation.scriptSource);
    expect(script).not.toContain('state.set("previousSolved", -1)');
    expect(script).toContain('progress.solved > previous');
    expect(script).toContain('progress.solved < previous');
    expect(script).toContain('state.set("publishedInitial", true)');
    expect(script).toContain("Puzzle network reset to start state");
  });

  it("keeps the physical room controller owned by Room Systems alone",()=>{
    expect(roomFxAutomation.scriptSource).toContain('devices.action(fx.id, "command"');
    expect(roomFxAutomation.scriptSource).toContain("switch/escape/fx/state");
    expect(puzzleProgressAutomation.scriptSource).not.toContain("switch/escape/fx");
  });
});
