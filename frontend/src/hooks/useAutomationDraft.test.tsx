import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";

const storage = vi.hoisted(() => ({
  read: vi.fn(),
  put: vi.fn(),
  remove: vi.fn(),
}));
vi.mock("../lib/automation-drafts", () => ({
  readAutomationDraft: (...args: unknown[]) => storage.read(...args),
  putDraftIfNewer: (...args: unknown[]) => storage.put(...args),
  putAutomationDraft: (...args: unknown[]) => storage.put(...args),
  deleteAutomationDraft: (...args: unknown[]) => storage.remove(...args),
}));
import { useAuthStore } from "../store/auth-store";
import { useAutomationDraft } from "./useAutomationDraft";

interface Payload { name: string; project: { files: Array<{ path: string; content: string }> } }
const server: Payload = { name: "Pump", project: { files: [{ path: "logic/index.ts", content: "// server" }] } };
const edited: Payload = { name: "Pump", project: { files: [{ path: "logic/index.ts", content: "// local" }] } };

beforeEach(() => {
  storage.read.mockReset().mockResolvedValue(undefined);
  storage.put.mockReset().mockResolvedValue(undefined);
  storage.remove.mockReset().mockResolvedValue(undefined);
});
afterEach(() => vi.useRealTimers());

const allow = async () => true;

function useDraftHarness(payload: Payload, restore = vi.fn(), confirmAccess = allow) {
  return useAutomationDraft({ key: "user-a:page:rule-1", enabled: true, payload, restore, confirmAccess });
}

describe("automation draft recovery", () => {
  it("does not persist the unchanged server snapshot", async () => {
    renderHook(() => useDraftHarness(server));
    await waitFor(() => expect(storage.read).toHaveBeenCalled());
    expect(storage.put).not.toHaveBeenCalled();
  });

  it("offers an old draft instead of silently applying it", async () => {
    const restore = vi.fn();
    storage.read.mockResolvedValue({
      key: "user-a:page:rule-1", baseline: JSON.stringify(server), payload: edited, savedAt: 100,
    });
    const { result } = renderHook(() => useDraftHarness(server, restore));
    await waitFor(() => expect(result.current.recovery?.savedAt).toBe(100));
    expect(restore).not.toHaveBeenCalled();
    expect(storage.put).not.toHaveBeenCalled();
    await act(async () => { result.current.recover(); });
    expect(restore).toHaveBeenCalledWith(edited);
  });

  it("does not overwrite the recoverable snapshot while the prompt is unanswered", async () => {
    storage.read.mockResolvedValue({
      key: "user-a:page:rule-1", baseline: JSON.stringify(server), payload: edited, savedAt: 100,
    });
    const { result, rerender } = renderHook(({ payload }) => useDraftHarness(payload), { initialProps: { payload: server } });
    await waitFor(() => expect(result.current.recovery).not.toBeNull());

    // Typing before choosing Restore/Discard must not autosave over the draft
    // the prompt is offering, or the recoverable work is lost to the prompt.
    vi.useFakeTimers();
    rerender({ payload: { ...server, name: "Pump B" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(1000); });
    vi.useRealTimers();
    expect(storage.put).not.toHaveBeenCalled();
    expect(result.current.recovery?.payload).toEqual(edited);
  });

  it("discards explicitly rejected local recovery", async () => {
    storage.read.mockResolvedValue({
      key: "user-a:page:rule-1", baseline: JSON.stringify(server), payload: edited, savedAt: 100,
    });
    const { result } = renderHook(() => useDraftHarness(server));
    await waitFor(() => expect(result.current.recovery).not.toBeNull());
    act(() => result.current.discardRecovery());
    expect(storage.remove).toHaveBeenCalledWith("user-a:page:rule-1", expect.objectContaining({ payload: edited }));
  });

  it("debounces changed projects and clears only a successfully saved version", async () => {
    const { result, rerender } = renderHook(({ payload }) => useDraftHarness(payload), { initialProps: { payload: server } });
    await waitFor(() => expect(storage.read).toHaveBeenCalled());
    vi.useFakeTimers();
    rerender({ payload: edited });
    await act(async () => { await vi.advanceTimersByTimeAsync(550); });
    expect(storage.put).toHaveBeenCalledWith(expect.objectContaining({ payload: edited }));
    await act(async () => { result.current.markSaved(edited); });
    expect(storage.remove).toHaveBeenCalledWith("user-a:page:rule-1", expect.objectContaining({ payload: edited }));
  });

  it("preserves newer edits made while an earlier snapshot was being saved", async () => {
    const { result, rerender } = renderHook(({ payload }) => useDraftHarness(payload), { initialProps: { payload: server } });
    await waitFor(() => expect(storage.read).toHaveBeenCalled());
    rerender({ payload: edited });
    let newer: Payload | null = null;
    act(() => { newer = result.current.markSaved(server); });
    expect(newer).toEqual(edited);
    expect(storage.put).toHaveBeenCalledWith(expect.objectContaining({
      baseline: JSON.stringify(server), payload: edited,
    }));
    expect(storage.remove).not.toHaveBeenCalled();
  });

  it("keeps the submitted baseline for later autosaves under the confirmed identity", async () => {
    const { result, rerender } = renderHook(({ key, payload }) =>
      useAutomationDraft({ key, enabled: true, payload, restore: vi.fn(), confirmAccess: allow }),
      { initialProps: { key: "setup", payload: server } });
    await act(async () => {});
    const submitted = { ...server, name: "Submitted" };
    rerender({ key: "setup", payload: edited });
    await act(async () => { result.current.markSaved(submitted, "created"); });
    expect(storage.put).toHaveBeenCalledWith(expect.objectContaining({
      key: "created", baseline: JSON.stringify(submitted), payload: edited,
    }));
    expect(storage.remove).toHaveBeenCalledWith("setup", null);
    rerender({ key: "created", payload: edited });
    await act(async () => {});
    expect(result.current.recovery).toBeNull();
    expect(result.current.serverBaseline).toBe(JSON.stringify(submitted));
    vi.useFakeTimers();
    const later = { ...edited, name: "Later" };
    rerender({ key: "created", payload: later });
    await act(async () => { await vi.advanceTimersByTimeAsync(550); });
    expect(storage.put).toHaveBeenLastCalledWith(expect.objectContaining({
      key: "created", baseline: JSON.stringify(submitted), payload: later,
    }));
  });

  it("does not delete the setup draft after another editor has reused its key during transfer", async () => {
    let stored!: () => void;
    storage.put.mockReturnValueOnce(new Promise<void>(resolve => { stored = resolve; }));
    const view = renderHook(({ payload }) => useDraftHarness(payload), { initialProps: { payload: server } });
    view.rerender({ payload: edited });
    await act(async () => { view.result.current.markSaved(server, "created"); });
    view.unmount();
    const next = renderHook(() => useDraftHarness(server));
    next.unmount();
    await act(async () => { stored(); });
    expect(storage.remove).not.toHaveBeenCalled();
  });

  it("retains the previous draft if migration fails", async () => {
    const { result, rerender } = renderHook(({ payload }) => useDraftHarness(payload), { initialProps: { payload: server } });
    storage.put.mockRejectedValue(new Error("quota"));
    rerender({ payload: edited });
    await act(async () => { result.current.markSaved(server, "created"); });
    expect(storage.put).toHaveBeenCalledWith(expect.objectContaining({ key: "created", payload: edited }));
    expect(result.current.storageError).toBe(true);
    expect(storage.remove).not.toHaveBeenCalled();
  });

  it("surfaces unavailable browser draft storage", async () => {
    storage.read.mockRejectedValue(new Error("quota/storage unavailable"));
    const { result } = renderHook(() => useDraftHarness(server));
    await waitFor(() => expect(result.current.storageError).toBe(true));
  });

  // ADR-0025 requires a failed local write to be visible: silently losing the
  // recovery snapshot would leave an author believing their work is protected.
  it("reports a debounced autosave that the browser refuses to store", async () => {
    const { result, rerender } = renderHook(({ payload }) => useDraftHarness(payload), { initialProps: { payload: server } });
    await waitFor(() => expect(storage.read).toHaveBeenCalled());
    storage.put.mockRejectedValue(new Error("QuotaExceededError"));
    vi.useFakeTimers();
    rerender({ payload: edited });
    await act(async () => { await vi.advanceTimersByTimeAsync(550); });
    vi.useRealTimers();
    await waitFor(() => expect(result.current.storageError).toBe(true));
  });

  it("reports a failed write when retaining edits made during a save", async () => {
    const { result, rerender } = renderHook(({ payload }) => useDraftHarness(payload), { initialProps: { payload: server } });
    await waitFor(() => expect(storage.read).toHaveBeenCalled());
    storage.put.mockRejectedValue(new Error("QuotaExceededError"));
    rerender({ payload: edited });
    act(() => { result.current.markSaved(server); });
    await waitFor(() => expect(result.current.storageError).toBe(true));
  });
});

describe("edits at a change of permissions", () => {
  const user = { id: "user-a", username: "a", role: "user" as const, groupId: "a" };
  beforeEach(() => useAuthStore.setState({ user, isAuthenticated: true }));
  afterEach(() => { act(() => useAuthStore.setState(useAuthStore.getInitialState(), true)); });

  it.each([{ ...user, groupId: "b" }, { ...user, role: "admin" as const }])(
    "finishes only the latest pending edit for the original user on a scope change to %o", async next => {
      const view = renderHook(({ payload }) => useDraftHarness(payload), { initialProps: { payload: server } });
      await act(async () => {});
      vi.useFakeTimers();
      view.rerender({ payload: { ...edited, name: "first" } });
      await act(async () => { await vi.advanceTimersByTimeAsync(300); });
      view.rerender({ payload: edited });
      act(() => useAuthStore.setState({ user: { ...user }, accessToken: "renewed" }));
      expect(storage.put).not.toHaveBeenCalled();
      act(() => useAuthStore.setState({ user: next, session: Symbol() }));
      view.unmount();
      expect(storage.put).toHaveBeenCalledTimes(1);
      expect(storage.put).toHaveBeenCalledWith(expect.objectContaining({
        key: "user-a:page:rule-1", baseline: JSON.stringify(server), payload: edited,
      }));
      await vi.advanceTimersByTimeAsync(1000);
      expect(storage.put).toHaveBeenCalledTimes(1);
    },
  );

  it.each([null, { ...user, id: "another" }])("does not flush an unrelated login transition (%o)", async next => {
    const view = renderHook(({ payload }) => useDraftHarness(payload), { initialProps: { payload: server } });
    await act(async () => {});
    vi.useFakeTimers();
    view.rerender({ payload: edited });
    act(() => useAuthStore.setState({ user: next, isAuthenticated: !!next }));
    view.unmount();
    await vi.advanceTimersByTimeAsync(1000);
    expect(storage.put).not.toHaveBeenCalled();
  });

  it("does not offer or overwrite an inaccessible draft", async () => {
    storage.read.mockResolvedValue({ key: "user-a:page:rule-1", payload: edited, savedAt: 1 });
    const denied = vi.fn().mockResolvedValue(false);
    const view = renderHook(({ payload }) => useDraftHarness(payload, vi.fn(), denied), { initialProps: { payload: server } });
    await act(async () => {});
    expect(view.result.current.recovery).toBeNull();
    expect(denied).toHaveBeenCalledOnce();
    vi.useFakeTimers();
    view.rerender({ payload: { ...edited, name: "local" } });
    await act(async () => { await vi.advanceTimersByTimeAsync(700); });
    expect(storage.put).not.toHaveBeenCalled();
  });

  it("checks again on Restore and never applies the payload after revocation", async () => {
    storage.read.mockResolvedValue({ key: "user-a:page:rule-1", payload: edited, savedAt: 1 });
    const restore = vi.fn();
    const check = vi.fn().mockResolvedValueOnce(true).mockResolvedValueOnce(false);
    const view = renderHook(() => useDraftHarness(server, restore, check));
    await waitFor(() => expect(view.result.current.recovery).not.toBeNull());
    await act(async () => { view.result.current.recover(); });
    expect(check).toHaveBeenCalledTimes(2);
    expect(restore).not.toHaveBeenCalled();
    expect(view.result.current.recovery).toBeNull();
    expect(storage.remove).not.toHaveBeenCalled();
  });
});
