import { useState } from "react";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { IDBFactory } from "fake-indexeddb";
import { expect, it, vi } from "vitest";
import { useAutomationDraft } from "./useAutomationDraft";
import * as storage from "../lib/automation-drafts";
import { canRecoverDraft } from "../lib/draft-access";
import { bindDashboardSession } from "../lib/dashboard-session";
import { useAuthStore } from "../store/auth-store";
import { useDashboardStore } from "../store/dashboard-store";

const key = "a:page:rule";
const confirmAccess = () => canRecoverDraft("a", "rule");

function Editor() {
  const [name, setName] = useState("Server");
  const draft = useAutomationDraft({
    key, enabled: true, payload: { name }, restore: saved => setName(saved.name), confirmAccess,
  });
  return <>
    <input value={name} onChange={event => setName(event.target.value)} />
    {draft.recovery && <button onClick={draft.recover}>Restore</button>}
  </>;
}

function Session() {
  const version = useDashboardStore(state => state.sessionVersion);
  return <Editor key={version} />;
}

it("finishes a debounced edit across a real dashboard reset and checks again on explicit restore", async () => {
  const author = { id: "a", username: "alex", role: "user" as const, groupId: "east" };
  useAuthStore.setState({ user: author, session: Symbol(), isAuthenticated: true, accessToken: "test" });
  vi.stubGlobal("indexedDB", new IDBFactory());
  const request = vi.fn(async () => Response.json({ userId: "a", automationId: "rule" }));
  vi.stubGlobal("fetch", request);
  const read = vi.spyOn(storage, "readAutomationDraft");
  const unbind = bindDashboardSession();
  const view = render(<Session />);
  try {
    await act(async () => { await read.mock.results[0]!.value; });
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });
    const original = screen.getByRole("textbox");
    fireEvent.change(original, { target: { value: "First" } });
    act(() => { vi.advanceTimersByTime(300); });
    fireEvent.change(original, { target: { value: "Last" } });
    act(() => useAuthStore.setState({ user: { ...author, groupId: "west" }, session: Symbol() }));
    vi.useRealTimers();
    expect(original).not.toBeInTheDocument();
    const restore = await screen.findByRole("button", { name: "Restore" });
    expect(screen.getByRole("textbox")).toHaveValue("Server");
    expect(request).toHaveBeenCalledTimes(1);
    await act(async () => { fireEvent.click(restore); });
    expect(screen.getByRole("textbox")).toHaveValue("Last");
    expect(request).toHaveBeenCalledTimes(2);
    expect(await storage.readAutomationDraft(key)).toMatchObject({ payload: { name: "Last" } });
  } finally {
    vi.useRealTimers();
    view.unmount();
    unbind();
    read.mockRestore();
    vi.unstubAllGlobals();
    useAuthStore.setState(useAuthStore.getInitialState(), true);
    useDashboardStore.setState(useDashboardStore.getInitialState(), true);
  }
});
