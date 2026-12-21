// src/automations/event-rate-limiter.ts — the rate limits on declared events (F3-E2-C3,
// application-events §9, decisions 8 and 13).
//
// Two token buckets, in memory and reset at restart:
//
//   producer event   (producerAutomationId, eventName)   burst 40, 20 per second
//   installation     every declared emit                  burst 400, 200 per second (provisional)
//
// A declared emit takes one token from each, atomically: both buckets are refilled from one
// clock reading, and tokens are taken only when both have one. A refusal by either takes
// nothing from the other. It is synchronous, so no other emit interleaves.
//
// Memory (F3-E2-C4). A producer bucket at capacity is indistinguishable from one never used,
// so it is never kept: a refusal that leaves a bucket full stores nothing, and full buckets
// are swept. A bucket is below capacity only if it took a token within the last
// `producer.capacity / producer.refillPerSecond` seconds, and the installation bucket lets at
// most `installation.capacity + installation.refillPerSecond × that window` tokens through in
// any such window. So at most that many buckets are ever below capacity (800 with the
// defaults), and the sweep threshold is set above it: after any sweep the map holds at most
// that many, and it never holds more than the threshold plus one. It is also swept once per
// refill window, so buckets that refilled while their keys went quiet are not retained for
// long. Sweeping never changes a decision, because only full buckets are removed.

export interface BucketConfig {
  capacity: number;
  refillPerSecond: number;
}

export const PRODUCER_EVENT_BUCKET: BucketConfig = { capacity: 40, refillPerSecond: 20 };
/** Provisional until the Pi load test (decision 13). */
export const INSTALLATION_BUCKET: BucketConfig = { capacity: 400, refillPerSecond: 200 };

/** The most producer buckets that can be below capacity at once, for these limits. */
export function maxPartialBuckets(producer: BucketConfig, installation: BucketConfig): number {
  const window = producer.capacity / producer.refillPerSecond;
  return Math.ceil(installation.capacity + installation.refillPerSecond * window);
}

interface Bucket {
  tokens: number;
  at: number;
}

export type RateDecision = { ok: true } | { ok: false; bucket: "producer" | "installation" };

export interface EventRateLimiterOptions {
  producer?: BucketConfig;
  installation?: BucketConfig;
  /** A monotonic clock in milliseconds. */
  now?: () => number;
}

export class EventRateLimiter {
  private readonly producer: BucketConfig;
  private readonly installation: BucketConfig;
  private readonly now: () => number;
  private readonly buckets = new Map<string, Bucket>();
  private installationBucket: Bucket;
  /** Sweep when the map grows past this: above the most buckets that can be below capacity. */
  readonly sweepAbove: number;
  private sweeps = 0;
  private lastSweep: number;
  private readonly windowMs: number;

  constructor(options: EventRateLimiterOptions = {}) {
    this.producer = options.producer ?? PRODUCER_EVENT_BUCKET;
    this.installation = options.installation ?? INSTALLATION_BUCKET;
    this.now = options.now ?? (() => performance.now());
    this.installationBucket = { tokens: this.installation.capacity, at: this.now() };
    this.sweepAbove = Math.max(1024, 2 * maxPartialBuckets(this.producer, this.installation));
    this.windowMs = (this.producer.capacity / this.producer.refillPerSecond) * 1000;
    this.lastSweep = this.installationBucket.at;
  }

  /** Take one token from the producer-event bucket and one from the installation bucket, or none. */
  take(producerAutomationId: string, eventName: string): RateDecision {
    const at = this.now();
    const key = `${producerAutomationId}\u0000${eventName}`;
    const existing = this.buckets.get(key);
    const producer = existing ? refilled(existing, this.producer, at) : { tokens: this.producer.capacity, at };
    const installation = refilled(this.installationBucket, this.installation, at);
    this.installationBucket = installation;
    if (producer.tokens < 1) {
      this.keep(key, producer);
      return { ok: false, bucket: "producer" };
    }
    if (installation.tokens < 1) {
      this.keep(key, producer);
      return { ok: false, bucket: "installation" };
    }
    this.keep(key, { tokens: producer.tokens - 1, at });
    this.installationBucket = { tokens: installation.tokens - 1, at };
    return { ok: true };
  }

  /** For tests and diagnostics: the tokens a producer event and the installation hold now. */
  peek(producerAutomationId: string, eventName: string): { producer: number; installation: number } {
    const at = this.now();
    const existing = this.buckets.get(`${producerAutomationId}\u0000${eventName}`);
    return {
      producer: existing ? refilled(existing, this.producer, at).tokens : this.producer.capacity,
      installation: refilled(this.installationBucket, this.installation, at).tokens,
    };
  }

  /** How many producer buckets are held. */
  get size(): number {
    return this.buckets.size;
  }

  /** How many sweeps have run (diagnostics and the load test). */
  get sweepCount(): number {
    return this.sweeps;
  }

  /** Keep a bucket below capacity; forget one at capacity, which is the same as a new one. */
  private keep(key: string, bucket: Bucket): void {
    if (bucket.tokens >= this.producer.capacity) {
      this.buckets.delete(key);
      return;
    }
    this.buckets.set(key, bucket);
    const at = bucket.at;
    if (this.buckets.size <= this.sweepAbove && at - this.lastSweep < this.windowMs) return;
    this.sweeps += 1;
    this.lastSweep = at;
    for (const [k, b] of this.buckets) {
      if (refilled(b, this.producer, at).tokens >= this.producer.capacity) this.buckets.delete(k);
    }
  }
}

function refilled(bucket: Bucket, config: BucketConfig, at: number): Bucket {
  const elapsed = Math.max(0, at - bucket.at);
  return { tokens: Math.min(config.capacity, bucket.tokens + (elapsed * config.refillPerSecond) / 1000), at };
}
