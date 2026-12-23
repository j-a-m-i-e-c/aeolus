/**
 * Execution History — in-memory ring buffer backed by optional SQLite persistence.
 *
 * Records every automation execution for debugging. Capped at a configurable
 * number of entries (default 200) in-memory. When a database is provided,
 * entries are written through to SQLite for durability across restarts and the
 * buffer is pre-populated from the most recent rows on construction.
 */

import type { Database as DatabaseType } from "better-sqlite3";
import type { CommandLifecycleState } from "../core/types.js";
import type { SandboxFailureReason } from "./sandbox.js";

export interface ExecutionLogEntry {
  id: string;
  ruleId: string;
  ruleName: string;
  ruleType: "form" | "script";
  triggerTopic: string;
  actions: Array<{
    type: string;
    target: string;
    success: boolean;
    error?: string;
    /** Categorized script-failure cause (script rules only). Additive — optional. */
    reason?: SandboxFailureReason;
    /** Final command lifecycle state (device commands). Additive — optional. */
    lifecycleState?: CommandLifecycleState;
  }>;
  duration: number; // ms
  timestamp: number;
  /** The deployment generation the execution ran (F2-D2). Absent on older records and form rules. */
  deploymentGeneration?: number;
  /**
   * Execution-level outcome recorded by the Execution_Owner
   * (unified-command-boundary Req 5.5, 8.1). Additive — optional so existing
   * writers/readers are unaffected.
   */
  success?: boolean;
  /**
   * Execution-level failure description; present iff `success === false`
   * (unified-command-boundary Req 5.6). Additive — optional.
   */
  failureReason?: string;
}

export interface ExecutionLogQueryOptions {
  ruleId?: string;
  limit?: number;
  offset?: number;
  /** Only return entries newer than this epoch-ms timestamp. */
  since?: number;
}

export class ExecutionLog {
  private entries: ExecutionLogEntry[] = [];
  private readonly maxEntries: number;
  private readonly db?: DatabaseType;

  private readonly persist?: (entry: ExecutionLogEntry) => void;
  private hasGeneration = false;

  constructor(maxEntries = 200, db?: DatabaseType) {
    this.maxEntries = maxEntries;
    this.db = db;

    if (this.db) {
      // Migration 027 adds deployment_generation; an older schema is written without it.
      this.hasGeneration = (this.db.prepare("PRAGMA table_info(execution_history)").all() as Array<{ name: string }>).some((c) => c.name === "deployment_generation");
      const insert = this.db.prepare(this.hasGeneration
        ? `INSERT OR REPLACE INTO execution_history
            (id, rule_id, rule_name, rule_type, trigger_topic, success, failure_reason, duration_ms, actions, timestamp, deployment_generation)
          VALUES
            (@id, @ruleId, @ruleName, @ruleType, @triggerTopic, @success, @failureReason, @durationMs, @actions, @timestamp, @deploymentGeneration)`
        : `INSERT OR REPLACE INTO execution_history
            (id, rule_id, rule_name, rule_type, trigger_topic, success, failure_reason, duration_ms, actions, timestamp)
          VALUES
            (@id, @ruleId, @ruleName, @ruleType, @triggerTopic, @success, @failureReason, @durationMs, @actions, @timestamp)`);
      this.persist = this.db.transaction((entry: ExecutionLogEntry) => {
        const result = insert.run({
          id: entry.id,
          ruleId: entry.ruleId,
          ruleName: entry.ruleName,
          ruleType: entry.ruleType,
          triggerTopic: entry.triggerTopic,
          success: entry.success === undefined ? 1 : entry.success ? 1 : 0,
          failureReason: entry.failureReason ?? null,
          durationMs: entry.duration,
          actions: JSON.stringify(entry.actions),
          timestamp: entry.timestamp,
          ...(this.hasGeneration ? { deploymentGeneration: entry.deploymentGeneration ?? null } : {}),
        });
        if (result.changes !== 1) throw new Error("Execution history insert did not take effect");
      });
      this.loadFromDb();
    }
  }

  /** Only evict an older entry after the database accepted the new one. */
  push(entry: ExecutionLogEntry): void {
    this.persist?.(entry);
    if (this.entries.length >= this.maxEntries) {
      this.entries.shift();
    }
    this.entries.push(entry);
  }

  /** Return the most recent entries (newest first) from the in-memory buffer. */
  list(limit?: number): ExecutionLogEntry[] {
    const reversed = [...this.entries].reverse();
    if (limit !== undefined && limit >= 0) {
      return reversed.slice(0, limit);
    }
    return reversed;
  }

  /** Return all entries for a given rule ID (newest first) from the in-memory buffer. */
  getByRuleId(ruleId: string): ExecutionLogEntry[] {
    return [...this.entries].filter((e) => e.ruleId === ruleId).reverse();
  }

  /**
   * Query historical entries from SQLite with optional filtering.
   * Falls back to in-memory buffer if no database is available.
   */
  query(options: ExecutionLogQueryOptions = {}): ExecutionLogEntry[] {
    if (!this.db) {
      // Fallback: filter in-memory entries
      let results = [...this.entries].reverse();
      if (options.ruleId) {
        results = results.filter((e) => e.ruleId === options.ruleId);
      }
      if (options.since !== undefined) {
        results = results.filter((e) => e.timestamp >= options.since!);
      }
      const offset = options.offset ?? 0;
      const limit = options.limit ?? results.length;
      return results.slice(offset, offset + limit);
    }

    let sql = "SELECT * FROM execution_history WHERE 1=1";
    const params: Record<string, unknown> = {};

    if (options.ruleId) {
      sql += " AND rule_id = @ruleId";
      params.ruleId = options.ruleId;
    }
    if (options.since !== undefined) {
      sql += " AND timestamp >= @since";
      params.since = options.since;
    }

    sql += " ORDER BY timestamp DESC";

    if (options.limit !== undefined) {
      sql += " LIMIT @limit";
      params.limit = options.limit;
    }
    if (options.offset !== undefined) {
      sql += " OFFSET @offset";
      params.offset = options.offset;
    }

    const rows = this.db.prepare(sql).all(params) as Array<{
      id: string;
      rule_id: string;
      rule_name: string;
      rule_type: string;
      trigger_topic: string;
      success: number;
      failure_reason: string | null;
      duration_ms: number;
      actions: string;
      timestamp: number;
      deployment_generation?: number | null;
    }>;

    return rows.map((row) => this.rowToEntry(row));
  }

  /**
   * Pre-populate the in-memory ring buffer with the most recent entries from SQLite.
   * Called at construction when a database is provided.
   */
  loadFromDb(): void {
    if (!this.db) return;

    const rows = this.db
      .prepare(
        `SELECT * FROM execution_history ORDER BY timestamp DESC LIMIT @limit`,
      )
      .all({ limit: this.maxEntries }) as Array<{
      id: string;
      rule_id: string;
      rule_name: string;
      rule_type: string;
      trigger_topic: string;
      success: number;
      failure_reason: string | null;
      duration_ms: number;
      actions: string;
      timestamp: number;
      deployment_generation?: number | null;
    }>;

    // Rows come newest-first; reverse to fill buffer in chronological order
    this.entries = rows.reverse().map((row) => this.rowToEntry(row));
  }

  /**
   * Delete rows older than `maxAgeDays` from the SQLite table.
   *
   * @returns the number of rows deleted. No-op (0) if no database is available.
   */
  enforceRetention(maxAgeDays: number): number {
    if (!this.db) return 0;

    const cutoff = Date.now() - maxAgeDays * 24 * 60 * 60 * 1000;
    return this.db.prepare("DELETE FROM execution_history WHERE timestamp < @cutoff").run({ cutoff }).changes;
  }

  /** Convert a raw database row to an ExecutionLogEntry. */
  private rowToEntry(row: {
    id: string;
    rule_id: string;
    rule_name: string;
    rule_type: string;
    trigger_topic: string;
    success: number;
    failure_reason: string | null;
    duration_ms: number;
    actions: string;
    timestamp: number;
    deployment_generation?: number | null;
  }): ExecutionLogEntry {
    return {
      id: row.id,
      ruleId: row.rule_id,
      ruleName: row.rule_name,
      ruleType: row.rule_type as "form" | "script",
      triggerTopic: row.trigger_topic,
      actions: JSON.parse(row.actions),
      duration: row.duration_ms,
      timestamp: row.timestamp,
      success: row.success === 1,
      failureReason: row.failure_reason ?? undefined,
      ...(row.deployment_generation != null ? { deploymentGeneration: row.deployment_generation } : {}),
    };
  }
}
