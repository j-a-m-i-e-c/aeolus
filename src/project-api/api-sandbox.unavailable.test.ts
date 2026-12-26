import { expect, it, vi } from "vitest";

vi.mock("isolated-vm", () => { throw new Error("Native binding missing"); });

it("refuses Project API calls without reading state or claiming capacity when the addon cannot load", async () => {
  const { activeApiInvocations, invokeApiHandler } = await import("./api-sandbox.js");
  const state = { get: vi.fn(), getAll: vi.fn() };
  const result = await invokeApiHandler("", "handle", { routeId: "r", params: {} }, state);
  expect(result).toEqual({
    ok: false, reason: "unavailable", detail: "isolated-vm is not available", durationMs: 0,
  });
  expect(state.get).not.toHaveBeenCalled();
  expect(state.getAll).not.toHaveBeenCalled();
  expect(activeApiInvocations()).toBe(0);
});
