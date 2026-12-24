import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, expect, it, vi } from "vitest";
import { CopyButton } from "./ui";

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(document, "execCommand");
});

it.each(["close", "replace"])("does not fall back to copying a stale key after %s", async change => {
  let deny!: (error: Error) => void;
  const writeText = vi.fn(() => new Promise<void>((_, reject) => { deny = reject; }));
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  const fallback = vi.fn(() => true);
  Object.defineProperty(document, "execCommand", { configurable: true, value: fallback });

  const view = render(<CopyButton text="previous" label="Copy API key" />);
  fireEvent.click(screen.getByRole("button"));
  expect(writeText).toHaveBeenCalledWith("previous");
  if (change === "close") view.unmount();
  else view.rerender(<CopyButton text="next" label="Copy API key" />);
  await act(async () => { deny(new Error("denied")); });

  expect(fallback).not.toHaveBeenCalled();
  if (change === "replace") {
    expect(screen.getByRole("button")).toBeEnabled();
    expect(screen.getByRole("button")).toHaveTextContent(/^Copy$/);
  }
});

it("announces denied copy without hiding the code behind a long overlay", async () => {
  vi.useFakeTimers();
  vi.stubGlobal("navigator", { clipboard: { writeText: vi.fn().mockRejectedValue(new Error("denied")) } });
  Object.defineProperty(document, "execCommand", { configurable: true, value: () => false });
  render(<CopyButton text="example" label="Copy example" />);
  const copy = screen.getByRole("button", { name: "Copy example" });
  await act(async () => { copy.click(); });
  expect(copy).toHaveTextContent(/^Failed$/);
  expect(screen.getByRole("status")).toHaveTextContent(/copy it manually/);
  act(() => { vi.advanceTimersByTime(2000); });
  expect(screen.getByRole("status")).toBeEmptyDOMElement();
  expect(copy).toHaveTextContent(/^Copy$/);
});
