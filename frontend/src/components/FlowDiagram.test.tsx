import { render, screen } from "@testing-library/react";
import { expect, it } from "vitest";
import { FlowDiagram } from "./FlowDiagram";

it("shows the trigger, both exits from each condition and the ordered actions", () => {
  const { container } = render(<FlowDiagram
    trigger=" Tank   updated "
    conditions={["Tank low", "Pump available"]}
    actions={["Start pump", "Notify operator"]}
  />);
  expect(Array.from(container.querySelectorAll("text"), node => node.textContent)).toEqual([
    "Tank updated", "Tank low", "Yes", "No", "Pump available", "Yes", "No", "Start pump", "Notify operator",
  ]);
  expect(container.querySelectorAll("line[marker-end]")).toHaveLength(6);
});

it("supports a direct action and an empty draft without inventing branches", () => {
  const { rerender } = render(<FlowDiagram trigger="Manual" conditions={[]} actions={["Notify"]} />);
  expect(screen.getByText("Notify")).toBeVisible();
  expect(screen.queryByText("Yes")).toBeNull();
  rerender(<FlowDiagram trigger="Manual" conditions={[]} actions={[]} />);
  expect(screen.queryByText("Notify")).toBeNull();
  expect(screen.getByText("Manual")).toBeVisible();
});

it("bounds each visible label and preserves literal markup as text", () => {
  render(<FlowDiagram trigger={"T".repeat(27)} conditions={["C".repeat(19)]} actions={["<test>", "A".repeat(27)]} />);
  expect(screen.getByText("T".repeat(25) + "…")).toBeVisible();
  expect(screen.getByText("C".repeat(17) + "…")).toBeVisible();
  expect(screen.getByText("A".repeat(25) + "…")).toBeVisible();
  expect(screen.getByText("<test>")).toBeVisible();
});
