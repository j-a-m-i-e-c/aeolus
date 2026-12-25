// src/automations/execution-gate.test.ts — Unit tests for ExecutionGate

import { describe, it, expect, vi } from "vitest";
import { ExecutionGate } from "./execution-gate.js";
import type { ExecutionRequest } from "./execution-gate.js";

function makeRequest(overrides: Partial<ExecutionRequest> = {}): ExecutionRequest {
  return {
    ruleId: overrides.ruleId ?? "rule-1",
    deviceId: overrides.deviceId ?? "device-1",
    topic: overrides.topic ?? "sensors/temp",
    // Forwarded rather than defaulted: its absence is what marks a request as a
    // discrete occurrence, so the helper has to be able to express both.
    coalesceKey: overrides.coalesceKey,
    onError: overrides.onError,
    execute: overrides.execute ?? (() => new Promise(() => {})), // never resolves by default
  };
}

// The public hooks are void callbacks, but a JavaScript observer can return
// a rejected promise. Pass the actual result through to notifySafely for it to await.
function failingObserver(mode: "throw" | "reject", message: string) {
  return vi.fn((): unknown => {
    const error = new Error(message);
    if (mode === "throw") throw error;
    return Promise.reject(error);
  });
}

describe("ExecutionGate", () => {
  describe("submit — admission", () => {
    it("admits immediately when below maxActive", () => {
      const gate = new ExecutionGate({ maxActive: 2 });
      const result = gate.submit(makeRequest());
      expect(result.status).toBe("admitted");
      expect((result as { handle: string }).handle).toBeDefined();
    });

    it("returns a unique handle per admitted request", () => {
      const gate = new ExecutionGate({ maxActive: 5 });
      const r1 = gate.submit(makeRequest({ ruleId: "r1", deviceId: "d1" }));
      const r2 = gate.submit(makeRequest({ ruleId: "r2", deviceId: "d2" }));
      expect(r1.status).toBe("admitted");
      expect(r2.status).toBe("admitted");
      expect((r1 as { handle: string }).handle).not.toBe((r2 as { handle: string }).handle);
    });
  });

  describe("submit — queueing", () => {
    it("queues when at maxActive capacity", () => {
      const gate = new ExecutionGate({ maxActive: 1, maxQueuePerRule: 3 });
      gate.submit(makeRequest({ ruleId: "r1", deviceId: "d1" }));
      const r2 = gate.submit(makeRequest({ ruleId: "r1", deviceId: "d2", topic: "sensors/humidity" }));
      expect(r2.status).toBe("queued");
    });

    it("queues up to maxQueuePerRule entries", () => {
      const gate = new ExecutionGate({ maxActive: 1, maxQueuePerRule: 2 });
      gate.submit(makeRequest({ ruleId: "r1", deviceId: "d1" }));
      const q1 = gate.submit(makeRequest({ ruleId: "r1", deviceId: "d2", topic: "t2" }));
      const q2 = gate.submit(makeRequest({ ruleId: "r1", deviceId: "d3", topic: "t3" }));
      expect(q1.status).toBe("queued");
      expect(q2.status).toBe("queued");
    });
  });

  describe("submit — state coalescing", () => {
    it("keeps only the latest queued state for one coalesce key", async () => {
      const gate = new ExecutionGate({ maxActive: 1, maxQueuePerRule: 3 });
      const executed: string[] = [];
      let release!: () => void;
      const blocker = new Promise<void>((resolve) => { release = resolve; });

      const a = gate.submit(makeRequest({ coalesceKey: "rule-1:device-1:state", execute: async () => { executed.push("A"); await blocker; } }));
      const b = gate.submit(makeRequest({ coalesceKey: "rule-1:device-1:state", execute: async () => { executed.push("B"); } }));
      const c = gate.submit(makeRequest({ coalesceKey: "rule-1:device-1:state", execute: async () => { executed.push("C"); } }));
      const d = gate.submit(makeRequest({ coalesceKey: "rule-1:device-1:state", execute: async () => { executed.push("D"); } }));

      expect(a.status).toBe("admitted");
      expect(b.status).toBe("queued");
      expect(c.status).toBe("coalesced");
      expect(d.status).toBe("coalesced");
      release();
      await new Promise((resolve) => setTimeout(resolve, 20));
      expect(executed).toEqual(["A", "D"]);
    });

    it("keeps one source serial when another slot opens and the only queued key is active", async () => {
      const gate = new ExecutionGate({ maxActive: 2 });
      let finishA!: () => void;
      let finishB!: () => void;
      const a = new Promise<void>((resolve) => { finishA = resolve; });
      const b = new Promise<void>((resolve) => { finishB = resolve; });
      const stale = vi.fn(async () => {});
      const latest = vi.fn(async () => {});

      gate.submit(makeRequest({ coalesceKey: "A", execute: () => a }));
      gate.submit(makeRequest({ deviceId: "b", coalesceKey: "B", execute: () => b }));
      expect(gate.submit(makeRequest({ coalesceKey: "A", execute: stale })).status).toBe("queued");
      finishB();
      await b;
      expect(stale).not.toHaveBeenCalled();
      expect(gate.stats()).toEqual({ activeCount: 1, queueDepths: { "rule-1": 1 } });
      expect(gate.submit(makeRequest({ coalesceKey: "A", execute: latest })).status).toBe("coalesced");

      finishA();
      await a;
      expect(stale).not.toHaveBeenCalled();
      expect(latest).toHaveBeenCalledTimes(1);
      await gate.waitForIdle("rule-1", 100);
      expect(gate.stats()).toEqual({ activeCount: 0, queueDepths: {} });
    });

    it("promotes the oldest runnable request past a blocked key without losing queue order", () => {
      const gate = new ExecutionGate({ maxActive: 2 });
      const ran: string[] = [];
      const request = (id: string, key?: string) => makeRequest({
        deviceId: id, coalesceKey: key, execute: () => new Promise<void>(() => { ran.push(id); }),
      });
      const a = gate.submit(request("a", "A"));
      const b = gate.submit(request("b", "B"));
      if (a.status !== "admitted" || b.status !== "admitted") throw new Error("Expected two slots");
      gate.submit(request("a", "A"));
      gate.submit(request("c", "C"));
      gate.submit(request("d"));
      gate.complete(b.handle);
      expect(ran).toEqual(["a", "b", "c"]);
      gate.complete(a.handle);
      expect(ran).toEqual(["a", "b", "c", "a"]);
      expect(gate.stats().queueDepths).toEqual({ "rule-1": 1 });
    });

    it("does not coalesce discrete requests that have no coalesce key", () => {
      const gate = new ExecutionGate({ maxActive: 1, maxQueuePerRule: 3 });
      gate.submit(makeRequest({ ruleId: "events", deviceId: "event-a", topic: "event/a" }));
      expect(gate.submit(makeRequest({ ruleId: "events", deviceId: "event-b", topic: "event/b" })).status).toBe("queued");
      expect(gate.submit(makeRequest({ ruleId: "events", deviceId: "event-c", topic: "event/c" })).status).toBe("queued");
      expect(gate.stats().queueDepths.events).toBe(2);
    });
  });

  describe("submit — drop on overflow", () => {
    it.each(["throw", "reject"] as const)("keeps decisions intact when observers %s", async mode => {
      const fail = failingObserver(mode, "observer failed");
      const gate = new ExecutionGate({ maxActive: 1, maxQueuePerRule: 1 }, { onDrop: fail, onSuppress: fail });
      gate.submit(makeRequest({ coalesceKey: "k" }));
      gate.submit(makeRequest({ deviceId: "queued" }));
      expect(gate.submit(makeRequest({ deviceId: "queued" })).status).toBe("suppressed");
      expect(gate.submit(makeRequest({ deviceId: "other" })).status).toBe("dropped");
      expect(gate.submit(makeRequest({ deviceId: "last", coalesceKey: "k" })).status).toBe("dropped");
      expect(fail).toHaveBeenCalledTimes(3);
      await Promise.resolve();
      expect(gate.stats()).toEqual({ activeCount: 1, queueDepths: { "rule-1": 1 } });
    });

    it("drops when queue is full for a given rule", () => {
      const onDrop = vi.fn();
      const gate = new ExecutionGate({ maxActive: 1, maxQueuePerRule: 1 }, { onDrop });
      gate.submit(makeRequest({ ruleId: "r1", deviceId: "d1" }));
      gate.submit(makeRequest({ ruleId: "r1", deviceId: "d2", topic: "t2" }));
      const dropped = gate.submit(makeRequest({ ruleId: "r1", deviceId: "d3", topic: "t3" }));
      expect(dropped).toEqual({ status: "dropped", reason: "queue_full" });
      expect(onDrop).toHaveBeenCalledWith("r1", "d3", "t3");
    });
    it("does not report a drop whose caller reports its own (F3-E2-C4)", () => {
      const onDrop = vi.fn();
      const gate = new ExecutionGate({ maxActive: 1, maxQueuePerRule: 1 }, { onDrop });
      gate.submit(makeRequest({ ruleId: "r1", deviceId: "d1" }));
      gate.submit(makeRequest({ ruleId: "r1", deviceId: "d2", topic: "t2" }));
      expect(gate.submit({ ...makeRequest({ ruleId: "r1", deviceId: "d3", topic: "t3" }), reportsOwnDrops: true })).toEqual({ status: "dropped", reason: "queue_full" });
      expect(onDrop).not.toHaveBeenCalled();
      expect(gate.submit(makeRequest({ ruleId: "r1", deviceId: "d4", topic: "t4" })).status).toBe("dropped");
      expect(onDrop).toHaveBeenCalledTimes(1);
    });
    it("does not report a coalescing drop whose caller reports its own", () => {
      const onDrop = vi.fn();
      const gate = new ExecutionGate({ maxActive: 1, maxQueuePerRule: 1 }, { onDrop });
      expect(gate.submit(makeRequest({ ruleId: "r", deviceId: "a", coalesceKey: "k" })).status).toBe("admitted");
      expect(gate.submit(makeRequest({ ruleId: "r", deviceId: "b", coalesceKey: "m" })).status).toBe("queued");
      expect(gate.submit({ ...makeRequest({ ruleId: "r", deviceId: "c", coalesceKey: "k" }), reportsOwnDrops: true }).status).toBe("dropped");
      expect(onDrop).not.toHaveBeenCalled();
      expect(gate.submit(makeRequest({ ruleId: "r", deviceId: "d", coalesceKey: "k" })).status).toBe("dropped");
      expect(onDrop).toHaveBeenCalledTimes(1);
    });
  });

  describe("submit — duplicate suppression", () => {
    it("suppresses when an identical dedup key is already active", () => {
      const onSuppress = vi.fn();
      const gate = new ExecutionGate({ maxActive: 5 }, { onSuppress });
      gate.submit(makeRequest({ ruleId: "r1", deviceId: "d1", topic: "t1" }));
      const dup = gate.submit(makeRequest({ ruleId: "r1", deviceId: "d1", topic: "t1" }));
      expect(dup).toEqual({ status: "suppressed", reason: "duplicate" });
      expect(onSuppress).toHaveBeenCalledWith("r1", "d1", "t1");
    });

    it("suppresses when an identical dedup key is already queued", () => {
      const onSuppress = vi.fn();
      const gate = new ExecutionGate({ maxActive: 1, maxQueuePerRule: 3 }, { onSuppress });
      gate.submit(makeRequest({ ruleId: "r1", deviceId: "d1", topic: "t1" }));
      gate.submit(makeRequest({ ruleId: "r1", deviceId: "d2", topic: "t2" })); // queued
      const dup = gate.submit(makeRequest({ ruleId: "r1", deviceId: "d2", topic: "t2" }));
      expect(dup).toEqual({ status: "suppressed", reason: "duplicate" });
      expect(onSuppress).toHaveBeenCalledWith("r1", "d2", "t2");
    });
  });

  describe("escaped execution failures", () => {
    it.each([
      ["admitted", "throw"], ["admitted", "reject"],
      ["queued", "throw"], ["queued", "reject"],
    ])("%s execution with a synchronous throw or rejection (%s) reports once and frees its key", async (status, mode) => {
      const report = vi.fn();
      const gate = new ExecutionGate({ maxActive: 1 }, { onError: report });
      const error = new Error("history unavailable");
      const settle = vi.fn();
      const execute = vi.fn(() => {
        if (mode === "throw") throw error;
        return Promise.reject(error);
      });
      let release!: () => void;
      if (status === "queued") {
        gate.submit(makeRequest({ deviceId: "blocker", execute: () => new Promise<void>(r => { release = r; }) }));
      }
      expect(gate.submit(makeRequest({ execute, onError: settle })).status).toBe(status);
      if (status === "queued") release();
      await expect(gate.waitForIdle("rule-1", 500)).resolves.toEqual({ idle: true, running: 0 });
      expect(execute).toHaveBeenCalledOnce();
      expect(settle.mock.calls).toEqual([[error]]);
      expect(report.mock.calls).toEqual([["rule-1", error]]);
      expect(gate.stats()).toEqual({ activeCount: 0, queueDepths: {} });
      // An explicit new request may reuse the failed execution's key.
      expect(gate.submit(makeRequest()).status).toBe("admitted");
    });

    it("drains the next request even when failure hooks throw or reject", async () => {
      const report = failingObserver("reject", "logging failed");
      const settle = vi.fn(() => { throw new Error("caller failed"); });
      const gate = new ExecutionGate({ maxActive: 1 }, { onError: report });
      const complete = vi.spyOn(gate, "complete");
      const next = vi.fn(async () => {});
      gate.submit(makeRequest({ execute: async () => { throw new Error("action failed"); }, onError: settle }));
      expect(gate.submit(makeRequest({ deviceId: "next", execute: next })).status).toBe("queued");
      await expect(gate.waitForIdle("rule-1", 500)).resolves.toEqual({ idle: true, running: 0 });
      expect(settle).toHaveBeenCalledOnce();
      expect(report).toHaveBeenCalledOnce();
      expect(next).toHaveBeenCalledOnce();
      expect(complete).toHaveBeenCalledTimes(2);
    });
  });

  describe("complete — slot release and drain", () => {
    it("keeps the current slot and queue intact for unknown and already completed handles", async () => {
      const gate = new ExecutionGate({ maxActive: 1 });
      const first = gate.submit(makeRequest({ execute: async () => {} }));
      if (first.status !== "admitted") throw new Error("Expected the first request to start");
      await expect(gate.waitForIdle("rule-1", 500)).resolves.toMatchObject({ idle: true });

      let release!: () => void;
      const running = new Promise<void>(resolve => { release = resolve; });
      const next = vi.fn(async () => {});
      expect(gate.submit(makeRequest({ execute: () => running })).status).toBe("admitted");
      expect(gate.submit(makeRequest({ deviceId: "next", execute: next })).status).toBe("queued");
      gate.complete("nonexistent-handle");
      gate.complete(first.handle);
      expect(gate.stats()).toEqual({ activeCount: 1, queueDepths: { "rule-1": 1 } });
      expect(next).not.toHaveBeenCalled();

      release();
      await expect(gate.waitForIdle("rule-1", 500)).resolves.toMatchObject({ idle: true });
      expect(next).toHaveBeenCalledOnce();
    });

    it("frees a slot and promotes the oldest queued entry", async () => {
      const gate = new ExecutionGate({ maxActive: 1, maxQueuePerRule: 3 });

      // Admitted first
      let resolve1!: () => void;
      const p1 = new Promise<void>((r) => { resolve1 = r; });
      const r1 = gate.submit(makeRequest({
        ruleId: "r1",
        deviceId: "d1",
        topic: "t1",
        execute: () => p1,
      }));
      expect(r1.status).toBe("admitted");

      // Queued second — this one never resolves so it stays active after drain
      const executeSpy = vi.fn(() => new Promise<void>(() => {}));
      const r2 = gate.submit(makeRequest({
        ruleId: "r1",
        deviceId: "d2",
        topic: "t2",
        execute: executeSpy,
      }));
      expect(r2.status).toBe("queued");

      // Complete the first — should drain the second into active
      resolve1();
      await p1;
      // Allow microtasks to settle (the finally handler fires after p1)
      await new Promise((r) => setTimeout(r, 10));

      expect(executeSpy).toHaveBeenCalled();
      expect(gate.stats().activeCount).toBe(1);
    });

    it("cleans up empty queues from the map after drain", async () => {
      const gate = new ExecutionGate({ maxActive: 1, maxQueuePerRule: 3 });

      let resolve1!: () => void;
      const p1 = new Promise<void>((r) => { resolve1 = r; });
      gate.submit(makeRequest({ ruleId: "r1", deviceId: "d1", topic: "t1", execute: () => p1 }));
      gate.submit(makeRequest({ ruleId: "r1", deviceId: "d2", topic: "t2", execute: () => Promise.resolve() }));

      expect(gate.stats().queueDepths["r1"]).toBe(1);

      resolve1();
      await p1;
      await new Promise((r) => setTimeout(r, 10));

      // After drain, no queue entry remains for r1
      expect(gate.stats().queueDepths["r1"]).toBeUndefined();
    });
  });

  describe("stats", () => {
    it("returns zero state when empty", () => {
      const gate = new ExecutionGate();
      expect(gate.stats()).toEqual({ activeCount: 0, queueDepths: {} });
    });

    it("reflects active count and queue depths", () => {
      const gate = new ExecutionGate({ maxActive: 1, maxQueuePerRule: 5 });
      gate.submit(makeRequest({ ruleId: "r1", deviceId: "d1", topic: "t1" }));
      gate.submit(makeRequest({ ruleId: "r1", deviceId: "d2", topic: "t2" }));
      gate.submit(makeRequest({ ruleId: "r2", deviceId: "d3", topic: "t3" }));

      const stats = gate.stats();
      expect(stats.activeCount).toBe(1);
      expect(stats.queueDepths["r1"]).toBe(1);
      expect(stats.queueDepths["r2"]).toBe(1);
    });
  });

  describe("default config", () => {
    it("uses maxActive=10, maxQueuePerRule=3 when no config provided", () => {
      const gate = new ExecutionGate();
      // Admit 10 requests
      for (let i = 0; i < 10; i++) {
        const r = gate.submit(makeRequest({ ruleId: `r${i}`, deviceId: `d${i}`, topic: `t${i}` }));
        expect(r.status).toBe("admitted");
      }
      // 11th should queue
      const q = gate.submit(makeRequest({ ruleId: "r-extra", deviceId: "d-extra", topic: "t-extra" }));
      expect(q.status).toBe("queued");
    });
  });

  describe("drain promotes oldest across all rules", () => {
    it("promotes the entry with earliest enqueuedAt across multiple rule queues", async () => {
      const gate = new ExecutionGate({ maxActive: 1, maxQueuePerRule: 3 });

      let resolve1!: () => void;
      const p1 = new Promise<void>((r) => { resolve1 = r; });
      gate.submit(makeRequest({ ruleId: "r1", deviceId: "d1", topic: "t1", execute: () => p1 }));

      const executeR2 = vi.fn(() => Promise.resolve());
      const executeR3 = vi.fn(() => Promise.resolve());

      // Queue under two different rules
      gate.submit(makeRequest({ ruleId: "r2", deviceId: "d2", topic: "t2", execute: executeR2 }));
      gate.submit(makeRequest({ ruleId: "r3", deviceId: "d3", topic: "t3", execute: executeR3 }));

      // Complete first — should promote r2 (oldest queued)
      resolve1();
      await p1;
      await new Promise((r) => setTimeout(r, 10));

      expect(executeR2).toHaveBeenCalled();
      // r3 is still queued since maxActive=1 and r2 is now active (resolves instantly though)
      // After r2 resolves, r3 gets promoted too
      await new Promise((r) => setTimeout(r, 10));
      expect(executeR3).toHaveBeenCalled();
    });
  });
});

// F2-D2: a queued request belongs to the source it was submitted for. When that source
// is replaced, disabled or deleted, the request is dropped, never run on superseded code
// and never replayed; running executions are untouched. A drain waits for them.
describe("ExecutionGate superseded requests and idle waits (F2-D2)", () => {
  const settle = () => new Promise((r) => setTimeout(r, 0));
  /** An execution that finishes when `finish` is called. */
  function held() {
    let finish!: () => void;
    const done = new Promise<void>((r) => { finish = r; });
    return { execute: vi.fn(() => done), finish };
  }

  it("drops a request if its eligibility check throws, releases its key and continues draining", async () => {
    const failure = new Error("approval store unavailable");
    const onError = vi.fn(() => { throw new Error("reporter failed"); });
    const gate = new ExecutionGate({ maxActive: 1 }, { onError });
    const running = held();
    const execute = vi.fn(async () => {});
    const onSuperseded = vi.fn();
    const next = vi.fn(async () => {});
    const first = gate.submit(makeRequest({ execute: running.execute }));
    const request = makeRequest({ deviceId: "pending", execute });
    gate.submit({ ...request, isCurrent: () => { throw failure; }, onSuperseded });
    gate.submit(makeRequest({ deviceId: "next", execute: next }));
    if (first.status !== "admitted") throw new Error("expected first request to start");
    gate.complete(first.handle);
    running.finish();
    expect(onError).toHaveBeenCalledWith("rule-1", failure);
    expect(onSuperseded).toHaveBeenCalledTimes(1);
    expect(execute).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
    await expect(gate.waitForIdle("rule-1", 100)).resolves.toEqual({ idle: true, running: 0 });
    expect(gate.submit(request).status).toBe("admitted");
    await gate.waitForIdle("rule-1", 100);
  });

  it("settles the rest of the queue even if a cancellation observer fails", async () => {
    const gate = new ExecutionGate({ maxActive: 1 }, {
      onSupersede: () => { throw new Error("logging failed"); },
    });
    const running = held();
    const first = vi.fn(() => { throw new Error("metrics failed"); });
    const second = vi.fn();
    const third = vi.fn();
    gate.submit(makeRequest({ execute: running.execute }));
    gate.submit({ ...makeRequest({ deviceId: "first" }), onSuperseded: first });
    gate.submit({ ...makeRequest({ deviceId: "second" }), onSuperseded: second });
    gate.submit({ ...makeRequest({ ruleId: "other" }), onSuperseded: third });
    try {
      gate.stop();
      gate.stop();
      for (const hook of [first, second, third]) expect(hook).toHaveBeenCalledTimes(1);
      expect(gate.stats()).toEqual({ activeCount: 1, queueDepths: {} });
    } finally {
      running.finish();
    }
    await expect(gate.waitForIdle("rule-1", 100)).resolves.toEqual({ idle: true, running: 0 });
  });

  it("cannot promote an entry when its recheck stops the gate or a cancellation hook resubmits", async () => {
    const gate = new ExecutionGate({ maxActive: 1 });
    const running = held();
    const execute = vi.fn(async () => {});
    const onSuperseded = vi.fn(() => gate.submit(makeRequest({ deviceId: "late", execute })));
    gate.submit(makeRequest({ execute: running.execute }));
    gate.submit({
      ...makeRequest({ deviceId: "pending", execute }),
      isCurrent: () => { gate.stop(); return true; },
      onSuperseded,
    });
    running.finish();
    await expect(gate.waitForIdle("rule-1", 100)).resolves.toEqual({ idle: true, running: 0 });
    expect(onSuperseded).toHaveBeenCalledTimes(1);
    expect(onSuperseded).toHaveReturnedWith({ status: "dropped", reason: "stopped" });
    expect(execute).not.toHaveBeenCalled();
  });

  it("purge drops a rule's queued requests, settles their callers, and leaves running and other rules' work alone", async () => {
    const onSupersede = vi.fn();
    const gate = new ExecutionGate({ maxActive: 1, maxQueuePerRule: 3 }, { onSupersede });
    const running = held();
    gate.submit(makeRequest({ ruleId: "r1", deviceId: "d0", execute: running.execute }));
    const queued = [vi.fn(() => Promise.resolve()), vi.fn(() => Promise.resolve())];
    const superseded = [vi.fn(), vi.fn()];
    queued.forEach((execute, i) => gate.submit({ ...makeRequest({ ruleId: "r1", deviceId: `d${i + 1}`, execute }), onSuperseded: superseded[i] }));
    const other = vi.fn(() => Promise.resolve());
    gate.submit(makeRequest({ ruleId: "r2", deviceId: "d9", execute: other }));

    expect(gate.purge("r1")).toBe(2);
    expect(gate.purge("r1")).toBe(0);
    expect(superseded.map((fn) => fn.mock.calls.length)).toEqual([1, 1]);
    expect(onSupersede.mock.calls).toEqual([["r1", "d1", "sensors/temp"], ["r1", "d2", "sensors/temp"]]);
    expect(gate.activeCount("r1")).toBe(1);

    running.finish();
    await settle();
    await settle();
    expect(queued.every((fn) => fn.mock.calls.length === 0)).toBe(true);
    expect(other).toHaveBeenCalledOnce();
    // The dropped request's duplicate key is free: the same request can queue again.
    const again = held();
    gate.submit(makeRequest({ ruleId: "r1", deviceId: "d0", execute: again.execute }));
    expect(gate.submit(makeRequest({ ruleId: "r1", deviceId: "d1" })).status).toBe("queued");
    again.finish();
  });

  it("checks a queued request at dequeue, dropping it when its source is no longer current", async () => {
    const gate = new ExecutionGate({ maxActive: 1, maxQueuePerRule: 3 });
    const running = held();
    gate.submit(makeRequest({ ruleId: "r1", deviceId: "d0", execute: running.execute }));
    let current = true;
    const stale = vi.fn(() => Promise.resolve());
    const onSuperseded = vi.fn();
    gate.submit({ ...makeRequest({ ruleId: "r1", deviceId: "d1", execute: stale }), isCurrent: () => current, onSuperseded });
    const fresh = vi.fn(() => Promise.resolve());
    gate.submit({ ...makeRequest({ ruleId: "r1", deviceId: "d2", execute: fresh }), isCurrent: () => true });

    current = false;
    running.finish();
    await settle();
    await settle();
    expect(stale).not.toHaveBeenCalled();
    expect(onSuperseded).toHaveBeenCalledOnce();
    expect(fresh).toHaveBeenCalledOnce();
  });

  it("waitForIdle resolves at once when idle, when the rule's last execution finishes, or with the count still running after the limit", async () => {
    const gate = new ExecutionGate({ maxActive: 5 });
    await expect(gate.waitForIdle("r1", 1_000)).resolves.toEqual({ idle: true, running: 0 });

    const a = held();
    const b = held();
    gate.submit(makeRequest({ ruleId: "r1", deviceId: "a", execute: a.execute }));
    gate.submit(makeRequest({ ruleId: "r1", deviceId: "b", execute: b.execute }));
    const elsewhere = held();
    gate.submit(makeRequest({ ruleId: "r2", deviceId: "c", execute: elsewhere.execute }));
    expect(gate.activeCount("r1")).toBe(2);

    let woke = false;
    const waiting = gate.waitForIdle("r1", 60_000).then((result) => { woke = true; return result; });
    a.finish();
    await settle();
    expect(woke).toBe(false);
    b.finish();
    await expect(waiting).resolves.toEqual({ idle: true, running: 0 });
    // Another rule's execution does not count.
    expect(gate.activeCount("r2")).toBe(1);

    const c = held();
    gate.submit(makeRequest({ ruleId: "r1", deviceId: "a", execute: c.execute }));
    await expect(gate.waitForIdle("r1", 10)).resolves.toEqual({ idle: false, running: 1 });
    // The timed-out waiter is gone; finishing later wakes nothing and throws nothing.
    c.finish();
    await settle();
    expect(gate.activeCount("r1")).toBe(0);
    elsewhere.finish();
  });
});
