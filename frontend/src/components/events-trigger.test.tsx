// src/components/events-trigger.test.tsx — F3-E2-C3: the `events` trigger in the editor and
// in package and deployment descriptions. It carries no topic or schedule, and is always
// configured: approved subscriptions, not the editor, decide when it runs.
import { describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { TriggerSelector } from "./TriggerSelector";
import { AUTOMATION_TRIGGER_TYPES, describeAutomationTrigger, isAutomationTriggerType, triggerCarriesPattern, triggerIsConfigured } from "./automation-authoring";
import { describePackageTrigger } from "../lib/package-api";
import { describeTriggerPair } from "../lib/deployment-api";

describe("the events trigger", () => {
  it("is a known trigger type that carries no pattern and is always configured", () => {
    expect(AUTOMATION_TRIGGER_TYPES).toContain("events");
    expect(isAutomationTriggerType("events")).toBe(true);
    expect(triggerCarriesPattern("events")).toBe(false);
    expect(triggerIsConfigured("events", "", "", false)).toBe(true);
  });

  it("is described in words everywhere", () => {
    expect(describeAutomationTrigger({ triggerType: "events" })).toBe("Approved events");
    expect(describePackageTrigger({ type: "events" })).toBe("Approved events");
    expect(describeTriggerPair({ trigger: { type: "events", topic: null, cronExpression: null } as never, condition: null })).toBe("Approved events");
  });

  it("is offered by the selector, with a hint and no topic field", () => {
    const onValidityChange = vi.fn();
    render(<TriggerSelector triggerType="events" mqttTopic="" cronExpression="" onTriggerTypeChange={vi.fn()} onMqttTopicChange={vi.fn()} onCronExpressionChange={vi.fn()} onValidityChange={onValidityChange} />);
    expect(screen.getByRole("button", { name: "Events" })).toBeInTheDocument();
    expect(screen.getByText(/approved event subscription delivers a declared event/)).toBeInTheDocument();
    expect(screen.queryByPlaceholderText(/topic/i)).toBeNull();
    expect(onValidityChange).toHaveBeenLastCalledWith(true);
  });
});
