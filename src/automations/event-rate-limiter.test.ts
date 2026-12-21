// src/automations/event-rate-limiter.test.ts — the declared-event rate limits (F3-E2-C3):
// capacities and refill, the two buckets taken atomically, bounded memory, and a property
// test over random emit sequences and clocks.
import { describe, expect, it } from "vitest";
import fc from "fast-check";
import { EventRateLimiter, INSTALLATION_BUCKET, maxPartialBuckets, PRODUCER_EVENT_BUCKET } from "./event-rate-limiter.js";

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

  it("never stores a bucket at capacity: a refusal or a refilled bucket leaves nothing behind", () => {
    const clock = { now: 0 };
    const limiter = new EventRateLimiter({ now: () => clock.now, installation: { capacity: 2, refillPerSecond: 1 } });
    limiter.take("a", "e");
    limiter.take("b", "e");
    expect(limiter.size).toBe(2);
    // Refused by the installation bucket: the new key's bucket is full, so it is not kept.
    for (let i = 0; i < 1_000; i++) expect(limiter.take(`k${i}`, "e")).toEqual({ ok: false, bucket: "installation" });
    expect(limiter.size).toBe(2);
    // Two seconds later both have refilled; touching one forgets it.
    clock.now += 2_000;
    limiter.peek("a", "e");
    expect(limiter.size).toBe(2);
    expect(maxPartialBuckets(PRODUCER_EVENT_BUCKET, INSTALLATION_BUCKET)).toBe(800);
    expect(new EventRateLimiter().sweepAbove).toBe(1600);
  });

  it("stays bounded under heavy churn of distinct producer-event keys", () => {
    const clock = { now: 0 };
    const limiter = new EventRateLimiter({ now: () => clock.now });
    let peak = 0;
    let accepted = 0;
    // 600,000 attempts over 10 simulated minutes, each from a key never seen before, one
    // every millisecond: far beyond the installation rate.
    for (let i = 0; i < 600_000; i++) {
      clock.now = i;
      if (limiter.take(`producer-${i}`, `event-${i % 32}`).ok) accepted += 1;
      peak = Math.max(peak, limiter.size);
    }
    expect(peak).toBeLessThanOrEqual(limiter.sweepAbove + 1);
    // The installation bucket held: 400 burst plus 200 per second.
    expect(accepted).toBeLessThanOrEqual(400 + 200 * 600);
    // A minute of quiet, then one more take: everything else has refilled and is forgotten.
    clock.now += 60_000;
    limiter.take("last", "e");
    expect(limiter.size).toBe(1);
  });

  it("forgetting buckets never changes a decision: the same as a limiter that keeps every bucket (property)", () => {
    // Reference: keeps every bucket forever.
    function reference(producer: { capacity: number; refillPerSecond: number }, installation: { capacity: number; refillPerSecond: number }) {
      const buckets = new Map<string, { tokens: number; at: number }>();
      let inst = { tokens: installation.capacity, at: 0 };
      const refill = (b: { tokens: number; at: number }, c: typeof producer, at: number) => ({ tokens: Math.min(c.capacity, b.tokens + ((at - b.at) * c.refillPerSecond) / 1000), at });
      return (key: string, at: number) => {
        const p = refill(buckets.get(key) ?? { tokens: producer.capacity, at }, producer, at);
        inst = refill(inst, installation, at);
        if (p.tokens < 1 || inst.tokens < 1) { buckets.set(key, p); return false; }
        buckets.set(key, { tokens: p.tokens - 1, at });
        inst = { tokens: inst.tokens - 1, at };
        return true;
      };
    }
    const step = fc.record({ key: fc.integer({ min: 0, max: 2_000 }), advance: fc.integer({ min: 0, max: 50 }) });
    fc.assert(fc.property(fc.array(step, { minLength: 1, maxLength: 3_000 }), (steps) => {
      const producer = { capacity: 4, refillPerSecond: 2 };
      const installation = { capacity: 20, refillPerSecond: 10 };
      const clock = { now: 0 };
      const limiter = new EventRateLimiter({ now: () => clock.now, producer, installation });
      const ref = reference(producer, installation);
      for (const s of steps) {
        clock.now += s.advance;
        expect(limiter.take(`p${s.key}`, "e").ok).toBe(ref(`p${s.key}`, clock.now));
        expect(limiter.size).toBeLessThanOrEqual(limiter.sweepAbove + 1);
      }
    }), { numRuns: 150 });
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
