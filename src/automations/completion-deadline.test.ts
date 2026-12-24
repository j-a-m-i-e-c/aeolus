import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { completedBeforeDeadline } from "./completion-deadline.js";

describe("shared completion deadline", () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["performance", "setTimeout", "clearTimeout"] });
  });
  afterEach(() => { vi.useRealTimers(); });

  it("leaves the command drain only the time remaining after Logic", async () => {
    const body = new Promise<void>(resolve => setTimeout(resolve, 20));
    const pending = new Set([new Promise<void>(() => {})]);
    const settled = vi.fn();
    const result = completedBeforeDeadline(body, pending, performance.now() + 30);
    void result.then(settled);
    await vi.advanceTimersByTimeAsync(29);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("waits for work added during the drain and clears the timer on success", async () => {
    const pending = new Set<Promise<void>>();
    const first = new Promise<void>(resolve => setTimeout(resolve, 5));
    pending.add(first);
    void first.then(() => {
      pending.delete(first);
      const second = new Promise<void>(resolve => setTimeout(resolve, 5));
      pending.add(second);
      void second.then(() => pending.delete(second));
    });
    const settled = vi.fn();
    const result = completedBeforeDeadline(Promise.resolve(), pending, performance.now() + 30);
    void result.then(settled);
    await vi.advanceTimersByTimeAsync(9);
    expect(settled).not.toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1);
    expect(await result).toBe(true);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("rejects a late completion even if the timer callback has not run", async () => {
    const now = performance.now();
    const result = completedBeforeDeadline(Promise.resolve(), new Set(), now + 30);
    const clock = vi.spyOn(performance, "now").mockReturnValue(now + 30);
    try {
      expect(await result).toBe(false);
      expect(await completedBeforeDeadline(Promise.resolve(), new Set(), now + 30)).toBe(false);
      expect(vi.getTimerCount()).toBe(0);
    } finally {
      clock.mockRestore();
    }
  });
});
