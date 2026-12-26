import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Logger } from "pino";
import { SimulatorCommandRouter } from "../command-router.js";
import { SimulatorDeviceRegistry } from "../device-registry.js";
import { FaultController } from "../fault-controller.js";
import type { ScenarioStimulusContext, SimulatedInboundCommand } from "../types.js";
import {
  AGRICULTURE_COMMAND_TOPICS,
  AGRICULTURE_DEVICE_KEYS,
  AGRICULTURE_STATE_TOPICS,
  AGRICULTURE_STIMULUS,
  createAgricultureScenario,
} from "./agriculture.js";

function logger(): Logger {
  const noop = (): void => undefined;
  return { info: noop, warn: noop, error: noop, debug: noop } as unknown as Logger;
}

function setup(maxDelayMs = 0) {
  const published: Array<{ topic: string; payload: string }> = [];
  const registry = new SimulatorDeviceRegistry({
    publish: (topic, payload) => published.push({ topic, payload }),
    logger: logger(),
    maxDelayMs,
  });
  const faults = new FaultController({ maxDelayMs: 0, logger: logger() });
  const scenario = createAgricultureScenario();
  for (const definition of scenario.devices) registry.register(definition);

  const fire = async (name: string): Promise<void> => {
    const ctx: ScenarioStimulusContext = {
      stimulus: {
        name,
        payload: {},
        meta: { eventId: "event-1", timestamp: 1, source: { kind: "automation" } },
        receivedAt: 1,
      },
      devices: registry,
      faults,
      logger: logger(),
    };
    await scenario.stimuli[name](ctx);
  };

  const last = (topic: string): Record<string, unknown> | undefined => {
    const entries = published.filter((entry) => entry.topic === topic);
    return entries.length > 0 ? JSON.parse(entries.at(-1)!.payload) as Record<string, unknown> : undefined;
  };

  const command = (topic: string, params: Record<string, unknown>): SimulatedInboundCommand => ({
    topic,
    params,
    rawPayload: params,
    receivedAt: 1,
  });

  const router = new SimulatorCommandRouter({ registry, faults, logger: logger(), maxDelayMs, publish: () => undefined });
  const dispatch = (topic: string, params: Record<string, unknown>) => router.handleCommand(topic, Buffer.from(JSON.stringify(params)));
  return { registry, scenario, fire, last, command, dispatch, published };
}

describe("agriculture simulator scenario", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });
  it("registers all six command-capable Farm actuators", () => {
    const { registry, scenario } = setup();
    expect(registry.getByCommandTopic(AGRICULTURE_COMMAND_TOPICS.pump)?.definition.key).toBe(AGRICULTURE_DEVICE_KEYS.pump);
    expect(registry.getByCommandTopic(AGRICULTURE_COMMAND_TOPICS.shedFill)?.definition.key).toBe(AGRICULTURE_DEVICE_KEYS.shedFill);
    expect(registry.getByCommandTopic(AGRICULTURE_COMMAND_TOPICS.houseFill)?.definition.key).toBe(AGRICULTURE_DEVICE_KEYS.houseFill);
    expect(registry.getByCommandTopic(AGRICULTURE_COMMAND_TOPICS.recall)?.definition.key).toBe(AGRICULTURE_DEVICE_KEYS.recall);
    expect(registry.getByCommandTopic(AGRICULTURE_COMMAND_TOPICS.troughRefill)?.definition.key).toBe(AGRICULTURE_DEVICE_KEYS.troughRefill);
    expect(registry.getByCommandTopic(AGRICULTURE_COMMAND_TOPICS.chargerBank)?.definition.key).toBe(AGRICULTURE_DEVICE_KEYS.chargerBank);
    expect(scenario.devices.filter((device) => device.commandProfile?.acknowledgement.supported)).toHaveLength(6);
  });

  it("models a bounded dam batch with a totalizer and a physical failsafe stop", async () => {
    const { registry, command, last } = setup();
    const pump = registry.get(AGRICULTURE_DEVICE_KEYS.pump)!;
    const outcome = await pump.model.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.pump, { on: true, litres: 500 }));
    expect(outcome).toMatchObject({ accepted: true, state: { patch: { on: true, running: true } } });
    expect(last(AGRICULTURE_STATE_TOPICS.flow)).toMatchObject({ litresPerMinute: 120, batchActive: true, batchTargetLitres: 500, batchTransferredLitres: 0 });
    expect(last(AGRICULTURE_STATE_TOPICS.battery)).toMatchObject({ pumpKw: 1.05, loadKw: 1.77 });

    await vi.advanceTimersByTimeAsync(1800);
    expect(last(AGRICULTURE_STATE_TOPICS.header)).toMatchObject({ value: 75, litres: 3750 });
    expect(last(AGRICULTURE_STATE_TOPICS.dam)).toMatchObject({ litres: 48700 });
    expect(last(AGRICULTURE_STATE_TOPICS.flow)).toMatchObject({ batchTransferredLitres: 500, batchActive: true });

    // The automation normally issues OFF when its totalizer delta reaches the
    // target. The simulator has a bounded physical failsafe so a broken control
    // path can never leave the demo pump animation running forever.
    await vi.advanceTimersByTimeAsync(1000);
    expect(last(AGRICULTURE_STATE_TOPICS.flow)).toMatchObject({ litresPerMinute: 0, batchActive: false, batchTransferredLitres: 500 });
    expect(last(AGRICULTURE_STATE_TOPICS.pump)).toMatchObject({ on: false, running: false });
    expect(last(AGRICULTURE_STATE_TOPICS.battery)).toMatchObject({ pumpKw: 0, loadKw: 0.72 });
  });

  it("preserves the partial transfer and charger load when the pump stops early", async () => {
    const { registry, command, last } = setup();
    const pump = registry.get(AGRICULTURE_DEVICE_KEYS.pump)!.model;
    const charger = registry.get(AGRICULTURE_DEVICE_KEYS.chargerBank)!.model;
    const topics = AGRICULTURE_STATE_TOPICS;
    await charger.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.chargerBank, { on: true }));
    await pump.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.pump, { on: true }));
    expect(last(topics.battery)).toMatchObject({ chargerKw: 0.45, pumpKw: 1.05, loadKw: 2.22 });
    vi.advanceTimersByTime(320);
    await pump.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.pump, { on: false }));
    vi.advanceTimersByTime(5000);
    expect(last(topics.flow)).toMatchObject({
      batchActive: false, batchTargetLitres: 500, batchTransferredLitres: 125, totalLitres: 18545,
    });
    expect(last(topics.dam)).toMatchObject({ litres: 49075 });
    expect(last(topics.header)).toMatchObject({ litres: 3375 });
    expect(last(topics.battery)).toMatchObject({ pumpKw: 0, loadKw: 1.17 });
    const off = await charger.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.chargerBank, { on: false }));
    expect(off).toMatchObject({ accepted: true, state: { patch: { on: false, watts: 0 } } });
    expect(last(topics.battery)).toMatchObject({ chargerOn: false, loadKw: 0.72 });
  });

  it("does not count water twice when a full header is asked for another batch", async () => {
    const { registry, command, last } = setup();
    const pump = registry.get(AGRICULTURE_DEVICE_KEYS.pump)!.model;
    const start = () => pump.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.pump, { on: true, litres: 3000 }));
    await start();
    vi.advanceTimersByTime(3400);
    expect(last(AGRICULTURE_STATE_TOPICS.header)).toMatchObject({ value: 100, litres: 5000 });
    expect(last(AGRICULTURE_STATE_TOPICS.flow)).toMatchObject({ batchTransferredLitres: 1750 });
    await start();
    vi.advanceTimersByTime(5000);
    expect(last(AGRICULTURE_STATE_TOPICS.flow)).toMatchObject({
      batchActive: false, litresPerMinute: 0, totalLitres: 20170,
    });
    expect(last(AGRICULTURE_STATE_TOPICS.dam)).toMatchObject({ litres: 47450 });
  });

  it("does not count idle stops or an empty dam as transferred water", async () => {
    const { registry, command, last } = setup();
    const keys = AGRICULTURE_DEVICE_KEYS;
    const send = (on: boolean) => registry.get(keys.pump)!.model.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.pump, { on }));
    const initialHeader = registry.getController(keys.header)!.read();
    registry.getController(keys.dam)!.update({ value: 0, litres: 0 });
    await send(false);
    expect(last(AGRICULTURE_STATE_TOPICS.flow)).toMatchObject({
      batchActive: false, batchTargetLitres: 0, batchTransferredLitres: 0,
    });
    expect(await send(true)).toMatchObject({ accepted: true, state: { patch: { on: false, running: false } } });
    vi.advanceTimersByTime(5000);
    expect(registry.getController(keys.battery)!.read().pumpKw).toBe(0);
    expect(registry.getController(keys.header)!.read()).toEqual(initialHeader);
    expect(registry.getController(keys.flow)!.read()).toMatchObject({
      batchActive: false, litresPerMinute: 0, totalLitres: 18420, batchTransferredLitres: 0,
    });
  });

  it("caps a new totalizer's first batch at the water remaining in the dam", async () => {
    const { registry, command, last } = setup();
    const keys = AGRICULTURE_DEVICE_KEYS;
    registry.getController(keys.dam)!.update({ value: 0.5, litres: 300 });
    registry.getController(keys.header)!.update({ value: 0, litres: 0 });
    registry.getController(keys.flow)!.update({ totalLitres: 0 });
    await registry.get(keys.pump)!.model.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.pump, { on: true, litres: 500 }));
    expect(last(AGRICULTURE_STATE_TOPICS.flow)).toMatchObject({ batchActive: true, batchTargetLitres: 300 });

    vi.advanceTimersByTime(5000);
    expect(last(AGRICULTURE_STATE_TOPICS.dam)).toMatchObject({ litres: 0, value: 0 });
    expect(last(AGRICULTURE_STATE_TOPICS.header)).toMatchObject({ litres: 300, value: 6 });
    expect(last(AGRICULTURE_STATE_TOPICS.flow)).toMatchObject({
      totalLitres: 300, batchTransferredLitres: 300, batchActive: false,
    });
  });

  it("keeps totalizer and measured tank volumes equal for uneven batch steps", async () => {
    const { registry, command, last } = setup();
    const pump = registry.get(AGRICULTURE_DEVICE_KEYS.pump)!.model;
    await pump.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.pump, { on: true, litres: 501 }));
    for (const interval of [320, 420, 420, 420]) {
      vi.advanceTimersByTime(interval);
      const delivered = Number(last(AGRICULTURE_STATE_TOPICS.flow)!.batchTransferredLitres);
      expect(last(AGRICULTURE_STATE_TOPICS.flow)).toMatchObject({ totalLitres: 18420 + delivered });
      expect(last(AGRICULTURE_STATE_TOPICS.dam)).toMatchObject({ litres: 49200 - delivered });
      expect(last(AGRICULTURE_STATE_TOPICS.header)).toMatchObject({ litres: 3250 + delivered });
    }
    expect(last(AGRICULTURE_STATE_TOPICS.flow)).toMatchObject({ batchTransferredLitres: 501 });
  });

  it("applies the shared reserve at delivery even if a valve opens before the header drops", async () => {
    const { registry, command, fire } = setup(5000);
    const keys = AGRICULTURE_DEVICE_KEYS;
    const read = (key: string) => registry.getController(key)!.read();
    await registry.get(keys.houseFill)!.model.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.houseFill, { on: true }));
    await registry.get(keys.shedFill)!.model.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.shedFill, { on: true }));
    vi.advanceTimersByTime(500);
    await fire(AGRICULTURE_STIMULUS.headerLow);
    vi.advanceTimersByTime(399);
    expect(read(keys.header).litres).toBe(1250);
    expect(read(keys.house).litres).toBe(2560);
    vi.advanceTimersByTime(1);
    expect(read(keys.header).litres).toBe(1000);
    expect(read(keys.house).litres).toBe(2810);
    expect(read(keys.shed).litres).toBe(5760);
    vi.advanceTimersByTime(300);
    expect(read(keys.houseFill).on).toBe(false);
    expect(read(keys.shedFill).on).toBe(false);
  });

  it("supersedes a valve's previous delivery and close when its target changes", async () => {
    const { registry, dispatch } = setup(5000);
    const keys = AGRICULTURE_DEVICE_KEYS;
    const valve = registry.get(keys.houseFill)!;
    const fill = (targetPct: number) => dispatch(AGRICULTURE_COMMAND_TOPICS.houseFill, { on: true, targetPct });
    const tank = registry.getController(keys.house)!;
    await fill(100);
    vi.advanceTimersByTime(500);
    await fill(75);
    vi.advanceTimersByTime(899);
    expect(valve.controller.read().on).toBe(true);
    expect(tank.read().litres).toBe(2560);
    vi.advanceTimersByTime(1);
    expect(tank.read().litres).toBe(3000);
    vi.advanceTimersByTime(300);
    expect(valve.controller.read().on).toBe(false);
    expect(registry.getController(keys.header)!.read().litres).toBe(2810);
  });

  it("cancels both pending fills and the pump on water reset without closing the next valve early", async () => {
    const { registry, dispatch, fire } = setup(5000);
    const keys = AGRICULTURE_DEVICE_KEYS;
    const read = (key: string) => registry.getController(key)!.read();
    const fill = (targetPct: number) => dispatch(AGRICULTURE_COMMAND_TOPICS.houseFill, { on: true, targetPct });
    await fill(95);
    await dispatch(AGRICULTURE_COMMAND_TOPICS.shedFill, { on: true });
    await dispatch(AGRICULTURE_COMMAND_TOPICS.pump, { on: true });
    vi.advanceTimersByTime(500);
    await fire(AGRICULTURE_STIMULUS.waterReset);
    await fill(75);
    vi.advanceTimersByTime(750);
    expect(read(keys.houseFill).on).toBe(true);
    expect(read(keys.house).litres).toBe(2560);
    expect(read(keys.header).litres).toBe(3250);
    vi.advanceTimersByTime(5000);
    expect(read(keys.house).litres).toBe(3000);
    expect(read(keys.shed).litres).toBe(5760);
    expect(read(keys.header).litres).toBe(2810);
    expect(read(keys.flow)).toMatchObject({ totalLitres: 18420, batchActive: false });
    expect(read(keys.pump)).toMatchObject({ on: false, running: false });
    expect(read(keys.houseFill).on).toBe(false);
  });

  it("uses each zone's default fill level and cannot fill from an empty header", async () => {
    const { registry, command, last } = setup(5000);
    const keys = AGRICULTURE_DEVICE_KEYS;
    const fill = (zone: "houseFill" | "shedFill") => registry.get(keys[zone])!.model.onCommand!(
      command(AGRICULTURE_COMMAND_TOPICS[zone], { on: true }),
    );
    await fill("houseFill");
    vi.advanceTimersByTime(1200);
    await fill("shedFill");
    vi.advanceTimersByTime(1200);
    expect(last(AGRICULTURE_STATE_TOPICS.house)).toMatchObject({ value: 75, litres: 3000 });
    expect(last(AGRICULTURE_STATE_TOPICS.shed)).toMatchObject({ value: 80, litres: 6400 });
    expect(last(AGRICULTURE_STATE_TOPICS.header)).toMatchObject({ litres: 2170 });

    registry.getController(keys.header)!.update({ value: 0, litres: 0 });
    registry.getController(keys.house)!.update({ value: 0, litres: 0 });
    await fill("houseFill");
    vi.advanceTimersByTime(1200);
    expect(registry.getController(keys.house)!.read()).toMatchObject({ value: 0, litres: 0 });
    expect(registry.getController(keys.header)!.read()).toMatchObject({ value: 0, litres: 0 });
  });

  it("retains the header reserve even if a downstream fill is requested again", async () => {
    const { registry, command, last } = setup(5000);
    const fill = registry.get(AGRICULTURE_DEVICE_KEYS.shedFill)!.model;
    const fillToFull = () => fill.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.shedFill, { on: true, targetPct: 100 }));
    const house = registry.get(AGRICULTURE_DEVICE_KEYS.houseFill)!.model;
    await house.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.houseFill, { on: true, targetPct: 100 }));
    vi.advanceTimersByTime(1200);
    await fillToFull();
    vi.advanceTimersByTime(1200);
    await fillToFull();
    vi.advanceTimersByTime(1200);
    expect(last(AGRICULTURE_STATE_TOPICS.header)).toMatchObject({ litres: 1000 });
    expect(last(AGRICULTURE_STATE_TOPICS.shed)).toMatchObject({ litres: 6570 });
  });

  it("makes house and shed tanks physically refill from header storage", async () => {
    const { registry, command, fire, last } = setup(5000);
    await fire(AGRICULTURE_STIMULUS.propertyDemand);
    expect(last(AGRICULTURE_STATE_TOPICS.house)).toMatchObject({ value: 50 });
    expect(last(AGRICULTURE_STATE_TOPICS.shed)).toMatchObject({ value: 60 });

    const houseFill = registry.get(AGRICULTURE_DEVICE_KEYS.houseFill)!;
    await houseFill.model.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.houseFill, { on: true, targetPct: 75 }));
    vi.advanceTimersByTime(1200);
    expect(last(AGRICULTURE_STATE_TOPICS.house)).toMatchObject({ value: 75, litres: 3000 });
    expect(last(AGRICULTURE_STATE_TOPICS.header)).toMatchObject({ value: 45, litres: 2250 });

    const shedFill = registry.get(AGRICULTURE_DEVICE_KEYS.shedFill)!;
    await shedFill.model.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.shedFill, { on: true, targetPct: 75 }));
    vi.advanceTimersByTime(1200);
    expect(last(AGRICULTURE_STATE_TOPICS.shed)).toMatchObject({ value: 75, litres: 6000 });
    expect(last(AGRICULTURE_STATE_TOPICS.header)).toMatchObject({ value: 21, litres: 1050 });
  });

  it.each([false, true])("keeps a new breach visible after an old rotation deadline (reset=%s)", async reset => {
    const { fire, last, published } = setup(5000);
    await fire(AGRICULTURE_STIMULUS.moveHerd);
    vi.advanceTimersByTime(1000);
    if (reset) await fire(AGRICULTURE_STIMULUS.livestockReset);
    await fire(AGRICULTURE_STIMULUS.boundaryBreach);
    const breach = last(AGRICULTURE_STATE_TOPICS.collars);
    expect(breach).toMatchObject({
      movement: "boundary-breach", strays: 2, paddock: reset ? "A" : "B", breachSector: reset ? "west" : "east",
    });
    const reports = published.length;
    vi.advanceTimersByTime(2200);
    expect(last(AGRICULTURE_STATE_TOPICS.collars)).toEqual(breach);
    expect(published).toHaveLength(reports);
  });

  it("gives a replacement herd rotation its full duration", async () => {
    const { fire, last } = setup(5000);
    await fire(AGRICULTURE_STIMULUS.moveHerd);
    vi.advanceTimersByTime(1000);
    await fire(AGRICULTURE_STIMULUS.moveHerd);
    vi.advanceTimersByTime(2199);
    expect(last(AGRICULTURE_STATE_TOPICS.collars)).toMatchObject({ paddock: "A", movement: "rotating" });
    vi.advanceTimersByTime(1);
    expect(last(AGRICULTURE_STATE_TOPICS.collars)).toMatchObject({ paddock: "A", movement: "grazing" });
  });

  it.each(["reset", "dispose"])("cancels a pending rotation on %s", async action => {
    const { scenario, fire } = setup(5000);
    await fire(AGRICULTURE_STIMULUS.moveHerd);
    expect(vi.getTimerCount()).toBe(1);
    if (action === "reset") await fire(AGRICULTURE_STIMULUS.livestockReset);
    else await scenario.dispose?.();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not interrupt a recall with a previous rotation's grazing report", async () => {
    const { registry, command, fire, last } = setup(5000);
    await fire(AGRICULTURE_STIMULUS.moveHerd);
    const recall = registry.get(AGRICULTURE_DEVICE_KEYS.recall)!.model;
    await recall.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.recall, { active: true }));
    vi.advanceTimersByTime(2200);
    expect(last(AGRICULTURE_STATE_TOPICS.collars)).toMatchObject({ paddock: "B", movement: "returning" });
    vi.advanceTimersByTime(3800);
    expect(last(AGRICULTURE_STATE_TOPICS.collars)).toMatchObject({ paddock: "B", movement: "grazing" });
  });

  it.each([1650, 3499, 5999])("protects a new breach %i ms into a previous recall", async elapsed => {
    const { fire, dispatch, last, published } = setup(5000);
    await fire(AGRICULTURE_STIMULUS.boundaryBreach);
    await dispatch(AGRICULTURE_COMMAND_TOPICS.recall, { active: true });
    vi.advanceTimersByTime(elapsed);
    await fire(AGRICULTURE_STIMULUS.boundaryBreach);
    const breach = last(AGRICULTURE_STATE_TOPICS.collars);
    expect(breach).toMatchObject({ movement: "boundary-breach", strays: 2, breachSector: "west" });
    const afterBreach = published.length;
    vi.advanceTimersByTime(5999 - elapsed);
    expect(last(AGRICULTURE_STATE_TOPICS.dogs)).toMatchObject({ working: true });
    vi.advanceTimersByTime(1);
    expect(last(AGRICULTURE_STATE_TOPICS.dogs)).toMatchObject({ working: false });
    expect(last(AGRICULTURE_STATE_TOPICS.collars)).toEqual(breach);
    expect(published.slice(afterBreach).filter(p => p.topic === AGRICULTURE_STATE_TOPICS.collars)).toEqual([]);
  });

  it("keeps a later paddock rotation independent of the original recall", async () => {
    const { fire, dispatch, last } = setup(5000);
    await fire(AGRICULTURE_STIMULUS.boundaryBreach);
    await dispatch(AGRICULTURE_COMMAND_TOPICS.recall, { active: true });
    vi.advanceTimersByTime(1650);
    await fire(AGRICULTURE_STIMULUS.moveHerd);
    expect(last(AGRICULTURE_STATE_TOPICS.recall)).toMatchObject({ active: false });
    vi.advanceTimersByTime(2199);
    expect(last(AGRICULTURE_STATE_TOPICS.collars)).toMatchObject({ paddock: "B", movement: "rotating", strayPositions: [] });
    vi.advanceTimersByTime(1);
    expect(last(AGRICULTURE_STATE_TOPICS.collars)).toMatchObject({ paddock: "B", movement: "grazing" });
  });

  it("keeps the replacement recall asserted through its own containment and cutoff", async () => {
    const { fire, dispatch, last, published } = setup(5000);
    const recall = () => dispatch(AGRICULTURE_COMMAND_TOPICS.recall, { active: true });
    const reports = () => published.filter(p => p.topic === AGRICULTURE_STATE_TOPICS.recall).map(p => JSON.parse(p.payload));
    await fire(AGRICULTURE_STIMULUS.boundaryBreach);
    await recall();
    vi.advanceTimersByTime(2500);
    await recall();
    vi.advanceTimersByTime(3499);
    expect(last(AGRICULTURE_STATE_TOPICS.collars)).toMatchObject({ movement: "returning", strays: 2 });
    vi.advanceTimersByTime(1);
    expect(last(AGRICULTURE_STATE_TOPICS.collars)).toMatchObject({ movement: "contained", strays: 0 });
    vi.advanceTimersByTime(299);
    expect(reports()).toEqual([{ active: true }]);
    vi.advanceTimersByTime(1);
    expect(reports()).toEqual([{ active: true }, { active: false }]);
  });

  it("rotates back to A and never invents strays on a precautionary recall", async () => {
    const { registry, command, fire, published, last } = setup();
    await fire(AGRICULTURE_STIMULUS.moveHerd);
    expect(last(AGRICULTURE_STATE_TOPICS.collars)).toMatchObject({ paddock: "B" });
    await fire(AGRICULTURE_STIMULUS.moveHerd);
    const recall = registry.get(AGRICULTURE_DEVICE_KEYS.recall)!.model;
    await recall.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.recall, { active: true }));
    vi.advanceTimersByTime(8000);
    const collars = published.filter((message) => message.topic === AGRICULTURE_STATE_TOPICS.collars);
    for (const reading of collars) {
      expect(JSON.parse(reading.payload)).toMatchObject({ strays: 0, breachSector: null, strayPositions: [] });
    }
    expect(last(AGRICULTURE_STATE_TOPICS.collars)).toMatchObject({ paddock: "A", movement: "grazing" });
    expect(last(AGRICULTURE_STATE_TOPICS.dogs)).toMatchObject({ working: false, deployed: 0 });
  });

  it("recall changes collar telemetry instead of letting the automation fake containment", async () => {
    const { registry, command, fire, last } = setup();
    await fire(AGRICULTURE_STIMULUS.boundaryBreach);
    // Herd is in Paddock A, the western half, so the animals leave through the western
    // boundary — see the dedicated breach-side test below.
    expect(last(AGRICULTURE_STATE_TOPICS.collars)).toMatchObject({ strays: 2, breachSector: "west" });

    const recall = registry.get(AGRICULTURE_DEVICE_KEYS.recall)!;
    const outcome = await recall.model.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.recall, { active: true }));
    expect(outcome).toMatchObject({ accepted: true });
    // Containment now arrives partway through the pack's deployment rather than
    // synchronously, because the animals have to be driven back before the collars can
    // report them inside.
    await vi.advanceTimersByTimeAsync(8000);
    expect(last(AGRICULTURE_STATE_TOPICS.collars)).toMatchObject({ strays: 0, paddock: "A", movement: "grazing" });
  });

  it("breaches the boundary beside the paddock the herd is actually in", async () => {
    // showcase-cleanup §5.1. The sector was hard-coded east, so with the herd in A the
    // strays appeared clear across the property and the dogs were sent to the wrong
    // fence to fetch them.
    const { fire, last } = setup();

    await fire(AGRICULTURE_STIMULUS.boundaryBreach);
    expect(last(AGRICULTURE_STATE_TOPICS.collars)).toMatchObject({ paddock: "A", breachSector: "west" });

    await fire(AGRICULTURE_STIMULUS.livestockReset);
    await fire(AGRICULTURE_STIMULUS.moveHerd);
    await fire(AGRICULTURE_STIMULUS.boundaryBreach);
    expect(last(AGRICULTURE_STATE_TOPICS.collars)).toMatchObject({ paddock: "B", breachSector: "east" });
  });

  it("reports where each stray is, rather than leaving the pane to invent it", async () => {
    // showcase-cleanup §5.3. Stray positions arrive as GPS on the same collar network
    // the dogs use, so a consumer projects them instead of animating them.
    const { fire, last } = setup();

    await fire(AGRICULTURE_STIMULUS.boundaryBreach);
    const breached = last(AGRICULTURE_STATE_TOPICS.collars)!;
    const positions = breached.strayPositions as Array<{ id: string; lat: number; lon: number; outside: boolean }>;

    expect(positions).toHaveLength(breached.strays as number);
    for (const stray of positions) {
      expect(stray.outside).toBe(true);
      expect(typeof stray.lat).toBe("number");
      expect(typeof stray.lon).toBe("number");
    }
    // Two animals at distinct real positions, not one position drawn twice.
    expect(new Set(positions.map((stray) => stray.lon + "," + stray.lat)).size).toBe(positions.length);
  });

  it("stops calling a stray outside once the dogs have pushed it back through the fence", async () => {
    // `outside` is a geometric claim, not a synonym for "still a stray". The breach point
    // sits on the fence line and the drive interpolates from there to the paddock centre,
    // so every driven position is already inside. This used to publish `outside: true` for
    // the whole drive, which meant the final frame described an animal standing in the
    // middle of the paddock as being beyond the boundary — and the pane drew a boundary
    // alarm ring around it there.
    //
    // They stay strays throughout: the count and the positions keep reporting them until
    // containment is earned. Only the boundary claim changes.
    const { registry, command, fire, published } = setup();

    await fire(AGRICULTURE_STIMULUS.boundaryBreach);
    const recall = registry.get(AGRICULTURE_DEVICE_KEYS.recall)!;
    await recall.model.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.recall, { active: true }));
    await vi.advanceTimersByTimeAsync(8000);

    const collarFrames = published
      .filter((entry) => entry.topic === AGRICULTURE_STATE_TOPICS.collars)
      .map((entry) => JSON.parse(entry.payload) as {
        strays: number;
        strayPositions?: Array<{ id: string; lat: number; lon: number; outside: boolean }>;
      })
      .filter((frame) => (frame.strayPositions?.length ?? 0) > 0);

    expect(collarFrames.length).toBeGreaterThan(1);

    // Where the animals were when they were genuinely out, taken from the breach frame
    // rather than restated here, so the assertion cannot drift from the fixture.
    const atBreach = new Set(
      collarFrames[0].strayPositions!.map((stray) => stray.lon + "," + stray.lat),
    );
    expect(collarFrames[0].strayPositions!.every((stray) => stray.outside)).toBe(true);

    // The rule, stated geometrically: an animal that has been moved off the fence line is
    // inside, so it may not be reported as outside. Frames still carrying the breach
    // positions — the movement publish that precedes the first driven positions — are
    // legitimately still outside.
    let movedFrames = 0;
    for (const frame of collarFrames) {
      for (const stray of frame.strayPositions!) {
        if (atBreach.has(stray.lon + "," + stray.lat)) continue;
        movedFrames += 1;
        expect(stray.outside, "an animal driven off the fence line is not outside").toBe(false);
      }
      // Still strays throughout, which is the fact the recall waits on.
      expect(frame.strays).toBeGreaterThan(0);
    }
    expect(movedFrames, "the drive should report positions away from the breach").toBeGreaterThan(0);

    // And the specific frame that prompted this: the animals reaching the paddock centre.
    const finalPositions = collarFrames.at(-1)!.strayPositions!;
    expect(finalPositions.some((stray) => stray.outside)).toBe(false);
  });

  it("returns strays to the paddock the herd is actually in, not always Paddock A", async () => {
    const { registry, command, fire, last } = setup();

    await fire(AGRICULTURE_STIMULUS.moveHerd);
    expect(last(AGRICULTURE_STATE_TOPICS.collars)).toMatchObject({ paddock: "B" });

    await fire(AGRICULTURE_STIMULUS.boundaryBreach);
    expect(last(AGRICULTURE_STATE_TOPICS.collars)).toMatchObject({ strays: 2, paddock: "B" });

    const recall = registry.get(AGRICULTURE_DEVICE_KEYS.recall)!;
    await recall.model.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.recall, { active: true }));
    await vi.advanceTimersByTimeAsync(8000);

    // Containment must return the strays to Paddock B. Recall previously named
    // Paddock A in its own state patch, teleporting the whole herd across the
    // property whenever it had rotated away from A.
    expect(last(AGRICULTURE_STATE_TOPICS.collars)).toMatchObject({
      strays: 0,
      paddock: "B",
      movement: "grazing",
    });
  });

  it("only reports containment after the dogs have driven the animals back", async () => {
    // showcase-cleanup §5.2, and the whole point of the recall rework. Containment used
    // to land at about 1.4s while the pack was still running out to the strays, which
    // made the dogs decoration and broke the physical story: the herd was home before
    // anything had reached it.
    const { registry, command, fire, published } = setup();

    await fire(AGRICULTURE_STIMULUS.boundaryBreach);
    const recall = registry.get(AGRICULTURE_DEVICE_KEYS.recall)!;
    await recall.model.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.recall, { active: true }));
    await vi.advanceTimersByTimeAsync(8000);

    // Walk the interleaved publish log once: the frame that reports containment must
    // come after a frame in which the dogs were driving.
    let sawDriving = false;
    let containedAfterDriving: boolean | undefined;
    let strayMovement = 0;
    let lastStrayLon: number | undefined;

    for (const entry of published) {
      if (entry.topic === AGRICULTURE_STATE_TOPICS.dogs) {
        const dogs = (JSON.parse(entry.payload) as { dogs: Array<{ activity: string }> }).dogs;
        if (dogs.some((dog) => dog.activity === "driving")) sawDriving = true;
      }
      if (entry.topic === AGRICULTURE_STATE_TOPICS.collars) {
        const collars = JSON.parse(entry.payload) as {
          strays: number;
          strayPositions?: Array<{ lon: number }>;
        };
        const lon = collars.strayPositions?.[0]?.lon;
        if (lon !== undefined) {
          if (lastStrayLon !== undefined && lon !== lastStrayLon) strayMovement += 1;
          lastStrayLon = lon;
        }
        if (collars.strays === 0 && containedAfterDriving === undefined) {
          containedAfterDriving = sawDriving;
        }
      }
    }

    expect(containedAfterDriving, "collars never reported containment").toBe(true);
    // And the animals physically moved on the way in, rather than being teleported by
    // a single patch.
    expect(strayMovement).toBeGreaterThan(1);
  });

  it("earns containment inside the recall command's observation window", async () => {
    // The reordering above is only safe because it still fits. recall.ts observes
    // `strays == 0` with timeoutMs 5000, so containment landing later than that would
    // turn a working OBSERVED command into a timeout.
    const { registry, command, fire, published } = setup();

    await fire(AGRICULTURE_STIMULUS.boundaryBreach);
    const recall = registry.get(AGRICULTURE_DEVICE_KEYS.recall)!;
    await recall.model.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.recall, { active: true }));

    const contained = (): boolean => published.some((entry) =>
      entry.topic === AGRICULTURE_STATE_TOPICS.collars
      && (JSON.parse(entry.payload) as { strays: number }).strays === 0);

    await vi.advanceTimersByTimeAsync(4500);
    expect(contained(), "containment must arrive within the 5s observation window").toBe(true);
  });

  it("works the dogs through the recall without letting them report containment", async () => {
    const { registry, command, fire, last } = setup();

    // Read the model rather than the wire here: nothing has published yet, and the
    // resting pack is the device's declared initial state.
    const resting = registry.get(AGRICULTURE_DEVICE_KEYS.dogs)!.model.getState();
    expect(resting).toMatchObject({ working: false, deployed: 0 });
    expect((resting.dogs as Array<{ name: string; activity: string }>).map((d) => d.name))
      .toEqual(["Scout", "Moss"]);

    await fire(AGRICULTURE_STIMULUS.boundaryBreach);
    const recall = registry.get(AGRICULTURE_DEVICE_KEYS.recall)!;
    await recall.model.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.recall, { active: true }));

    // The pack leaves the kennel as soon as the recall is accepted.
    const dispatched = last(AGRICULTURE_STATE_TOPICS.dogs)!;
    expect(dispatched).toMatchObject({ working: true, deployed: 2 });

    await vi.advanceTimersByTimeAsync(8000);

    const settled = last(AGRICULTURE_STATE_TOPICS.dogs)!;
    const dogs = settled.dogs as Array<{ activity: string; targetStray: number | null; battery: number }>;
    expect(settled).toMatchObject({ working: false, deployed: 0 });
    for (const dog of dogs) {
      expect(dog.activity).toBe("kenneled");
      expect(dog.targetStray).toBeNull();
      // Working the recall drains the collar measurably.
      expect(dog.battery).toBeLessThan(91);
    }
  });

  it("moves the dogs through interception, driving and returning", async () => {
    const { registry, command, fire, published } = setup();

    await fire(AGRICULTURE_STIMULUS.boundaryBreach);
    const recall = registry.get(AGRICULTURE_DEVICE_KEYS.recall)!;
    await recall.model.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.recall, { active: true }));
    await vi.advanceTimersByTimeAsync(8000);

    const activities = published
      .filter((entry) => entry.topic === AGRICULTURE_STATE_TOPICS.dogs)
      .map((entry) => (JSON.parse(entry.payload) as { dogs: Array<{ activity: string }> }).dogs[0].activity);

    // The pack visibly does the work in stages rather than teleporting to the
    // strays and back.
    expect(activities).toContain("released");
    expect(activities).toContain("intercepting");
    expect(activities).toContain("driving");
    expect(activities).toContain("returning");
    expect(activities.at(-1)).toBe("kenneled");
  });

  it("returns the pack to the kennel when livestock is reset mid-recall", async () => {
    const { registry, command, fire, last } = setup();

    await fire(AGRICULTURE_STIMULUS.boundaryBreach);
    const recall = registry.get(AGRICULTURE_DEVICE_KEYS.recall)!;
    await recall.model.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.recall, { active: true }));
    await vi.advanceTimersByTimeAsync(600);

    await fire(AGRICULTURE_STIMULUS.livestockReset);
    // A reset must win: no leftover transition may keep writing dog positions
    // over the state the reset just restored.
    await vi.advanceTimersByTimeAsync(8000);

    const settled = last(AGRICULTURE_STATE_TOPICS.dogs)!;
    expect(settled).toMatchObject({ working: false, deployed: 0 });
    for (const dog of settled.dogs as Array<{ activity: string }>) {
      expect(dog.activity).toBe("kenneled");
    }
  });

  it("models one guarded herd-drinking sequence and a targeted refill", async () => {
    const { registry, command, fire, last } = setup();
    await fire(AGRICULTURE_STIMULUS.troughsDrink);
    // Cattle walk in before they drink, so the visit opens on `approaching` with the
    // herd present but not yet at the water.
    expect(last(AGRICULTURE_STATE_TOPICS.troughs)).toMatchObject({
      phase: "approaching",
      herdPresent: true,
      drinkingActive: false,
      drinkingHead: 18,
      drinkingProgress: 0,
    });

    // A second click while the herd visit is active is ignored instead of
    // stacking another delayed drinking sequence on top of the first.
    await fire(AGRICULTURE_STIMULUS.troughsDrink);
    await vi.advanceTimersByTimeAsync(9000);
    const afterDrink = last(AGRICULTURE_STATE_TOPICS.troughs)!;
    expect(afterDrink.phase).toBe("idle");
    expect(afterDrink.herdPresent).toBe(false);
    expect(afterDrink.drinkingActive).toBe(false);
    expect(afterDrink.low).toBeGreaterThan(0);
    expect(afterDrink.lastDrinkLitres).toBeGreaterThan(0);
    // The herd is in Paddock A, so it drank from Paddock A's cluster (T1–T5).
    for (const id of afterDrink.lowIds as string[]) {
      expect(["T1", "T2", "T3", "T4", "T5"]).toContain(id);
    }

    const refill = registry.get(AGRICULTURE_DEVICE_KEYS.troughRefill)!;
    await refill.model.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.troughRefill, {
      active: true,
      targets: afterDrink.lowIds,
    }));
    expect(last(AGRICULTURE_STATE_TOPICS.troughs)).toMatchObject({ refilling: (afterDrink.lowIds as string[]).length });
    await vi.advanceTimersByTimeAsync(2600);
    expect(last(AGRICULTURE_STATE_TOPICS.troughs)).toMatchObject({ low: 0, refilling: 0, refillFlowLpm: 0 });
  });

  it("makes the energy model react to a verified opportunity load", async () => {
    const { registry, command, last } = setup();
    const charger = registry.get(AGRICULTURE_DEVICE_KEYS.chargerBank)!;
    const outcome = await charger.model.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.chargerBank, { on: true }));
    expect(outcome).toMatchObject({ accepted: true, state: { patch: { on: true, watts: 450 } } });
    expect(last(AGRICULTURE_STATE_TOPICS.battery)).toMatchObject({ chargerKw: 0.45, chargerOn: true, loadKw: 1.17 });
  });

  it("energy stimuli publish a low-reserve gate and restore it without losing live load breakdown", async () => {
    const { registry, command, fire, last } = setup();
    const pump = registry.get(AGRICULTURE_DEVICE_KEYS.pump)!;
    await pump.model.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.pump, { on: true, litres: 500 }));
    await fire(AGRICULTURE_STIMULUS.energyLow);
    expect(last(AGRICULTURE_STATE_TOPICS.battery)).toMatchObject({ soc: 18, available: false, pumpKw: 1.05 });
    await fire(AGRICULTURE_STIMULUS.energyRestore);
    expect(last(AGRICULTURE_STATE_TOPICS.battery)).toMatchObject({ soc: 78, available: true, pumpKw: 1.05 });
  });

  it("domain resets do not reset unrelated Farm systems", async () => {
    const { fire, last } = setup();
    await fire(AGRICULTURE_STIMULUS.headerLow);
    await fire(AGRICULTURE_STIMULUS.energyLow);
    await fire(AGRICULTURE_STIMULUS.waterReset);
    expect(last(AGRICULTURE_STATE_TOPICS.header)).toMatchObject({ value: 65, litres: 3250 });
    expect(last(AGRICULTURE_STATE_TOPICS.battery)).toMatchObject({ soc: 18, available: false });

    await fire(AGRICULTURE_STIMULUS.energyReset);
    expect(last(AGRICULTURE_STATE_TOPICS.battery)).toMatchObject({ soc: 78, available: true });
  });

  it("reset restores the coherent nominal state", async () => {
    const { fire, last } = setup();
    await fire(AGRICULTURE_STIMULUS.headerLow);
    await fire(AGRICULTURE_STIMULUS.troughsDrink);
    await fire(AGRICULTURE_STIMULUS.energyLow);
    await fire(AGRICULTURE_STIMULUS.reset);
    expect(last(AGRICULTURE_STATE_TOPICS.header)).toMatchObject({ value: 65, litres: 3250 });
    expect(last(AGRICULTURE_STATE_TOPICS.troughs)).toMatchObject({ low: 0, average: 84 });
    expect(last(AGRICULTURE_STATE_TOPICS.battery)).toMatchObject({ soc: 78, available: true, pumpKw: 0, chargerKw: 0 });
    expect(last(AGRICULTURE_STATE_TOPICS.pump)).toEqual({ on: false, running: false });
  });
});

describe("agriculture trough visits", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  /** Run one complete herd visit and report which troughs it emptied. */
  async function visit(helpers: ReturnType<typeof setup>): Promise<string[]> {
    await helpers.fire(AGRICULTURE_STIMULUS.troughsDrink);
    await vi.advanceTimersByTimeAsync(9000);
    return (helpers.last(AGRICULTURE_STATE_TOPICS.troughs)!.lowIds as string[]).slice().sort();
  }

  it("primes a drained trough before the first herd visit without recording drinking", async () => {
    const helpers = setup();
    const { registry, command, last } = helpers;
    const troughs = registry.getController(AGRICULTURE_DEVICE_KEYS.troughs)!;
    const [, ...otherLevels] = troughs.read().levels as number[];
    troughs.update({ levels: [0, ...otherLevels], lowIds: ["T1"], consumptionTodayLitres: 0 });
    const manifold = registry.get(AGRICULTURE_DEVICE_KEYS.troughRefill)!.model;
    await manifold.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.troughRefill, { active: true, targets: ["T1"] }));
    expect(last(AGRICULTURE_STATE_TOPICS.troughs)).toMatchObject({ refillTargets: ["T1"], refilling: 1 });
    vi.advanceTimersByTime(6000);
    expect(last(AGRICULTURE_STATE_TOPICS.troughs)).toMatchObject({
      phase: "idle", visit: 0, levels: [78, ...otherLevels], consumptionTodayLitres: 0, lastDrinkLitres: 0,
    });

    await visit(helpers);
    const after = last(AGRICULTURE_STATE_TOPICS.troughs)!;
    expect(after.visit).toBe(1);
    expect(after.lastDrinkLitres).toBeGreaterThan(0);
    expect(after.consumptionTodayLitres).toBe(after.lastDrinkLitres);
  });

  it("uses the current low troughs when targets are omitted and leaves a full paddock alone", async () => {
    const helpers = setup();
    const { registry, command, last } = helpers;
    const manifold = registry.get(AGRICULTURE_DEVICE_KEYS.troughRefill)!.model;
    const refill = () => manifold.onCommand!(command(AGRICULTURE_COMMAND_TOPICS.troughRefill, { active: true }));
    await refill();
    expect(last(AGRICULTURE_STATE_TOPICS.troughs)).toBeUndefined();
    const lowIds = await visit(helpers);
    expect(lowIds.length).toBeGreaterThan(0);
    await refill();
    expect(last(AGRICULTURE_STATE_TOPICS.troughs)).toMatchObject({
      refilling: lowIds.length, refillTargets: expect.arrayContaining(lowIds),
    });
    vi.advanceTimersByTime(6000);
    expect(last(AGRICULTURE_STATE_TOPICS.troughs)).toMatchObject({ lowIds: [], refillFlowLpm: 0 });
  });

  it("does not drain the same troughs on every visit", async () => {
    // The old scenario always emptied T4, T5, T12 and T17, which made a repeated
    // visit look scripted.
    const helpers = setup();

    const first = await visit(helpers);
    const refill = helpers.registry.get(AGRICULTURE_DEVICE_KEYS.troughRefill)!;
    await refill.model.onCommand!(helpers.command(AGRICULTURE_COMMAND_TOPICS.troughRefill, { active: true, targets: first }));
    await vi.advanceTimersByTimeAsync(6000);

    const second = await visit(helpers);
    expect(second).not.toEqual(first);
  });

  it("drinks from the cluster reticulated to the paddock the herd is in", async () => {
    const helpers = setup();

    // Move the herd to Paddock B, whose cluster is T6–T10.
    await helpers.fire(AGRICULTURE_STIMULUS.moveHerd);
    const emptied = await visit(helpers);

    expect(emptied.length).toBeGreaterThan(0);
    for (const id of emptied) {
      expect(["T6", "T7", "T8", "T9", "T10"]).toContain(id);
    }
  });

  it("keeps the herd present through approaching, drinking and clearing", async () => {
    const helpers = setup();
    await helpers.fire(AGRICULTURE_STIMULUS.troughsDrink);
    await vi.advanceTimersByTimeAsync(9000);

    const phases = helpers.published
      .filter((entry) => entry.topic === AGRICULTURE_STATE_TOPICS.troughs)
      .map((entry) => JSON.parse(entry.payload) as { phase: string; herdPresent: boolean });

    expect(phases.map((p) => p.phase)).toEqual(expect.arrayContaining(["approaching", "drinking", "clearing"]));
    // Refill must be held off for the whole visit, not just while cattle drink.
    for (const snapshot of phases.filter((p) => p.phase !== "idle")) {
      expect(snapshot.herdPresent).toBe(true);
    }
    expect(phases.at(-1)).toMatchObject({ phase: "idle", herdPresent: false });
  });

  it("refills troughs gradually and settles them below a uniform full", async () => {
    const helpers = setup();
    const emptied = await visit(helpers);

    const refill = helpers.registry.get(AGRICULTURE_DEVICE_KEYS.troughRefill)!;
    await refill.model.onCommand!(helpers.command(AGRICULTURE_COMMAND_TOPICS.troughRefill, { active: true, targets: emptied }));

    const during = helpers.published
      .filter((entry) => entry.topic === AGRICULTURE_STATE_TOPICS.troughs)
      .length;
    await vi.advanceTimersByTimeAsync(6000);
    const after = helpers.published.filter((entry) => entry.topic === AGRICULTURE_STATE_TOPICS.troughs);

    // Water arrives at a rate: the refill publishes a climb rather than jumping
    // from a mid value straight to a flat full.
    expect(after.length - during).toBeGreaterThan(4);

    const settled = JSON.parse(after.at(-1)!.payload) as { levels: number[]; low: number; refilling: number; refillFlowLpm: number };
    expect(settled.low).toBe(0);
    expect(settled.refilling).toBe(0);
    // Flow stopping is the observation the refill command waits on.
    expect(settled.refillFlowLpm).toBe(0);

    const refilled = emptied.map((id) => settled.levels[Number(id.slice(1)) - 1]);
    for (const level of refilled) {
      expect(level).toBeGreaterThanOrEqual(78);
      expect(level).toBeLessThanOrEqual(90);
    }
    // Float valves close at slightly different points rather than every trough
    // landing on one identical figure.
    expect(new Set(refilled).size).toBeGreaterThan(1);
  });

  it("refuses to open the manifold while the herd is still at the water", async () => {
    const helpers = setup();
    // Assert before advancing timers: this harness clamps every delay to zero, so
    // advancing at all would run the whole visit to completion.
    await helpers.fire(AGRICULTURE_STIMULUS.troughsDrink);

    const arriving = helpers.last(AGRICULTURE_STATE_TOPICS.troughs)!;
    expect(arriving).toMatchObject({ phase: "approaching", herdPresent: true });

    const refill = helpers.registry.get(AGRICULTURE_DEVICE_KEYS.troughRefill)!;
    await refill.model.onCommand!(helpers.command(AGRICULTURE_COMMAND_TOPICS.troughRefill, { active: true, targets: ["T1"] }));

    // Cattle are physically at the troughs, so no valve opens.
    expect(helpers.last(AGRICULTURE_STATE_TOPICS.troughs)!.refilling).toBe(0);
  });
});
