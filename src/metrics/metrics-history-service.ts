// src/metrics/metrics-history-service.ts — Core service for two-tier metrics history

import type { Registry } from "prom-client";
import type { DataStore } from "../data-store/data-store.js";
import type { Logger } from "pino";
import { parseMetricsHistoryConfig, type ValidatedMetricsHistoryConfig } from "./metrics-history-config.js";
import { closedWindows, counterTotal, windowCoverage, type Sample } from "./metrics-history-windows.js";
import { RateComputer } from "./rate-computer.js";
import { computeAggregate, detectSpikes, alignToWindow } from "./aggregation.js";

// ─── Interfaces ──────────────────────────────────────────────────────────────

/**
 * Shape of a prom-client metric's runtime `get()` method, which the published
 * types don't expose. Centralized here so the cast lives in one place.
 */
interface MetricWithGet {
  get(): Promise<{ values: Array<{ value: number; labels?: Record<string, string> }> }>;
}

/** Configuration options for MetricsHistoryService (user-facing, all optional) */
export interface MetricsHistoryConfig {
  /** Sampling interval in milliseconds (default: 30,000, min: 5,000) */
  samplingIntervalMs: number;
  /** Aggregation interval in milliseconds (default: 300,000, min: 60,000) */
  aggregationIntervalMs: number;
  /** Retention for live collections in minutes (default: 10, min: 5) */
  liveRetentionMinutes: number;
}

/** Dependencies injected into MetricsHistoryService */
export interface MetricsHistoryDeps {
  /** DataStore instance for persistence */
  dataStore: DataStore;
  /** prom-client Registry for reading metric values */
  registry: Registry;
  /** Logger instance */
  logger: Logger;
}

// ─── Constants ───────────────────────────────────────────────────────────────

/** Live (Tier 1) collection names */
const LIVE_COLLECTIONS = {
  system: "_metrics:live:system",
  mqtt: "_metrics:live:mqtt",
  automations: "_metrics:live:automations",
  http: "_metrics:live:http",
} as const;

/** History (Tier 2) collection names */
const HISTORY_COLLECTIONS = {
  system: "_metrics:history:system",
  mqtt: "_metrics:history:mqtt",
  automations: "_metrics:history:automations",
  http: "_metrics:history:http",
} as const;

/** Metric names from prom-client registry */
const METRIC_NAMES = {
  // System (gauges)
  memoryBytes: "process_resident_memory_bytes",
  uptimeSeconds: "aeolus_process_uptime_seconds",
  eventLoopLag: "nodejs_eventloop_lag_seconds",
  // MQTT
  mqttReceived: "aeolus_mqtt_messages_received_total",
  mqttPublished: "aeolus_mqtt_messages_published_total",
  mqttConnected: "aeolus_mqtt_connection_state",
  // Automations
  automationExecutions: "aeolus_automations_executions_total",
  automationActiveRules: "aeolus_automations_active_rules",
  // HTTP
  httpRequests: "aeolus_http_requests_total",
} as const;

// ─── MetricsHistoryService ───────────────────────────────────────────────────

export class MetricsHistoryService {
  private readonly dataStore: DataStore;
  private readonly registry: Registry;
  private readonly logger: Logger;
  private readonly config: ValidatedMetricsHistoryConfig;
  private readonly rateComputer: RateComputer;

  private samplingTimer: ReturnType<typeof setInterval> | null = null;
  private aggregationTimer: ReturnType<typeof setInterval> | null = null;
  private collectionsInitialized = false;
  private sampling: Promise<void> | null = null;
  private aggregationRequested = false;
  private boundaryTimer: ReturnType<typeof setTimeout> | null = null;

  constructor(deps: MetricsHistoryDeps, config?: Partial<MetricsHistoryConfig>) {
    this.dataStore = deps.dataStore;
    this.registry = deps.registry;
    this.logger = deps.logger;

    // Parse validated config from environment, then override with any explicit values
    const envConfig = parseMetricsHistoryConfig(process.env, deps.logger);
    this.config = {
      samplingIntervalMs: config?.samplingIntervalMs ?? envConfig.samplingIntervalMs,
      aggregationIntervalMs: config?.aggregationIntervalMs ?? envConfig.aggregationIntervalMs,
      liveRetentionMinutes: config?.liveRetentionMinutes ?? envConfig.liveRetentionMinutes,
    };

    this.rateComputer = new RateComputer();
  }

  /**
   * Start both sampling and aggregation timers.
   * Startup cleanup runs once between reading elapsed windows and writing their
   * summaries, including when metrics storage is disabled.
   */
  start(startupCleanup?: () => void): void {
    if (this.isRunning()) {
      this.logger.warn("MetricsHistoryService is already running");
      return;
    }

    if (this.dataStore.isEnabled()) this.aggregateClosedWindows(Date.now(), startupCleanup);
    else startupCleanup?.();

    this.samplingTimer = setInterval(() => {
      if (this.sampling) return;
      this.sampleOnce().catch(err => this.logger.error({ err }, "Scheduled metrics sample failed"));
    }, this.config.samplingIntervalMs);

    this.aggregationTimer = setInterval(() => this.runScheduledAggregation(), this.config.aggregationIntervalMs);

    this.logger.info(
      {
        samplingIntervalMs: this.config.samplingIntervalMs,
        aggregationIntervalMs: this.config.aggregationIntervalMs,
        liveRetentionMinutes: this.config.liveRetentionMinutes,
      },
      "MetricsHistoryService started",
    );
  }

  /**
   * Stop both timers, attempt one final aggregation (best-effort), and clear
   * RateComputer state.
   */
  async dispose(): Promise<void> {
    // Stop timers
    if (this.samplingTimer !== null) {
      clearInterval(this.samplingTimer);
      this.samplingTimer = null;
    }
    if (this.aggregationTimer !== null) {
      clearInterval(this.aggregationTimer);
      this.aggregationTimer = null;
    }

    if (this.boundaryTimer !== null) {
      clearTimeout(this.boundaryTimer);
      this.boundaryTimer = null;
    }

    // Finish the active sample before closing the last elapsed window.
    this.aggregationRequested = false;
    try {
      await this.sampling;
      this.aggregateOnce();
    } catch (err) {
      this.logger.warn({ err }, "Final aggregation on dispose failed (best-effort)");
    }

    // Clear rate computer state
    this.rateComputer.reset();

    this.logger.info("MetricsHistoryService disposed");
  }

  /**
   * Check if the service is currently running (timers are active).
   */
  isRunning(): boolean {
    return this.samplingTimer !== null || this.aggregationTimer !== null;
  }

  /**
   * Execute one sampling cycle — reads metric values from the prom-client registry
   * and writes Tier 1 records to `_metrics:live:*` collections.
   *
   * Exposed for testing.
   */
  sampleOnce(): Promise<void> {
    // Concurrent reads could advance the baseline in completion order.
    this.sampling ??= this.collectSample().finally(() => {
      this.sampling = null;
      if (this.aggregationRequested) {
        this.aggregationRequested = false;
        this.runScheduledAggregation();
      }
    });
    return this.sampling;
  }

  private async collectSample(): Promise<void> {
    // Skip writes when DataStore is disabled
    if (!this.dataStore.isEnabled()) {
      return;
    }

    // Ensure live collections exist with retention on first call
    if (!this.collectionsInitialized) {
      this.initializeLiveCollections();
    }

    const timestamp = Date.now();
    const intervalSeconds = this.config.samplingIntervalMs / 1000;

    // ─── System metrics ────────────────────────────────────────────────────
    try {
      const memoryUsageMb = (await this.readGaugeValue(METRIC_NAMES.memoryBytes, 0)) / (1024 * 1024);
      const eventLoopLagMs = (await this.readGaugeValue(METRIC_NAMES.eventLoopLag, 0)) * 1000;

      this.safeWrite(LIVE_COLLECTIONS.system, {
        memoryUsageMb,
        eventLoopLagMs,
      }, timestamp);
    } catch (err) {
      this.logger.warn({ err }, "Failed to sample system metrics");
    }

    // ─── MQTT metrics ──────────────────────────────────────────────────────
    try {
      const receivedTotal = await this.readCounterValue(METRIC_NAMES.mqttReceived);
      const publishedTotal = await this.readCounterValue(METRIC_NAMES.mqttPublished);
      const connected = await this.readGaugeValue(METRIC_NAMES.mqttConnected, 0);

      const messagesReceivedRate = this.rateComputer.computeRate(
        METRIC_NAMES.mqttReceived,
        receivedTotal,
        intervalSeconds,
      );
      const messagesPublishedRate = this.rateComputer.computeRate(
        METRIC_NAMES.mqttPublished,
        publishedTotal,
        intervalSeconds,
      );

      this.safeWrite(LIVE_COLLECTIONS.mqtt, {
        messagesReceivedRate: messagesReceivedRate ?? 0,
        messagesPublishedRate: messagesPublishedRate ?? 0,
        connected,
      }, timestamp);
    } catch (err) {
      this.logger.warn({ err }, "Failed to sample MQTT metrics");
    }

    // ─── Automation metrics ────────────────────────────────────────────────
    try {
      const { executions, errors } = await this.readAutomationCounts();
      const activeRules = await this.readGaugeValue(METRIC_NAMES.automationActiveRules, 0);
      const executionDelta = this.rateComputer.computeDelta(METRIC_NAMES.automationExecutions, executions);
      const errorDelta = this.rateComputer.computeDelta("aeolus_automations_errors", errors);

      this.safeWrite(LIVE_COLLECTIONS.automations, {
        executionDelta,
        errorDelta,
        executionRate: (executionDelta ?? 0) / intervalSeconds,
        errorRate: (errorDelta ?? 0) / intervalSeconds,
        activeRules,
      }, timestamp);
    } catch (err) {
      this.logger.warn({ err }, "Failed to sample automation metrics");
    }

    // ─── HTTP metrics ──────────────────────────────────────────────────────
    try {
      const requestsTotal = await this.readCounterValue(METRIC_NAMES.httpRequests);

      const requestDelta = this.rateComputer.computeDelta(METRIC_NAMES.httpRequests, requestsTotal);
      this.safeWrite(LIVE_COLLECTIONS.http, {
        requestDelta,
        requestRate: (requestDelta ?? 0) / intervalSeconds,
      }, timestamp);
    } catch (err) {
      this.logger.warn({ err }, "Failed to sample HTTP metrics");
    }
  }

  // ─── Private Helpers ─────────────────────────────────────────────────────────

  /**
   * Initialize live collections with retention. Called once on first sample.
   */
  private initializeLiveCollections(): void {
    const retentionDays = this.config.liveRetentionMinutes / (60 * 24);

    for (const collectionName of Object.values(LIVE_COLLECTIONS)) {
      try {
        this.dataStore.createCollection(collectionName, undefined, retentionDays);
      } catch {
        // Collection may already exist — that's fine
      }
    }

    this.collectionsInitialized = true;
  }

  /**
   * Read the total value of a counter metric (summing across all label combinations).
   */
  private async readCounterValue(metricName: string): Promise<number> {
    const metric = this.registry.getSingleMetric(metricName);
    if (!metric) {
      return 0;
    }

    const data = await (metric as unknown as MetricWithGet).get();
    if (!data || !data.values || data.values.length === 0) {
      return 0;
    }

    // Sum across all label combinations
    let total = 0;
    for (const entry of data.values) {
      total += entry.value;
    }
    return total;
  }

  /** Both totals must describe the same snapshot of the labelled counter. */
  private async readAutomationCounts(): Promise<{ executions: number; errors: number }> {
    const metric = this.registry.getSingleMetric(METRIC_NAMES.automationExecutions);
    const data = metric && await (metric as unknown as MetricWithGet).get();
    let executions = 0;
    let errors = 0;
    for (const entry of data?.values ?? []) {
      executions += entry.value;
      if (entry.labels?.status === "error") errors += entry.value;
    }
    return { executions, errors };
  }

  /**
   * Read the value of a gauge metric. Returns defaultValue if metric not found.
   */
  private async readGaugeValue(metricName: string, defaultValue: number): Promise<number> {
    const metric = this.registry.getSingleMetric(metricName);
    if (!metric) {
      return defaultValue;
    }

    const data = await (metric as unknown as MetricWithGet).get();
    if (!data || !data.values || data.values.length === 0) {
      return defaultValue;
    }

    // For gauges, return the first (or only) value
    return data.values[0].value;
  }

  /**
   * Write to DataStore with error handling — logs and continues on failure.
   */
  private safeWrite(collection: string, payload: Record<string, unknown>, timestamp?: number): void {
    try {
      this.dataStore.write(collection, payload, { timestamp });
    } catch (err) {
      this.logger.warn({ err, collection }, "Failed to write metrics to DataStore collection");
    }
  }

  private runScheduledAggregation(): void {
    try {
      this.aggregateOnce();
    } catch (err) {
      this.logger.error({ err }, "Scheduled metrics aggregation failed");
    }
  }

  /** Finalize elapsed windows after any coincident sampling tick has settled. */
  aggregateOnce(): void {
    if (!this.dataStore.isEnabled()) {
      this.logger.warn("DataStore is disabled — skipping aggregation cycle");
      return;
    }
    if (this.sampling) {
      this.aggregationRequested = true;
      return;
    }
    // Node may run the aggregation timer before a sample due at the exact
    // same millisecond. Allow the inclusive final millisecond to finish.
    // Use this same instant for alignment so we cannot cross the boundary
    // between checking the clock and selecting the windows to commit.
    const now = Date.now();
    if (this.isRunning() && now % this.config.aggregationIntervalMs === 0) {
      this.boundaryTimer ??= setTimeout(() => {
        this.boundaryTimer = null;
        this.runScheduledAggregation();
      }, 1);
      return;
    }
    this.aggregateClosedWindows(now);
  }

  private aggregateClosedWindows(now: number, startupCleanup?: () => void): void {
    const through = alignToWindow(now, this.config.aggregationIntervalMs);
    const summarize = {
      system: (samples: Sample[]) => this.aggregateSystem(samples),
      mqtt: (samples: Sample[]) => this.aggregateMqtt(samples),
      automations: (samples: Sample[]) => this.aggregateAutomations(samples),
      http: (samples: Sample[]) => this.aggregateHttp(samples),
    };
    // Snapshot only summaries. Startup retention can remove their source rows,
    // while writing before cleanup could evict an unrelated record at capacity.
    const pending = new Map<string, Array<Record<string, unknown> & { timestamp: number }>>();
    for (const key of Object.keys(summarize) as Array<keyof typeof summarize>) {
      const live = LIVE_COLLECTIONS[key];
      const history = HISTORY_COLLECTIONS[key];
      try {
        const windows = closedWindows(this.dataStore, this.config, live, history, through, now);
        if (windows.size) pending.set(history, Array.from(windows, ([end, samples]) => ({
          ...summarize[key](samples),
          timestamp: end,
          coverage: windowCoverage(samples, end, this.config, key),
        })));
      } catch (err) {
        this.logger.error({ err, collection: live }, "Aggregation failed for metrics series");
      }
    }

    startupCleanup?.();
    for (const [collection, rows] of pending) {
      let windowEnd: number | undefined;
      try {
        const days = this.dataStore.getCollectionRetentionDays(collection);
        const cutoff = days === null ? -Infinity : Date.now() - days * 86_400_000;
        for (const row of rows) {
          windowEnd = row.timestamp;
          if (windowEnd < cutoff) continue;
          this.dataStore.write(collection, row, { timestamp: windowEnd });
        }
      } catch (err) {
        // Do not advance this series past a rejected window. A later pass can
        // use only surviving observations and will report their coverage.
        this.logger.error({ err, collection, windowEnd }, "Failed to persist metrics history");
      }
    }
  }

  /**
   * Collect spike results for multiple fields into a single spikes object.
   * Returns null if no spikes detected for any field.
   */
  private collectSpikes(
    samples: Sample[],
    fields: string[],
  ): Record<string, { at: number; value: number }> | null {
    const spikes: Record<string, { at: number; value: number }> = {};

    for (const field of fields) {
      const timestampedValues = samples.map((s) => ({
        timestamp: s.timestamp,
        value: Number(s.payload[field] ?? 0),
      }));

      const spike = detectSpikes(timestampedValues);
      if (spike !== null) {
        spikes[field] = spike;
      }
    }

    return Object.keys(spikes).length > 0 ? spikes : null;
  }

  /**
   * Aggregate system metrics: avgMemoryMb, peakMemoryMb, avgEventLoopLagMs, peakEventLoopLagMs
   */
  private aggregateSystem(samples: Sample[]) {
    const memoryValues = samples.map((s) => Number(s.payload.memoryUsageMb ?? 0));
    const eventLoopValues = samples.map((s) => Number(s.payload.eventLoopLagMs ?? 0));

    const memoryAgg = computeAggregate(memoryValues);
    const eventLoopAgg = computeAggregate(eventLoopValues);

    const spikes = this.collectSpikes(samples, ["memoryUsageMb", "eventLoopLagMs"]);

    return {
      avgMemoryMb: memoryAgg.avg,
      peakMemoryMb: memoryAgg.peak,
      avgEventLoopLagMs: eventLoopAgg.avg,
      peakEventLoopLagMs: eventLoopAgg.peak,
      spikes,
    };
  }

  /**
   * Aggregate MQTT metrics: avgMessagesPerSec, peakMessagesPerSec, connectedPct
   */
  private aggregateMqtt(samples: Sample[]) {
    const rateValues = samples.map((s) => Number(s.payload.messagesReceivedRate ?? 0));
    const rateAgg = computeAggregate(rateValues);

    // connectedPct = (count of samples where connected === 1) / total × 100
    const connectedCount = samples.filter((s) => Number(s.payload.connected) === 1).length;
    const connectedPct = (connectedCount / samples.length) * 100;

    const spikes = this.collectSpikes(samples, ["messagesReceivedRate"]);

    return {
      avgMessagesPerSec: rateAgg.avg,
      peakMessagesPerSec: rateAgg.peak,
      connectedPct,
      spikes,
    };
  }

  /**
   * Aggregate automations metrics: totalExecutions, totalErrors, avgActiveRules
   */
  private aggregateAutomations(samples: Sample[]) {
    const interval = this.config.samplingIntervalMs / 1000;
    const totalExecutions = counterTotal(samples, "execution", interval);
    const totalErrors = counterTotal(samples, "error", interval);

    // avgActiveRules = avg of activeRules values
    const activeRulesValues = samples.map((s) => Number(s.payload.activeRules ?? 0));
    const activeRulesAgg = computeAggregate(activeRulesValues);

    const spikes = this.collectSpikes(samples, ["executionRate", "errorRate", "activeRules"]);

    return {
      totalExecutions,
      totalErrors,
      avgActiveRules: activeRulesAgg.avg,
      spikes,
    };
  }

  /**
   * Aggregate HTTP metrics: totalRequests, avgResponseMs
   */
  private aggregateHttp(samples: Sample[]) {
    const totalRequests = counterTotal(samples, "request", this.config.samplingIntervalMs / 1000);

    // avgResponseMs = 0 (no response time metric available yet, placeholder)
    const avgResponseMs = 0;

    const spikes = this.collectSpikes(samples, ["requestRate"]);

    return {
      totalRequests,
      avgResponseMs,
      spikes,
    };
  }
}
