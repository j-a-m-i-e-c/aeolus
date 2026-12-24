// frontend/src/components/ActivityFeed.test.tsx — Recent execution feed

import { describe, it, expect } from "vitest";
import { render, screen } from "@testing-library/react";
import { ActivityFeed } from "./ActivityFeed";

describe("ActivityFeed", () => {
  it("shows a loading state initially", () => {
    render(<ActivityFeed entries={null} error={false} />);
    expect(screen.getByText("Loading activity…")).toBeInTheDocument();
  });

  it("shows the empty state when no entries exist", () => {
    render(<ActivityFeed entries={[]} error={false} />);
    expect(screen.getByText("No activity yet")).toBeInTheDocument();
  });

  it("shows an error state when fetch fails", () => {
    render(<ActivityFeed entries={[]} error />);
    expect(screen.getByText("Unable to load activity")).toBeInTheDocument();
  });

  it("renders activity entries with actions", () => {
    render(<ActivityFeed error={false} entries={[
      {
        id: "e1",
        ruleId: "r1",
        ruleName: "Heat Rule",
        ruleType: "script",
        triggerTopic: "sensor/temp",
        actions: [
          { type: "log", target: "console", success: true },
          { type: "mqtt", target: "light/bedroom", success: false, error: "timeout" },
        ],
        duration: 12,
        timestamp: Date.now(),
      },
    ]} />);
    expect(screen.getByText("log")).toBeInTheDocument();
    expect(screen.getByText("Failed")).toBeInTheDocument();
    expect(screen.getByText("console")).toBeInTheDocument();
    expect(screen.getByText("light/bedroom")).toBeInTheDocument();
    expect(screen.getByText("(timeout)")).toBeInTheDocument();
  });

  it("shows a failed execution's reason even when no action failed", () => {
    render(<ActivityFeed error={false} entries={[
      { id: "e2", ruleId: "r1", ruleName: "Water", ruleType: "script", triggerTopic: "t", actions: [], duration: 3, timestamp: Date.now(), success: false, failureReason: "Error: broken on purpose" },
    ]} />);
    expect(screen.getByText("Failed")).toBeInTheDocument();
    expect(screen.getByText("Error: broken on purpose")).toBeInTheDocument();
  });
});
