import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";

vi.mock("../../lib/clipboard", () => ({ copyTextToClipboard: vi.fn() }));

import type { InspectedContracts } from "../../lib/event-contracts-api";
import { EventsPanel, type EventsPanelProps } from "./EventsPanel";
import { UNAVAILABLE_IN_SESSION } from "./use-contracts-check";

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
const ERRORS = [
  { path: "contracts/events.json", line: 3, column: 4, message: "publishes.0.version: Expected number, received string" },
  { path: "contracts/events.json", line: 9, column: 0, message: "subscribes.1 (sourceTank): the alias is declared more than once" },
];

function setup(over: Partial<EventsPanelProps> = {}) {
  const props: EventsPanelProps = {
    source: "{}",
    readOnly: false,
    check: { state: "ok", contracts: CONTRACTS },
    lastGood: CONTRACTS,
    onCreate: vi.fn(),
    onShow: vi.fn(),
    ...over,
  };
  render(<EventsPanel {...props} />);
  return props;
}

describe("EventsPanel without contracts/events.json", () => {
  it("offers a file that changes nothing", () => {
    const props = setup({ source: null, check: { state: "idle" }, lastGood: null });
    expect(screen.getByText(/This project declares no events/)).toBeInTheDocument();
    expect(screen.getByText(/saving it changes no behaviour/)).toBeInTheDocument();
    expect(screen.getByText(/"tank.low"/)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: /Create contracts\/events.json/ }));
    expect(props.onCreate).toHaveBeenCalledTimes(1);
  });

  it("cannot create the file when read-only", () => {
    setup({ source: null, readOnly: true, check: { state: "idle" }, lastGood: null });
    expect(screen.queryByRole("button", { name: /Create/ })).not.toBeInTheDocument();
    expect(screen.getByText(/This project declares no events/)).toBeInTheDocument();
  });
});

describe("EventsPanel with a valid file", () => {
  it("shows what the file declares", () => {
    setup();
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

  it("explains a file that publishes and subscribes to nothing", () => {
    setup({ check: { state: "ok", contracts: EMPTY }, lastGood: EMPTY });
    expect(screen.getByText("Not strict")).toBeInTheDocument();
    expect(screen.getByText(/Nothing is published/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy the example event" })).toBeInTheDocument();
    expect(screen.getByText("Nothing is subscribed to.")).toBeInTheDocument();
  });

  it("opens the file in the code view", () => {
    const props = setup();
    fireEvent.click(screen.getByRole("button", { name: /Open file/ }));
    expect(props.onShow).toHaveBeenCalledWith(1, 0);
  });
});

describe("EventsPanel with errors", () => {
  it("lists each error with its position, and shows the last good result below", () => {
    const props = setup({ check: { state: "invalid", errors: ERRORS } });
    expect(screen.getByText("Errors")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent("The file has 2 errors. The project cannot be saved until it is fixed.");
    expect(screen.getByText("3:4")).toBeInTheDocument();
    expect(screen.getByText(ERRORS[0].message)).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show line 9 in contracts/events.json" }));
    expect(props.onShow).toHaveBeenCalledWith(9, 0);
    expect(screen.getByText(/the last version of the file without errors/)).toBeInTheDocument();
    expect(screen.getByText("tank.low")).toBeInTheDocument();
  });

  it("says 'an error' for one, with nothing to fall back on", () => {
    setup({ check: { state: "invalid", errors: [ERRORS[0]] }, lastGood: null });
    expect(screen.getByRole("alert")).toHaveTextContent("The file has an error.");
    expect(screen.queryByText(/the last version of the file without errors/)).not.toBeInTheDocument();
    expect(screen.queryByRole("heading", { name: /Publishes/ })).not.toBeInTheDocument();
  });
});

describe("EventsPanel while checking or unchecked", () => {
  it("shows a check in progress over the last good result", () => {
    for (const check of [{ state: "checking" }, { state: "idle" }] as const) {
      const { unmount } = render(<EventsPanel source="{}" readOnly={false} check={check} lastGood={CONTRACTS} onCreate={vi.fn()} onShow={vi.fn()} />);
      expect(screen.getByText(/Checking/)).toBeInTheDocument();
      expect(screen.getByText("tank.low").closest("[aria-busy]")).toHaveAttribute("aria-busy", "true");
      unmount();
    }
  });

  it("says when checks are refused, as in the public demo", () => {
    setup({ check: { state: "unavailable", message: UNAVAILABLE_IN_SESSION }, lastGood: null });
    expect(screen.getByText("Not checked")).toBeInTheDocument();
    expect(screen.getByText(/not available in this session/)).toBeInTheDocument();
    expect(screen.getByText(/still checked when the project is saved/)).toBeInTheDocument();
  });
});
