import { beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
const h = vi.hoisted(() => ({ authFetch: vi.fn(), demoState: { readOnly: false } }));
vi.mock("../../lib/auth-fetch", () => ({ authFetch: h.authFetch }));
vi.mock("../../hooks/useReadOnlyDemo", () => ({ useReadOnlyDemo: () => h.demoState.readOnly }));
import { HistoryRetentionCard } from "./HistoryRetentionCard";
function json(data: unknown, ok = true, status = 200) { return Promise.resolve({ ok, status, json: async () => data }); }
function serve(days: number | null, putResponse?: () => Promise<unknown>) {
  let current = { executionHistoryDays: days };
  h.authFetch.mockImplementation((_url: string, options?: RequestInit) => {
    if (options?.method === "PUT") {
      if (putResponse) return putResponse();
      current = { executionHistoryDays: JSON.parse(String(options.body)).executionHistoryDays };
    }
    return json(current);
  });
}
const input = () => screen.findByLabelText("Execution history");
const save = () => screen.getByRole("button", { name: /^Save$/ });
const sent = () => h.authFetch.mock.calls.filter(([,opts]) => opts?.method === "PUT").map(([,opts]) => JSON.parse(String(opts.body)));
describe("HistoryRetentionCard", () => {
  beforeEach(() => { h.authFetch.mockReset(); h.demoState.readOnly = false; });
  it("only configures execution logs and says command evidence is kept", async () => {
    serve(7); render(<HistoryRetentionCard />);
    expect(await input()).toHaveValue(7);
    expect(screen.queryByLabelText("Command history")).not.toBeInTheDocument();
    expect(screen.getByText(/command evidence is preserved indefinitely/i)).toBeInTheDocument();
    expect(save()).toBeDisabled();
  });
  it("saves an extended period without confirmation", async () => {
    serve(7); render(<HistoryRetentionCard />);
    fireEvent.change(await input(), { target: { value: "30" } }); fireEvent.click(save());
    expect(await screen.findByText("Saved and applied")).toBeInTheDocument();
    expect(sent()).toEqual([{ executionHistoryDays: 30, expectedExecutionHistoryDays: 7 }]);
  });
  it("warns before shortening execution retention without offering command deletion", async () => {
    serve(30); render(<HistoryRetentionCard />);
    fireEvent.change(await input(), { target: { value: "1" } }); fireEvent.click(save());
    expect(screen.getByText(/Command evidence is not deleted/)).toBeInTheDocument();
    expect(sent()).toEqual([]);
    fireEvent.click(screen.getByRole("button", { name: "Delete older logs and save" }));
    expect(await screen.findByText("Saved and applied")).toBeInTheDocument();
    expect(sent()).toEqual([{ executionHistoryDays: 1, expectedExecutionHistoryDays: 30 }]);
  });
  it("allows keeping logs indefinitely", async () => {
    serve(7); render(<HistoryRetentionCard />);
    await input(); fireEvent.click(screen.getByRole("checkbox", { name: "Keep forever" })); fireEvent.click(save());
    expect(await screen.findByText("Saved and applied")).toBeInTheDocument();
    expect(sent()).toEqual([{ executionHistoryDays: null, expectedExecutionHistoryDays: 7 }]);
  });
  it("rejects invalid entries", async () => {
    serve(7); render(<HistoryRetentionCard />);
    fireEvent.change(await input(), { target: { value: "3651" } });
    expect(save()).toBeDisabled();
    expect(screen.getByText(/Enter a whole number/)).toBeInTheDocument();
  });
  it("does not save in public demo", async () => {
    h.demoState.readOnly = true; serve(7); render(<HistoryRetentionCard />);
    fireEvent.change(await input(), { target: { value: "30" } });
    expect(screen.getByRole("button", { name: "Demo preview · not saved" })).toBeDisabled();
    expect(sent()).toEqual([]);
  });
  it("reports GET errors", async () => {
    h.authFetch.mockImplementation(() => json({}, false, 503));
    render(<HistoryRetentionCard />);
    expect(await screen.findByText("History retention settings could not be loaded.")).toBeInTheDocument();
  });
  it("reports PUT errors and retains edits", async () => {
    serve(7, () => json({ error: "Rejected" }, false, 400)); render(<HistoryRetentionCard />);
    fireEvent.change(await input(), { target: { value: "30" } }); fireEvent.click(save());
    expect(await screen.findByText("Rejected")).toBeInTheDocument();
    expect(await input()).toHaveValue(30);
  });
  it("does not treat a server failure without a receipt as a refusal", async () => {
    serve(7, () => Promise.resolve({ ok: false, status: 503, json: async () => { throw new Error("not json"); } }));
    render(<HistoryRetentionCard />);
    fireEvent.change(await input(), { target: { value: "30" } }); fireEvent.click(save());
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not confirm/i);
  });
  it("reports a network failure while saving", async () => {
    serve(7, () => Promise.reject("offline")); render(<HistoryRetentionCard />);
    fireEvent.change(await input(), { target: { value: "30" } }); fireEvent.click(save());
    expect(await screen.findByRole("alert")).toHaveTextContent(/could not confirm/i);
  });
  it("focuses Cancel with the deletion warning, then returns focus to Save on cancellation", async () => {
    serve(30); render(<HistoryRetentionCard />);
    const field = await input();
    field.focus();
    fireEvent.change(field, { target: { value: "7" } });
    expect(field).toHaveFocus();
    save().focus();
    fireEvent.click(save());
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(cancel).toHaveFocus();
    expect(cancel).toHaveAccessibleDescription(/removes execution logs older than 7 days/);
    fireEvent.click(cancel);
    expect(save()).toHaveFocus();
    expect(field).toHaveValue(7);
    expect(sent()).toEqual([]);
  });
  it("keeps focus in the field when typing dismisses the deletion warning", async () => {
    serve(30); render(<HistoryRetentionCard />);
    const field = await input();
    fireEvent.change(field, { target: { value: "7" } });
    fireEvent.click(save());
    field.focus();
    fireEvent.change(field, { target: { value: "8" } });
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    expect(field).toHaveFocus();
    expect(sent()).toEqual([]);
  });

  it("requires a fresh read and confirmation when a stale extension would shorten retention", async () => {
    h.authFetch.mockResolvedValueOnce(await json({ executionHistoryDays: 7 }))
      .mockResolvedValueOnce(await json({ error: "changed" }, false, 409))
      .mockResolvedValueOnce(await json({ executionHistoryDays: null }))
      .mockResolvedValueOnce(await json({ executionHistoryDays: 30 }));
    render(<HistoryRetentionCard />);
    fireEvent.change(await input(), { target: { value: "30" } });
    fireEvent.click(save());
    expect(await screen.findByRole("alert")).toHaveTextContent(/retention changed/i);
    expect(save()).toBeDisabled();
    expect(sent()).toEqual([{ executionHistoryDays: 30, expectedExecutionHistoryDays: 7 }]);

    fireEvent.click(screen.getByRole("button", { name: "Refresh retention" }));
    expect(await screen.findByText(/current setting.*forever/i)).toBeInTheDocument();
    expect(await input()).toHaveValue(30);
    fireEvent.click(save());
    expect(sent()).toHaveLength(1);
    fireEvent.click(screen.getByRole("button", { name: "Delete older logs and save" }));
    expect(await screen.findByText("Saved and applied")).toBeInTheDocument();
    expect(sent()[1]).toEqual({ executionHistoryDays: 30, expectedExecutionHistoryDays: null });
  });

  it("locks pending writes synchronously and retires a request on unmount", async () => {
    serve(30, () => new Promise(() => {}));
    const { unmount } = render(<HistoryRetentionCard />);
    fireEvent.change(await input(), { target: { value: "7" } });
    fireEvent.click(save());
    const confirm = screen.getByRole("button", { name: "Delete older logs and save" });
    act(() => { confirm.click(); confirm.click(); });
    expect(sent()).toHaveLength(1);
    expect(await input()).toBeDisabled();
    fireEvent.change(await input(), { target: { value: "60" } });
    expect(await input()).toHaveValue(7);
    expect(screen.getByRole("checkbox")).toBeDisabled();
    expect(screen.queryByRole("button", { name: "Cancel" })).toBeNull();
    const signal = h.authFetch.mock.calls[1][1].signal;
    expect(signal.aborted).toBe(false);
    unmount();
    expect(signal.aborted).toBe(true);
  });

  it.each([{}, { executionHistoryDays: 90 }, { executionHistoryDays: "30" }])(
    "locks an unconfirmed write after a bad receipt %j until a valid read succeeds", async receipt => {
      h.authFetch.mockResolvedValueOnce(await json({ executionHistoryDays: 7 }))
        .mockResolvedValueOnce(await json(receipt))
        .mockResolvedValueOnce(await json({ executionHistoryDays: -1 }))
        .mockResolvedValueOnce(await json({ executionHistoryDays: 30 }));
      render(<HistoryRetentionCard />);
      fireEvent.change(await input(), { target: { value: "30" } });
      fireEvent.click(save());
      expect(await screen.findByRole("alert")).toHaveTextContent(/could not confirm/i);
      expect(save()).toBeDisabled();
      const refresh = () => screen.getByRole("button", { name: "Refresh retention" });
      fireEvent.click(refresh());
      expect(await screen.findByText(/could not be loaded/i)).toBeInTheDocument();
      expect(save()).toBeDisabled();
      fireEvent.click(refresh());
      expect(await screen.findByText(/current setting.*30 days/i)).toBeInTheDocument();
      expect(save()).toBeDisabled();
      expect(screen.queryByText("Saved and applied")).toBeNull();
      expect(sent()).toHaveLength(1);
    },
  );

  it("retries an invalid initial read without inventing a baseline", async () => {
    h.authFetch.mockResolvedValueOnce(await json({})).mockResolvedValueOnce(await json({ executionHistoryDays: 14 }));
    render(<HistoryRetentionCard />);
    fireEvent.click(await screen.findByRole("button", { name: "Refresh retention" }));
    expect(await input()).toHaveValue(14);
    expect(sent()).toEqual([]);
  });

  it("keeps an acknowledged setting visible after a delayed read from the prior request", async () => {
    let complete!: (reply: unknown) => void;
    h.authFetch.mockReturnValueOnce(new Promise(resolve => { complete = resolve; }))
      .mockResolvedValueOnce(await json({ executionHistoryDays: 12 }));
    vi.useFakeTimers();
    try {
      render(<HistoryRetentionCard />);
      act(() => { vi.advanceTimersByTime(30_000); });
      await act(async () => { screen.getByRole("button", { name: "Refresh retention" }).click(); });
      await act(async () => { complete(await json({ executionHistoryDays: 7 })); });
      expect(screen.getByLabelText("Execution history")).toHaveValue(12);
      expect(sent()).toEqual([]);
    } finally { vi.useRealTimers(); }
  });

  it("does not send an unconditional fallback to a server rejecting the precondition", async () => {
    serve(7, () => json({ error: "Validation failed" }, false, 400));
    render(<HistoryRetentionCard />);
    fireEvent.change(await input(), { target: { value: "30" } });
    fireEvent.click(save());
    expect(await screen.findByRole("alert")).toHaveTextContent("Validation failed");
    expect(sent()).toEqual([{ executionHistoryDays: 30, expectedExecutionHistoryDays: 7 }]);
  });

  it("ignores a late receipt after timeout and never retries the write", async () => {
    let complete!: (reply: unknown) => void;
    serve(7, () => new Promise(resolve => { complete = resolve; }));
    render(<HistoryRetentionCard />);
    fireEvent.change(await input(), { target: { value: "30" } });
    vi.useFakeTimers();
    try {
      fireEvent.click(save());
      act(() => { vi.advanceTimersByTime(30_000); });
      expect(screen.getByRole("alert")).toHaveTextContent(/could not confirm/i);
      await act(async () => { complete(await json({ executionHistoryDays: 30 })); });
      expect(save()).toBeDisabled();
      expect(screen.queryByText("Saved and applied")).toBeNull();
      expect(sent()).toHaveLength(1);
    } finally { vi.useRealTimers(); }
  });
});
