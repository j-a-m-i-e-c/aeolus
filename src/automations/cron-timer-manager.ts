// src/automations/cron-timer-manager.ts — Per-rule cron timer management

import cron from "node-cron";
import { isValidCron } from "./cron-utils.js";
import logger from "../logger.js";

export class CronTimerManager {
  private timers = new Map<string, cron.ScheduledTask>();

  /** Start a cron timer for a rule. Returns false if expression is invalid. */
  start(ruleId: string, expression: string, onFire: () => void | Promise<void>): boolean {
    if (!isValidCron(expression)) {
      logger.warn({ ruleId, expression }, "Invalid cron expression — skipping timer");
      return false;
    }
    this.stop(ruleId); // Stop existing timer if any
    const task = cron.schedule(expression, () => {
      // A due tick can already be queued when the scheduler is destroyed.
      return this.timers.get(ruleId) === task ? onFire() : undefined;
    });
    this.timers.set(ruleId, task);
    return true;
  }

  /** Stop and remove a timer for a rule. No-op if no timer exists. */
  stop(ruleId: string): void {
    const task = this.timers.get(ruleId);
    if (!task) return;
    this.timers.delete(ruleId);
    void this.destroy(ruleId, task);
  }

  private async destroy(ruleId: string, task: cron.ScheduledTask): Promise<void> {
    try {
      // stop() pauses the timer but leaves its handler in node-cron's registry.
      await task.destroy();
    } catch (err) {
      logger.error({ ruleId, err }, "Failed to destroy cron timer");
    }
  }

  /** Check if a rule has an active timer */
  has(ruleId: string): boolean {
    return this.timers.has(ruleId);
  }

  /** Stop all timers (used on engine shutdown) */
  stopAll(): void {
    for (const ruleId of this.timers.keys()) this.stop(ruleId);
  }

  /** Get count of active timers */
  get size(): number {
    return this.timers.size;
  }
}
