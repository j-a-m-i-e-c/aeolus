// frontend/src/store/automation-state-store.test.ts — Unit tests for the automation-state store

import { HISTORY_INCOMPLETE } from "../lib/history-warning";
import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("../lib/auth-fetch", () => ({ authFetch: vi.fn() }));
vi.mock("../lib/env", () => ({ API_URL: "http://test.local:3001" }));

import {
  clearAutomationState,
  refreshRuleState,
  useAutomationStateStore,
  sendStateUpdate,
  sendStateUpdateAndFire,
} from "./automation-state-store";
import { authFetch } from "../lib/auth-fetch";

const mockAuthFetch = vi.mocked(authFetch);
const s = () => useAutomationStateStore.getState();

describe("automation-state-store reducers", () => {
  beforeEach(() => {
    mockAuthFetch.mockReset();
    clearAutomationState();
  });

  it("setRuleState merges a key into the rule's state", () => {
    s().setRuleState("r1", "count", 1);
    s().setRuleState("r1", "label", "hi");
    expect(s().stateByRule.r1).toEqual({ count: 1, label: "hi" });
  });

  it("initRuleState replaces the whole snapshot for a rule", () => {
    s().setRuleState("r1", "count", 1);
    s().initRuleState("r1", { fresh: true });
    expect(s().stateByRule.r1).toEqual({ fresh: true });
  });

  it("removes only the requested key, keeping an empty rule live without duplicating value changes", () => {
    s().initRuleState("r1", { pump: null });
    s().initRuleState("r2", { pump: true });
    const before = s().stateByRule;
    const notify = vi.fn();
    const unsubscribe = useAutomationStateStore.subscribe((next, prev) => {
      if (next.stateByRule !== prev.stateByRule) notify();
    });
    try {
      s().deleteRuleState("unknown", "pump");
      s().deleteRuleState("r1", "missing");
      s().setRuleState("r1", "pump", null);
      expect(notify).not.toHaveBeenCalled();
      s().deleteRuleState("r1", "pump");
      s().deleteRuleState("r1", "pump");
      expect(notify).toHaveBeenCalledOnce();
      expect(before.r1).toEqual({ pump: null });
      expect(s().stateByRule.r1).toStrictEqual({});
      expect(s().stateByRule.r2).toBe(before.r2);
      expect(s().stateByRule.unknown).toBeUndefined();
    } finally { unsubscribe(); }
  });

  it("keeps a live deletion over a stale snapshot even before the first value was cached", async () => {
    mockAuthFetch.mockResolvedValueOnce(Response.json({ level: 80, pump: true }))
      .mockResolvedValueOnce(Response.json({ pump: false }));
    const reads = [refreshRuleState("r1"), refreshRuleState("r2")];
    s().deleteRuleState("r1", "pump");
    await Promise.all(reads);
    expect(s().stateByRule).toStrictEqual({ r1: { level: 80 }, r2: { pump: false } });
  });

  it("treats object property names as ordinary rule and state keys", () => {
    const before = s();
    s().deleteRuleState("constructor", "name");
    expect(s().stateByRule).toBe(before.stateByRule);
    s().setRuleState("constructor", "length", 1);
    s().setRuleState("constructor", "toString", null);
    s().deleteRuleState("constructor", "toString");
    expect(Object.entries(s().stateByRule)).toStrictEqual([["constructor", { length: 1 }]]);
  });

  it("applies the last operation per key, including a null write after deletion", async () => {
    s().initRuleState("r1", { pump: true, level: 55 });
    mockAuthFetch.mockResolvedValueOnce(Response.json({ pump: false, level: 12, alarm: true }));
    const read = refreshRuleState("r1");
    s().deleteRuleState("r1", "pump");
    s().setRuleState("r1", "pump", null);
    s().setRuleState("r1", "level", 55);
    s().setRuleState("r1", "alarm", false);
    s().deleteRuleState("r1", "alarm");
    const live = s();
    expect(live.stateByRule.r1).toStrictEqual({ pump: null, level: 55 });
    await read;
    expect(s().stateByRule).toBe(live.stateByRule);
  });

  it("keeps the last live state on a malformed snapshot and accepts a later fresh value", async () => {
    mockAuthFetch.mockResolvedValueOnce(Response.json([]))
      .mockResolvedValueOnce(Response.json({ pump: false }));
    s().initRuleState("r1", { pump: true, level: 55 });
    const read = refreshRuleState("r1");
    s().deleteRuleState("r1", "pump");
    await read;
    expect(s().stateByRule.r1).toStrictEqual({ level: 55 });
    await refreshRuleState("r1");
    expect(s().stateByRule.r1).toStrictEqual({ pump: false });
  });

  it("clearRuleState removes only the targeted rule", () => {
    s().initRuleState("r1", { a: 1 });
    s().initRuleState("r2", { b: 2 });
    s().clearRuleState("r1");
    expect(s().stateByRule).toEqual({ r2: { b: 2 } });
  });
});

describe("sendStateUpdate / sendStateUpdateAndFire", () => {
  beforeEach(() => {
    mockAuthFetch.mockReset();
    mockAuthFetch.mockResolvedValue(new Response("{}", { status: 200 }));
  });

  it("PUTs the key/value to the rule's state endpoint", () => {
    sendStateUpdate("r1", "theme", "dark");

    const [url, init] = mockAuthFetch.mock.calls[0];
    expect(url).toBe("http://test.local:3001/api/automations/r1/state");
    expect(init?.method).toBe("PUT");
    expect(JSON.parse(init?.body as string)).toEqual({ key: "theme", value: "dark" });
  });

  it("does not throw when the request rejects (silent degrade)", () => {
    mockAuthFetch.mockRejectedValue(new Error("offline"));
    expect(() => sendStateUpdate("r1", "k", "v")).not.toThrow();
  });

  it("reports a missing execution record after a stateSet fire without repeating the request", async () => {
    const warn = vi.fn();
    window.addEventListener(HISTORY_INCOMPLETE, warn);
    try {
      mockAuthFetch.mockResolvedValueOnce(Response.json({ success: true, historyRecorded: false }));
      sendStateUpdateAndFire("r1", "k", 5);
      await vi.waitFor(() => expect(warn).toHaveBeenCalledOnce());
      expect(mockAuthFetch).toHaveBeenCalledOnce();
    } finally {
      window.removeEventListener(HISTORY_INCOMPLETE, warn);
    }
  });

  it("sendStateUpdateAndFire uses the constrained atomic stateSet fire primitive", () => {
    sendStateUpdateAndFire("r1", "k", 5);

    expect(mockAuthFetch).toHaveBeenCalledTimes(1);
    const [url, init] = mockAuthFetch.mock.calls[0];
    expect(url).toBe("http://test.local:3001/api/automations/r1/fire");
    expect(init?.method).toBe("POST");
    expect(JSON.parse(init?.body as string)).toEqual({ stateSet: { key: "k", value: 5 } });
  });
});
