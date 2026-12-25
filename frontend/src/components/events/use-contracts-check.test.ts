import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/auth-fetch", () => ({ authFetch: vi.fn(() => Promise.reject(new Error("no network in tests"))) }));
vi.mock("../../lib/env", () => ({ API_URL: "http://aeolus.local:3001" }));

import { EventContractsRequestError, type InspectResult, type InspectedContracts } from "../../lib/event-contracts-api";
import { UNAVAILABLE_IN_SESSION, useEventContractsCheck, type ContractsCheckOptions } from "./use-contracts-check";

const A: InspectedContracts = { strict: true, publishes: [{ name: "tank.low", version: 1, description: null, digest: "a".repeat(64), schema: { type: "number" } }], subscribes: [] };
const B: InspectedContracts = { strict: false, publishes: [], subscribes: [] };
const ok = (contracts: InspectedContracts): InspectResult => ({ ok: true, contracts });
const invalid = (message: string): InspectResult => ({ ok: false, errors: [{ path: "contracts/events.json", line: 1, column: 0, message }] });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function setup(initial: Partial<ContractsCheckOptions> & Pick<ContractsCheckOptions, "inspect">) {
  const options: ContractsCheckOptions = { source: "a", scope: "p1", enabled: true, ...initial };
  const hook = renderHook((props: ContractsCheckOptions) => useEventContractsCheck(props), { initialProps: options });
  const update = (next: Partial<ContractsCheckOptions>) => {
    Object.assign(options, next);
    hook.rerender({ ...options });
  };
  return { ...hook, update };
}

/** Runs due timers and settles the resolved checks. */
const advance = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("useEventContractsCheck", () => {
  it("sends nothing until enabled, then checks at once", async () => {
    const inspect = vi.fn(async () => ok(A));
    const { result, update } = setup({ enabled: false, inspect });
    await advance(1000);
    expect(inspect).not.toHaveBeenCalled();
    expect(result.current).toEqual({ check: { state: "idle" }, lastGood: null });
    update({ enabled: true });
    expect(result.current.check).toEqual({ state: "checking" });
    await advance();
    expect(inspect).toHaveBeenCalledWith("a", expect.any(AbortSignal));
    expect(result.current).toEqual({ check: { state: "ok", contracts: A }, lastGood: A });
  });

  it("waits for typing to pause, and a newer draft cancels an older check", async () => {
    const pending = deferred<InspectResult>();
    const inspect = vi.fn()
      .mockResolvedValueOnce(ok(B))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(ok(A));
    const { result, update } = setup({ inspect });
    await advance();
    expect(inspect).toHaveBeenCalledTimes(1);

    update({ source: "ab" });
    await advance(200);
    update({ source: "abc" });
    await advance(399);
    expect(inspect).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(inspect).toHaveBeenLastCalledWith("abc", expect.any(AbortSignal));
    const olderSignal = inspect.mock.calls[1][1] as AbortSignal;

    update({ source: "abcd" });
    expect(olderSignal.aborted).toBe(true);
    // The cancelled check answers late; its answer is ignored.
    pending.resolve(invalid("stale"));
    await advance(400);
    expect(inspect).toHaveBeenCalledTimes(3);
    expect(result.current).toEqual({ check: { state: "ok", contracts: A }, lastGood: A });
  });

  it("keeps the last good result through errors and refusals", async () => {
    const inspect = vi.fn()
      .mockResolvedValueOnce(ok(A))
      .mockResolvedValueOnce(invalid("broken"))
      .mockRejectedValueOnce(new EventContractsRequestError("Too many requests, please try again later", 429));
    const { result, update } = setup({ inspect });
    await advance();
    update({ source: "broken" });
    await advance(400);
    expect(result.current.check).toMatchObject({ state: "invalid", errors: [{ message: "broken" }] });
    expect(result.current.lastGood).toBe(A);
    update({ source: "again" });
    await advance(400);
    expect(result.current).toEqual({ check: { state: "unavailable", message: "Too many requests, please try again later" }, lastGood: A });
  });

  it("explains a refusal in this session, and any other failure", async () => {
    const { result, update } = setup({ inspect: vi.fn(async () => { throw new EventContractsRequestError("Forbidden", 403); }) });
    await advance();
    expect(result.current.check).toEqual({ state: "unavailable", message: UNAVAILABLE_IN_SESSION });
    update({ source: "x", inspect: vi.fn(async () => { throw "offline"; }) });
    await advance(400);
    expect(result.current.check).toEqual({ state: "unavailable", message: "The contracts could not be checked" });
  });

  it("keeps the newer draft's result if a cancelled check fails late", async () => {
    const pending = deferred<InspectResult>();
    const inspect = vi.fn().mockReturnValueOnce(pending.promise).mockResolvedValueOnce(ok(B));
    const { result, update } = setup({ inspect });
    await advance();
    const signal = inspect.mock.calls[0][1] as AbortSignal;
    expect(signal.aborted).toBe(false);
    update({ source: "newer draft" });
    expect(signal.aborted).toBe(true);
    await advance(400);
    expect(result.current.check).toEqual({ state: "ok", contracts: B });

    pending.reject(new DOMException("aborted", "AbortError"));
    await advance();
    expect(result.current).toEqual({ check: { state: "ok", contracts: B }, lastGood: B });
  });

  it("aborts the in-flight check on unmount", async () => {
    const pending = deferred<InspectResult>();
    const inspect = vi.fn().mockReturnValueOnce(pending.promise);
    const { unmount } = setup({ inspect });
    await advance();
    const signal = inspect.mock.calls[0][1] as AbortSignal;
    expect(signal.aborted).toBe(false);
    unmount();
    expect(signal.aborted).toBe(true);
    pending.reject(new DOMException("aborted", "AbortError"));
    await advance();
  });

  it("never shows one project's result in another, even one that answers late", async () => {
    const lateFromP1 = deferred<InspectResult>();
    const inspect = vi.fn()
      .mockResolvedValueOnce(ok(A))
      .mockReturnValueOnce(lateFromP1.promise)
      .mockResolvedValueOnce(invalid("p2 is broken"));
    const { result, update } = setup({ inspect });
    await advance();
    update({ source: "edited" });
    await advance(400);
    expect(inspect).toHaveBeenCalledTimes(2);

    // Another project, not yet enabled: nothing from p1 is visible.
    update({ scope: "p2", source: "p2", enabled: false });
    expect(result.current).toEqual({ check: { state: "idle" }, lastGood: null });
    lateFromP1.resolve(ok(B));
    await advance(1000);
    expect(result.current).toEqual({ check: { state: "idle" }, lastGood: null });

    // Enabled, p2 is checked at once, and p1's last good result is not carried over.
    update({ enabled: true });
    await advance();
    expect(inspect).toHaveBeenLastCalledWith("p2", expect.any(AbortSignal));
    expect(result.current.check).toMatchObject({ state: "invalid" });
    expect(result.current.lastGood).toBeNull();
  });

  it("forgets everything when the file is removed", async () => {
    const inspect = vi.fn()
      .mockResolvedValueOnce(ok(A))
      .mockResolvedValueOnce(invalid("new file is broken"));
    const { result, update } = setup({ inspect });
    await advance();
    update({ source: null });
    expect(result.current).toEqual({ check: { state: "idle" }, lastGood: null });
    // A new file is checked at once, with no last good result from the old one.
    update({ source: "new" });
    await advance();
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(result.current.lastGood).toBeNull();
  });
});
