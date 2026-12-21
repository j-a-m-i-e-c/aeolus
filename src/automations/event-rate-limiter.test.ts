// src/automations/event-rate-limiter.test.ts — the declared-event rate limits (F3-E2-C3):
// capacities and refill, the two buckets taken atomically, bounded memory, and a property
// test over random emit sequences and clocks.
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { EventRateLimiter, INSTALLATION_BUCKET, PRODUCER_EVENT_BUCKET } from "./event-rate-limiter.js";

describe("EventRateLimiter", () => {
  it("uses 40/20 per producer event and 400/200 for the installation by default", () => {
    expect(PRODUCER_EVENT_BUCKET).toEqual({ capacity: 40, refillPerSecond: 20 });
    expect(INSTALLATION_BUCKET).toEqual({ capacity: 400, refillPerSecond: 200 });
    const clock = { now: 0 };
    const limiter = new EventRateLimiter({ now: () => clock.now });
    for (let i = 0; i < 40; i++) expect(limiter.take("a", "tank.low")).toEqual({ ok: true });
    expect(limiter.take("a", "tank.low")).toEqual({ ok: false, bucket: "producer" });
    // Another event of the same producer, and another producer, have their own buckets.
    expect(limiter.take("a", "pump.fault")).toEqual({ ok: true });
    expect(limiter.take("b", "tank.low")).toEqual({ ok: true });
    // Half a second refills ten.
    clock.now += 500;
    for (let i = 0; i < 10; i++) expect(limiter.take("a", "tank.low")).toEqual({ ok: true });
    expect(limiter.take("a", "tank.low").ok).toBe(false);
    // Refill never exceeds capacity.
    clock.now += 60_000;
    expect(limiter.peek("a", "tank.low")).toEqual({ producer: 40, installation: 400 });
  });

  it("takes from both buckets or neither: an installation refusal leaves the producer's tokens alone", () => {
    const clock = { now: 0 };
    const limiter = new EventRateLimiter({ now: () => clock.now, installation: { capacity: 3, refillPerSecond: 1 } });
    expect(limiter.take("a", "e").ok).toBe(true);
    expect(limiter.take("b", "e").ok).toBe(true);
    expect(limiter.take("c", "e").ok).toBe(true);
    expect(limiter.take("a", "e")).toEqual({ ok: false, bucket: "installation" });
    expect(limiter.peek("a", "e")).toEqual({ producer: 39, installation: 0 });
    // And a producer refusal leaves the installation's tokens alone.
    const other = new EventRateLimiter({ now: () => clock.now, producer: { capacity: 1, refillPerSecond: 1 } });
    expect(other.take("a", "e").ok).toBe(true);
    expect(other.take("a", "e")).toEqual({ ok: false, bucket: "producer" });
    expect(other.peek("a", "e")).toEqual({ producer: 0, installation: 399 });
  });

  it("sweeps buckets that have refilled, so memory stays bounded", () => {
    const clock = { now: 0 };
    const limiter = new EventRateLimiter({ now: () => clock.now });
    for (let i = 0; i < 1024; i++) limiter.take(`p${i}`, "e");
    expect(limiter.size).toBe(1024);
    clock.now += 10_000;
    limiter.take("late", "e");
    expect(limiter.size).toBe(1);
  });

  it("never goes negative, never exceeds capacity, and a refusal changes neither bucket (property)", () => {
    const step = fc.record({ producer: fc.constantFrom("a", "b", "c"), event: fc.constantFrom("x", "y"), advance: fc.integer({ min: 0, max: 400 }) });
    fc.assert(fc.property(fc.array(step, { minLength: 1, maxLength: 300 }), (steps) => {
      const clock = { now: 0 };
      const limiter = new EventRateLimiter({ now: () => clock.now, producer: { capacity: 5, refillPerSecond: 3 }, installation: { capacity: 8, refillPerSecond: 5 } });
      for (const s of steps) {
        clock.now += s.advance;
        const before = limiter.peek(s.producer, s.event);
        const decision = limiter.take(s.producer, s.event);
        const after = limiter.peek(s.producer, s.event);
        if (decision.ok) {
          expect(before.producer).toBeGreaterThanOrEqual(1);
          expect(before.installation).toBeGreaterThanOrEqual(1);
          expect(after.producer).toBeCloseTo(before.producer - 1, 9);
          expect(after.installation).toBeCloseTo(before.installation - 1, 9);
        } else {
          expect(after).toEqual(before);
          expect(decision.bucket === "producer" ? before.producer : before.installation).toBeLessThan(1);
        }
        expect(after.producer).toBeGreaterThanOrEqual(0);
        expect(after.installation).toBeGreaterThanOrEqual(0);
        expect(after.producer).toBeLessThanOrEqual(5);
        expect(after.installation).toBeLessThanOrEqual(8);
      }
    }), { numRuns: 200 });
  });
});
