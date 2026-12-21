// src/metrics/metrics-service.events.test.ts — F3-E2-C3: declared-event, dispatch and ingest
// counters, fed from the event bus, labelled by outcome only.
import { describe, expect, it } from "vitest";
import { EventEmitter } from "node:events";

describe("event metrics", () => {
  it("counts declared emits, dispatch outcomes and oversized ingest drops, with no id labels", async () => {
    const promClient = await import("prom-client");
    promClient.register.clear();
    const { metricsService } = await import("./metrics-service.js");
    const { AUTOMATION_EVENT_INGEST_OVERSIZE, DECLARED_EVENT_OUTCOME, EVENT_BROKER_COPY_FAILED, EVENT_DISPATCH_OUTCOME } = await import("../core/event-bus.js");
    const bus = new EventEmitter();
    metricsService.initialize({ eventBus: bus, getDeviceCount: () => 0, getRuleCount: () => 0 });
    bus.emit(DECLARED_EVENT_OUTCOME, { outcome: "accepted" });
    bus.emit(DECLARED_EVENT_OUTCOME, { outcome: "accepted" });
    bus.emit(DECLARED_EVENT_OUTCOME, { outcome: "rate_limited" });
    bus.emit(EVENT_DISPATCH_OUTCOME, { outcome: "queue_full" });
    bus.emit(AUTOMATION_EVENT_INGEST_OVERSIZE, { bytes: 70_000 });
    bus.emit(EVENT_BROKER_COPY_FAILED, { kind: "declared" });
    bus.emit(EVENT_BROKER_COPY_FAILED, { kind: "declared" });
    bus.emit(EVENT_BROKER_COPY_FAILED, { kind: "legacy" });
    // Anything else is counted as legacy, so the label stays one of two values.
    bus.emit(EVENT_BROKER_COPY_FAILED, { kind: "an-automation-id" });
    const registry = metricsService.getRegistry();
    const values = async (name: string) => (await registry.getSingleMetric(name)!.get()).values;
    expect(await values("aeolus_declared_events_total")).toEqual(expect.arrayContaining([
      expect.objectContaining({ labels: { outcome: "accepted" }, value: 2 }),
      expect.objectContaining({ labels: { outcome: "rate_limited" }, value: 1 }),
    ]));
    expect(await values("aeolus_event_dispatch_total")).toEqual([expect.objectContaining({ labels: { outcome: "queue_full" }, value: 1 })]);
    expect(await values("aeolus_event_ingest_oversize_dropped_total")).toEqual([expect.objectContaining({ value: 1 })]);
    expect(await values("aeolus_event_broker_copy_failures_total")).toEqual(expect.arrayContaining([
      expect.objectContaining({ labels: { kind: "declared" }, value: 2 }),
      expect.objectContaining({ labels: { kind: "legacy" }, value: 2 }),
    ]));
    expect(await values("aeolus_event_broker_copy_failures_total")).toHaveLength(2);
    metricsService.dispose();
  });
});
