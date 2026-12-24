import { AsyncLocalStorage } from "node:async_hooks";
import logger from "../logger.js";
import type { CommandResult } from "./execution-types.js";

interface ReceiptSlot {
  result?: CommandResult;
  closed?: boolean;
}

/** Each execution owns its slots in issue order, independent of completion order. */
export class CommandResultCollector {
  private readonly buffers = new Map<string, ReceiptSlot[]>();
  readonly context = new AsyncLocalStorage<string>();

  open(executionId: string): void {
    this.buffers.set(executionId, []);
  }

  /**
   * Reserve before calling a handler. The callback owns only this slot, so a
   * stalled command cannot retain the other receipts or write into another run.
   */
  reserve(executionId = this.context.getStore()): (result: CommandResult) => void {
    const buffer = executionId === undefined ? undefined : this.buffers.get(executionId);
    if (!buffer) return () => {};
    const slot: ReceiptSlot = {};
    buffer.push(slot);
    return (result) => {
      if (slot.closed) {
        logger.warn({ executionId, commandId: result.commandId }, "Command settled after automation closed");
        return;
      }
      slot.result ??= result;
    };
  }

  /** Form actions already have a complete result. */
  push(executionId: string, result: CommandResult): void {
    this.buffers.get(executionId)?.push({ result });
  }

  pushCurrent(result: CommandResult): void {
    const executionId = this.context.getStore();
    if (executionId !== undefined) this.push(executionId, result);
  }

  /** Only actual receipts belong in history. A deadline is a run-level outcome. */
  close(executionId: string): CommandResult[] {
    const slots = this.buffers.get(executionId) ?? [];
    this.buffers.delete(executionId);
    const results: CommandResult[] = [];
    for (const slot of slots) {
      slot.closed = true;
      if (slot.result !== undefined) results.push(slot.result);
    }
    return results;
  }
}
