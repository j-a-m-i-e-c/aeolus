import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("../../lib/auth-fetch", () => ({ authFetch: vi.fn(() => Promise.reject(new Error("no network in tests"))) }));
vi.mock("../../lib/env", () => ({ API_URL: "http://aeolus.local:3001" }));
vi.mock("../../lib/clipboard", () => ({ copyTextToClipboard: vi.fn() }));

import { EventContractsRequestError, type InspectResult, type InspectedContracts } from "../../lib/event-contracts-api";
import { EventsPanel, type EventsPanelProps } from "./EventsPanel";

const DIGEST = "ab".repeat(32);
const CONTRACTS: InspectedContracts = {
  strict: true,
  publishes: [{
    name: "tank.low",
    version: 2,
    description: "The tank crossed its low threshold",
    digest: DIGEST,
    schema: {
      type: "object",
      required: ["levelPercent"],
      properties: { levelPercent: { type: "number", description: "Percent full" }, tank: { type: "string" } },
    },
  }],
  subscribes: [{ alias: "sourceTank", event: "pump.started", version: 1, description: "The pump started" }],
};
const EMPTY: InspectedContracts = { strict: false, publishes: [], subscribes: [] };
const ok = (contracts: InspectedContracts): InspectResult => ({ ok: true, contracts });

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => { resolve = res; reject = rej; });
  return { promise, resolve, reject };
}

function setup(over: Partial<EventsPanelProps> = {}) {
  const props: EventsPanelProps = {
    source: "{}",
    readOnly: false,
    onCreate: vi.fn(),
    onShow: vi.fn(),
    inspect: vi.fn(async () => ok(CONTRACTS)),
    ...over,
  };
  const view = render(<EventsPanel {...props} />);
  const rerender = (next: Partial<EventsPanelProps>) => {
    Object.assign(props, next);
    view.rerender(<EventsPanel {...props} />);
  };
  return { props, view, rerender };
}

/** Runs due timers and settles the resolved checks. */
const advance = (ms = 0) => act(() => vi.advanceTimersByTimeAsync(ms));

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe("EventsPanel without contracts/events.json", () => {
  it("offers a file that changes nothing, and checks nothing", async () => {
    const { props } = setup({ source: null });
    await advance(1000);
    expect(props.inspect).not.toHaveBeenCalled();
    expect(screen.getByText(/This project declares no events/)).toBeInTheDocument();
    expect(screen.getByText(/saving it changes no behaviour/)).toBeInTheDocument();
    expect(screen.getByText(/"tank.low"/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Create contracts\/events.json/ }));
    expect(props.onCreate).toHaveBeenCalledTimes(1);
  });

  it("cannot create the file when read-only", () => {
    setup({ source: null, readOnly: true });
    expect(screen.queryByRole("button", { name: /Create/ })).not.toBeInTheDocument();
    expect(screen.getByText(/This project declares no events/)).toBeInTheDocument();
  });
});

describe("EventsPanel with a valid file", () => {
  it("checks at once, then shows what the file declares", async () => {
    const { props } = setup();
    expect(screen.getByText(/Checking/)).toBeInTheDocument();
    await advance();
    expect(props.inspect).toHaveBeenCalledTimes(1);
    expect(props.inspect).toHaveBeenCalledWith("{}", expect.any(AbortSignal));
    expect(screen.getByText("Valid")).toBeInTheDocument();
    expect(screen.getByText("Strict")).toBeInTheDocument();
    expect(screen.getByText(/any other/)).toBeInTheDocument();

    expect(screen.getByRole("heading", { name: "Publishes (1)" })).toBeInTheDocument();
    expect(screen.getByText("tank.low")).toBeInTheDocument();
    expect(screen.getByText("version 2")).toBeInTheDocument();
    expect(screen.getByText("The tank crossed its low threshold")).toBeInTheDocument();
    expect(screen.getByText(`digest ${DIGEST.slice(0, 12)}…`)).toHaveAttribute("title", expect.stringContaining(DIGEST));
    expect(screen.getByText("object")).toBeInTheDocument();
    // Required fields first; an optional one is marked with "?".
    const rows = screen.getAllByRole("row").map((row) => row.textContent);
    expect(rows).toContain("levelPercentnumberPercent full");
    expect(rows).toContain("tank?string");

    expect(screen.getByRole("heading", { name: "Subscribes (1)" })).toBeInTheDocument();
    expect(rows).toContain("sourceTankpump.started v1The pump started");
    expect(screen.getByText(/an admin binds each alias to a producer/)).toBeInTheDocument();
  });

  it("explains a file that publishes and subscribes to nothing", async () => {
    setup({ inspect: vi.fn(async () => ok(EMPTY)) });
    await advance();
    expect(screen.getByText("Not strict")).toBeInTheDocument();
    expect(screen.getByText(/Nothing is published/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy the example event" })).toBeInTheDocument();
    expect(screen.getByText("Nothing is subscribed to.")).toBeInTheDocument();
  });

  it("opens the file in the code view", async () => {
    const { props } = setup();
    await advance();
    fireEvent.click(screen.getByRole("button", { name: /Open file/ }));
    expect(props.onShow).toHaveBeenCalledWith(1, 0);
  });
});

describe("EventsPanel with errors", () => {
  it("lists each error with its position and keeps the last good result", async () => {
    const inspect = vi.fn(async (source: string): Promise<InspectResult> => source === "good" ? ok(CONTRACTS) : {
      ok: false,
      errors: [
        { path: "contracts/events.json", line: 3, column: 4, message: "publishes.0.version: Expected number, received string" },
        { path: "contracts/events.json", line: 9, column: 0, message: "Duplicate alias sourceTank" },
      ],
    });
    const { props, rerender } = setup({ source: "good", inspect });
    await advance();
    rerender({ source: "bad" });
    await advance(400);
    expect(screen.getByText("Errors")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("The file has 2 errors. The project cannot be saved until it is fixed.");
    expect(screen.getByText("3:4")).toBeInTheDocument();
    expect(screen.getByText("publishes.0.version: Expected number, received string")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show line 9 in contracts/events.json" }));
    expect(props.onShow).toHaveBeenCalledWith(9, 0);
    // The last version without errors is still described below.
    expect(screen.getByText(/the last version of the file without errors/)).toBeInTheDocument();
    expect(screen.getByText("tank.low")).toBeInTheDocument();
  });

  it("says 'an error' for one, with nothing to fall back on", async () => {
    setup({ inspect: vi.fn(async (): Promise<InspectResult> => ({ ok: false, errors: [{ path: "contracts/events.json", line: 1, column: 0, message: "Unexpected end of JSON input" }] })) });
    await advance();
    expect(screen.getByRole("alert")).toHaveTextContent("The file has an error.");
    expect(screen.queryByText(/the last version of the file without errors/)).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /Publishes/ })).not.toBeInTheDocument();
  });
});

describe("EventsPanel checking", () => {
  it("waits for typing to pause, and a newer draft cancels an older check", async () => {
    const pending = deferred<InspectResult>();
    const inspect = vi.fn()
      .mockResolvedValueOnce(ok(EMPTY))
      .mockReturnValueOnce(pending.promise)
      .mockResolvedValueOnce(ok(CONTRACTS));
    const { rerender } = setup({ source: "a", inspect });
    await advance();
    expect(inspect).toHaveBeenCalledTimes(1);

    rerender({ source: "ab" });
    await advance(200);
    rerender({ source: "abc" });
    await advance(399);
    expect(inspect).toHaveBeenCalledTimes(1);
    await advance(1);
    expect(inspect).toHaveBeenCalledTimes(2);
    expect(inspect).toHaveBeenLastCalledWith("abc", expect.any(AbortSignal));
    const olderSignal = inspect.mock.calls[1][1] as AbortSignal;

    rerender({ source: "abcd" });
    expect(olderSignal.aborted).toBe(true);
    // The cancelled check answers late; its answer is ignored.
    pending.resolve({ ok: false, errors: [{ path: "contracts/events.json", line: 1, column: 0, message: "stale" }] });
    await advance(400);
    expect(inspect).toHaveBeenCalledTimes(3);
    expect(screen.queryByText("stale")).not.toBeInTheDocument();
    expect(screen.getByText("tank.low")).toBeInTheDocument();
  });

  it("ignores a cancelled check that fails", async () => {
    const pending = deferred<InspectResult>();
    const inspect = vi.fn().mockReturnValueOnce(pending.promise);
    const { view } = setup({ inspect });
    await advance();
    view.unmount();
    pending.reject(new DOMException("aborted", "AbortError"));
    await advance();
    expect(inspect).toHaveBeenCalledTimes(1);
  });

  it("says when checks are refused, as in the public demo", async () => {
    setup({ inspect: vi.fn(async () => { throw new EventContractsRequestError("Forbidden", 403); }) });
    await advance();
    expect(screen.getByText("Not checked")).toBeInTheDocument();
    expect(screen.getByText(/not available in this session/)).toBeInTheDocument();
    expect(screen.getByText(/still checked when the project is saved/)).toBeInTheDocument();
  });

  it("shows any other failure's message", async () => {
    const { rerender } = setup({ inspect: vi.fn(async () => { throw new EventContractsRequestError("Request body too large", 413); }) });
    await advance();
    expect(screen.getByText("Request body too large")).toBeInTheDocument();
    rerender({ source: "x", inspect: vi.fn(async () => { throw "offline"; }) });
    await advance(400);
    expect(screen.getByText("The contracts could not be checked")).toBeInTheDocument();
  });
});
