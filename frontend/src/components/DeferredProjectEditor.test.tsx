import { fireEvent, render, screen } from "@testing-library/react";
import { expect, it, vi } from "vitest";
import { DeferredProjectEditor } from "./DeferredProjectEditor";

vi.mock("./AutomationProjectEditor", () => ({
  get AutomationProjectEditor() {
    throw new Error("Editor chunk unavailable");
  },
}));

it("keeps the host mounted and exposes the current draft for copying if the editor cannot load", async () => {
  const save = vi.fn();
  const change = vi.fn();
  function draw(content: string) {
    const project = {
      logicEntry: "index.ts", uiEntry: "ui.tsx",
      files: [{ path: "index.ts", content }, { path: "ui.tsx", content: "<div />" }],
    };
    return (
      <>
        <input aria-label="Name" />
        <DeferredProjectEditor project={project} onChange={change} onSave={save} />
      </>
    );
  }
  const caught = vi.fn();
  const { rerender } = render(draw("original"), { onCaughtError: caught });
  expect(screen.getByRole("status")).toHaveTextContent("Loading project editor");
  fireEvent.change(screen.getByLabelText("Name"), { target: { value: "Water tank" } });
  expect(await screen.findByRole("alert")).toHaveTextContent("The project editor is unavailable");
  expect(caught).toHaveBeenCalledWith(expect.objectContaining({ message: "Editor chunk unavailable" }), expect.anything());
  rerender(draw("recovered"));
  expect(screen.getByLabelText("Name")).toHaveValue("Water tank");
  fireEvent.click(screen.getByText("index.ts"));
  expect(screen.getByLabelText("index.ts")).toHaveValue("recovered");
  expect(screen.getByLabelText("index.ts")).toHaveAttribute("readonly");
  fireEvent.click(screen.getByText("ui.tsx"));
  expect(screen.getByLabelText("ui.tsx")).toHaveValue("<div />");
  expect(change).not.toHaveBeenCalled();
  expect(save).not.toHaveBeenCalled();
});
