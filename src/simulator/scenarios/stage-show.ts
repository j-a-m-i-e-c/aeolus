import type { AnyDeviceDefinition, DeviceModelFactoryContext, SimulatedInboundCommand, SimulatedCommandOutcome, SimulatedState, SimulatedStateController, SimulatorScenario } from "../types.js";
export const STAGE_SHOW_SCENARIO_KEY="stage-show";
export const STAGE_SHOW_DEVICE_KEYS={dmx:"stage-dmx",fx:"stage-fx",safety:"stage-safety"} as const;
export const STAGE_SHOW_STATE_TOPICS={dmx:"switch/stage/dmx/state",fx:"switch/stage/fx/state",safety:"sensor/stage/safety"} as const;
export const STAGE_SHOW_COMMAND_TOPICS={dmx:"switch/stage/dmx/set",fx:"switch/stage/fx/set"} as const;
export const STAGE_SHOW_STIMULUS={trip:"stage/sim/safety-trip",resetSafety:"stage/sim/safety-reset",reset:"stage/sim/reset"} as const;
const INITIAL={dmx:{on:true,scene:"wash",master:72,universe:1,fixturesOnline:12,cueNumber:1,fromScene:"wash",transitioning:false,transitionMs:0,transitionStartedAt:0},fx:{active:false,effect:"none",haze:28,pulseMs:0,hitsToday:6,lastEffect:"none"},safety:{estop:false,fxLoopHealthy:true,doorClosed:true,pyroArmed:true,exclusionZoneClear:true,waterFxReady:true,state:"safe"}};

const DMX_FADE = "dmx-fade";
const FX_PULSE = "fx-pulse";
const FX_OFF = { active: false, effect: "none", pulseMs: 0 };

class Env {
  private controllers = new Map<string, SimulatedStateController>();
  private fxGeneration = 0;

  register(key: string, controller: SimulatedStateController) { this.controllers.set(key, controller); }
  get(key: string) { return this.controllers.get(key); }

  reset() {
    this.cancelCues();
    this.get(STAGE_SHOW_DEVICE_KEYS.dmx)?.update({ ...INITIAL.dmx }, { forcePublish: true });
    this.get(STAGE_SHOW_DEVICE_KEYS.fx)?.update({ ...INITIAL.fx }, { forcePublish: true });
    this.resetSafety();
  }

  trip() {
    this.get(STAGE_SHOW_DEVICE_KEYS.safety)?.update(
      { estop: true, fxLoopHealthy: false, pyroArmed: false, state: "tripped" }, { forcePublish: true },
    );
    this.stopFx();
  }

  resetSafety() {
    this.get(STAGE_SHOW_DEVICE_KEYS.safety)?.update({ ...INITIAL.safety }, { forcePublish: true });
  }

  setDmx(s: SimulatedStateController, scene: string, master: number, transitionMs: number) {
    const from = String(s.read().scene || "wash");
    const ms = Math.max(150, Math.min(4000, Math.round(transitionMs || 900)));
    s.update({
      on: master > 0, scene, master, fromScene: from, transitioning: true, transitionMs: ms,
      transitionStartedAt: Date.now(), cueNumber: Number(s.read().cueNumber ?? 0) + 1, fixturesOnline: 12,
    }, { forcePublish: true });
    return s.transition({
      group: DMX_FADE, durationMs: ms, steps: 1,
      frame: () => ({ transitioning: false, fromScene: scene, transitionMs: 0 }),
    });
  }

  safeFor(effect: string): { ok: boolean; reason?: string } {
    const s = this.get(STAGE_SHOW_DEVICE_KEYS.safety)?.read() || {};
    if (s.estop === true || s.fxLoopHealthy === false) return { ok: false, reason: "physical FX safety loop open" };
    if (effect === "pyro" && (s.pyroArmed !== true || s.exclusionZoneClear !== true)) {
      return { ok: false, reason: "pyro safety permissive unavailable" };
    }
    if (effect === "rain" && s.waterFxReady !== true) return { ok: false, reason: "water FX system not ready" };
    return { ok: true };
  }

  setFx(s: SimulatedStateController, effect: string, pulseMs: number, haze: number) {
    this.fxGeneration += 1;
    const nextHaze = Math.max(0, Math.min(100, haze));
    s.update({
      active: true, effect, pulseMs, haze: effect === "haze" ? Math.max(nextHaze, 55) : nextHaze,
      lastEffect: effect, hitsToday: Number(s.read().hitsToday ?? 0) + 1,
    }, { forcePublish: true });
    return s.transition({
      group: FX_PULSE, durationMs: Math.max(300, Math.min(7000, pulseMs || 1000)), steps: 1,
      frame: () => FX_OFF,
    });
  }

  stopFx() {
    // An explicit OFF has no running transition to guard a delayed fault.
    const generation = ++this.fxGeneration;
    const fx = this.get(STAGE_SHOW_DEVICE_KEYS.fx);
    fx?.cancelTransitions(FX_PULSE);
    fx?.update(FX_OFF, { forcePublish: true });
    return () => this.fxGeneration === generation;
  }

  cancelCues() {
    this.fxGeneration += 1;
    this.get(STAGE_SHOW_DEVICE_KEYS.dmx)?.cancelTransitions(DMX_FADE);
    this.get(STAGE_SHOW_DEVICE_KEYS.fx)?.cancelTransitions(FX_PULSE);
  }
}

function sensor(key:string,name:string,topic:string,initial:SimulatedState,e:Env):AnyDeviceDefinition{return{key,name,stateTopic:topic,initialState:initial,createModel:(ctx)=>{e.register(ctx.key,ctx.state);return{getState:()=>ctx.state.read()}}}}
function actuator(key:string,name:string,stateTopic:string,commandTopic:string,initial:SimulatedState,e:Env,handler:(ctx:DeviceModelFactoryContext,c:SimulatedInboundCommand)=>SimulatedCommandOutcome):AnyDeviceDefinition{return{key,name,stateTopic,commandTopic,initialState:initial,commandProfile:{acknowledgement:{supported:true},qos:1},createModel:(ctx)=>{e.register(ctx.key,ctx.state);return{getState:()=>ctx.state.read(),onCommand:(c)=>handler(ctx,c)}}}}

export function createStageShowScenario(): SimulatorScenario {
  const e = new Env();
  // The controllers publish the start and end of each cue. Returning the start
  // patch as well would replay it after a delayed ACK, even if the cue has ended.
  const dmx = actuator(
    STAGE_SHOW_DEVICE_KEYS.dmx, "DMX Show Controller", STAGE_SHOW_STATE_TOPICS.dmx,
    STAGE_SHOW_COMMAND_TOPICS.dmx, { ...INITIAL.dmx }, e, (ctx, c) => {
      const scene = String(c.params.scene || "wash");
      const master = Number(c.params.master ?? 72);
      const transitionMs = Number(c.params.transitionMs ?? 900);
      if (!["wash", "verse", "chorus", "red", "blackout", "blue", "gold", "uv"].includes(scene) || !Number.isFinite(master)) {
        return { accepted: false, error: "invalid DMX scene/master" };
      }
      const cycle = e.setDmx(ctx.state, scene, Math.max(0, Math.min(100, Math.round(master))), transitionMs);
      return { accepted: true, state: { isCurrent: () => !cycle.settled } };
    },
  );
  const fx = actuator(
    STAGE_SHOW_DEVICE_KEYS.fx, "Stage Multi-FX Rack", STAGE_SHOW_STATE_TOPICS.fx,
    STAGE_SHOW_COMMAND_TOPICS.fx, { ...INITIAL.fx }, e, (ctx, c) => {
      const active = c.params.active;
      if (typeof active !== "boolean") return { accepted: false, error: "FX requires boolean active" };
      if (!active) {
        const isCurrent = e.stopFx();
        return { accepted: true, state: { isCurrent } };
      }
      const effect = String(c.params.effect || "haze");
      if (!["haze", "strobe", "confetti", "pyro", "rain"].includes(effect)) {
        return { accepted: false, error: "unknown stage effect" };
      }
      const safe = e.safeFor(effect);
      if (!safe.ok) return { accepted: false, error: safe.reason };
      const pulseMs = Number(c.params.pulseMs || 1200);
      const haze = Number(c.params.haze ?? ctx.state.read().haze ?? 28);
      const cycle = e.setFx(ctx.state, effect, pulseMs, haze);
      return { accepted: true, state: { isCurrent: () => !cycle.settled } };
    },
  );
  return {
    key: STAGE_SHOW_SCENARIO_KEY,
    devices: [dmx, fx, sensor(STAGE_SHOW_DEVICE_KEYS.safety, "Stage Safety & Permissive Loop", STAGE_SHOW_STATE_TOPICS.safety, { ...INITIAL.safety }, e)],
    stimuli: {
      [STAGE_SHOW_STIMULUS.trip]: () => e.trip(),
      [STAGE_SHOW_STIMULUS.resetSafety]: () => e.resetSafety(),
      [STAGE_SHOW_STIMULUS.reset]: () => e.reset(),
    },
    dispose: () => e.cancelCues(),
  };
}
