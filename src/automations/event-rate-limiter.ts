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
// Memory is bounded without a delete hook: a bucket that has refilled to capacity is
// indistinguishable from a new one, so such buckets are swept when the map grows.

export interface BucketConfig {
  capacity: number;
  refillPerSecond: number;
}

export const PRODUCER_EVENT_BUCKET: BucketConfig = { capacity: 40, refillPerSecond: 20 };
/** Provisional until the Pi load test (decision 13). */
export const INSTALLATION_BUCKET: BucketConfig = { capacity: 400, refillPerSecond: 200 };

/** Above this many producer buckets, full ones are swept. */
const SWEEP_ABOVE = 1024;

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

  constructor(options: EventRateLimiterOptions = {}) {
    this.producer = options.producer ?? PRODUCER_EVENT_BUCKET;
    this.installation = options.installation ?? INSTALLATION_BUCKET;
    this.now = options.now ?? (() => performance.now());
    this.installationBucket = { tokens: this.installation.capacity, at: this.now() };
  }

  /** Take one token from the producer-event bucket and one from the installation bucket, or none. */
  take(producerAutomationId: string, eventName: string): RateDecision {
    const at = this.now();
    const key = `${producerAutomationId}\u0000${eventName}`;
    const existing = this.buckets.get(key);
    const producer = existing ? refilled(existing, this.producer, at) : { tokens: this.producer.capacity, at };
    const installation = refilled(this.installationBucket, this.installation, at);
    if (producer.tokens < 1) {
      this.store(key, producer);
      this.installationBucket = installation;
      return { ok: false, bucket: "producer" };
    }
    if (installation.tokens < 1) {
      this.store(key, producer);
      this.installationBucket = installation;
      return { ok: false, bucket: "installation" };
    }
    this.store(key, { tokens: producer.tokens - 1, at });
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

  /** How many producer buckets are held (bounded by the sweep). */
  get size(): number {
    return this.buckets.size;
  }

  private store(key: string, bucket: Bucket): void {
    this.buckets.set(key, bucket);
    if (this.buckets.size <= SWEEP_ABOVE) return;
    const at = bucket.at;
    for (const [k, b] of this.buckets) {
      if (refilled(b, this.producer, at).tokens >= this.producer.capacity) this.buckets.delete(k);
    }
  }
}

function refilled(bucket: Bucket, config: BucketConfig, at: number): Bucket {
  const elapsed = Math.max(0, at - bucket.at);
  return { tokens: Math.min(config.capacity, bucket.tokens + (elapsed * config.refillPerSecond) / 1000), at };
}
