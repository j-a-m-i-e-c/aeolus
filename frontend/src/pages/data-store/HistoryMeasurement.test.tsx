import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAuthStore } from "../../store/auth-store";
import { HistoryMeasurement } from "./HistoryMeasurement";

const http = vi.fn<typeof fetch>();
const result = { rows: 4, asOf: 1760000000000, payloadBytes: 40, tagBytes: 22 };
const click = (name = "Measure stored JSON") => fireEvent.click(screen.getByRole("button", { name }));

describe("stored JSON", () => {
  beforeEach(() => {
    http.mockReset();
    vi.stubGlobal("fetch", http);
    useAuthStore.setState({ accessToken: "admin" });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    useAuthStore.setState(useAuthStore.getInitialState(), true);
  });

  it("waits for an explicit request and shows the timestamp and exact totals independently of the budget", async () => {
    http.mockResolvedValueOnce(Response.json(result));
    render(<HistoryMeasurement />);
    expect(http).not.toHaveBeenCalled();
    expect(screen.getByText(/excludes Shared State.*Disk usage differs.*eviction rules unchanged/)).toBeVisible();
    click();
    expect(await screen.findByText("62 bytes · 4 records")).toBeVisible();
    expect(screen.getByText("Payloads 40 bytes · Tags 22 bytes")).toBeVisible();
    expect(screen.getByText(new Date(result.asOf).toLocaleString())).toHaveAttribute("datetime", new Date(result.asOf).toISOString());
    expect(http).toHaveBeenCalledTimes(1);
    const [path, options] = http.mock.calls[0];
    expect(path).toMatch(/\/api\/data-store\/stats\/history-json$/);
    expect(options?.cache).toBe("no-store");
    expect(new Headers(options?.headers).get("Authorization")).toBe("Bearer admin");
  });

  it.each(["cancel", "leave", "session"])("aborts on %s and ignores late replies", async reason => {
    let finish!: (response: Response) => void;
    http.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
    const view = render(<HistoryMeasurement />);
    click();
    expect(screen.getByRole("status")).toHaveTextContent("Measuring");
    if (reason === "leave") view.unmount();
    else if (reason === "cancel") click("Cancel measurement");
    else act(() => useAuthStore.setState({ session: Symbol() }));
    expect(http.mock.calls[0][1]?.signal?.aborted).toBe(true);
    await act(async () => finish(Response.json(result)));
    expect(screen.queryByText(/62 bytes/)).toBeNull();
  });

  it.each(["http", "malformed", "offline"])("refuses %s results and permits manual retry", async reason => {
    if (reason === "offline") http.mockRejectedValueOnce(new Error("offline"));
    else if (reason === "http") http.mockResolvedValueOnce(Response.json(result, { status: 503 }));
    else http.mockResolvedValueOnce(Response.json({ ...result, tagBytes: -1 }));
    render(<HistoryMeasurement />);
    click();
    expect(await screen.findByRole("alert")).toHaveTextContent("Could not measure");
    expect(http).toHaveBeenCalledTimes(1);
    http.mockResolvedValueOnce(Response.json({ ...result, rows: 0, payloadBytes: 0, tagBytes: 0 }));
    click();
    expect(await screen.findByText("0 bytes · 0 records")).toBeVisible();
    expect(screen.queryByRole("alert")).toBeNull();
  });
});
