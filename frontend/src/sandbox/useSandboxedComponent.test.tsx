// frontend/src/sandbox/useSandboxedComponent.test.tsx — which UI module the hook asks for
// (F2-D2). An automation frame names the deployment generation it presents, so the server
// can refuse a superseded UI with 409; a new generation rebuilds the frame. The iframe
// handshake itself needs a real browser and is covered by Playwright.
import { describe, it, expect, vi, beforeEach } from "vitest";
import { renderHook, waitFor } from "@testing-library/react";
import { useSandboxedComponent } from "./useSandboxedComponent";
import type { PropsPayload } from "./rpc-types";

const { mockAuthFetch } = vi.hoisted(() => ({ mockAuthFetch: vi.fn() }));
vi.mock("../lib/auth-fetch", () => ({ authFetch: mockAuthFetch }));
vi.mock("../lib/env", () => ({ API_URL: "http://test.local:3001", PUBLIC_DEMO: false }));

const PROPS = { entityType: "automation", ruleId: "r1" } as unknown as PropsPayload;
const response = (status: number, body = "export default () => null;") =>
  ({ ok: status >= 200 && status < 300, status, text: async () => body }) as Response;
const urls = () => mockAuthFetch.mock.calls.map(([url]) => String(url));

describe("useSandboxedComponent module request (F2-D2)", () => {
  beforeEach(() => {
    mockAuthFetch.mockReset();
    mockAuthFetch.mockResolvedValue(response(200));
  });

  it("names the presented generation for an automation, and nothing without one or for a panel", async () => {
    renderHook(() => useSandboxedComponent("automation", "r1", true, PROPS, "untrusted", false, false, 3));
    renderHook(() => useSandboxedComponent("automation", "r2", true, PROPS));
    renderHook(() => useSandboxedComponent("panel", "p1", true, PROPS, "untrusted", false, false, 3));
    await waitFor(() => expect(mockAuthFetch).toHaveBeenCalledTimes(3));
    expect(urls()).toEqual([
      "http://test.local:3001/api/automations/r1/ui-module?generation=3",
      "http://test.local:3001/api/automations/r2/ui-module",
      "http://test.local:3001/api/panels/p1/ui-module",
    ]);
  });

  it("rebuilds the frame for a new generation, and only then", async () => {
    const { rerender } = renderHook(
      ({ generation, enabled }: { generation: number; enabled: boolean }) =>
        useSandboxedComponent("automation", "r1", true, { ...PROPS, enabled } as PropsPayload, "untrusted", false, false, generation),
      { initialProps: { generation: 3, enabled: true } },
    );
    await waitFor(() => expect(mockAuthFetch).toHaveBeenCalledTimes(1));
    rerender({ generation: 3, enabled: false });
    rerender({ generation: 4, enabled: false });
    await waitFor(() => expect(mockAuthFetch).toHaveBeenCalledTimes(2));
    expect(urls()[1]).toBe("http://test.local:3001/api/automations/r1/ui-module?generation=4");
  });

  it("cancels pending module reads on generation changes and teardown", () => {
    mockAuthFetch.mockImplementation(() => new Promise(() => {}));
    const { result, rerender, unmount } = renderHook(
      (generation) => useSandboxedComponent("automation", "r1", true, PROPS, "untrusted", false, false, generation),
      { initialProps: 3 },
    );
    rerender(4);
    expect(mockAuthFetch.mock.calls[0][1].signal.aborted).toBe(true);
    expect(mockAuthFetch.mock.calls[1][1].signal.aborted).toBe(false);
    expect(result.current.status).toBe("loading");
    unmount();
    expect(mockAuthFetch.mock.calls[1][1].signal.aborted).toBe(true);
  });

  it.each([
    [new TypeError("Fetch failed"), "Connection error — could not reach the server"],
    [new Error("Module unavailable"), "Module unavailable"],
    [null, "Failed to load UI module"],
  ] as const)("clears the failure for %s when the UI is removed", async (reason, message) => {
    mockAuthFetch.mockRejectedValueOnce(reason);
    const { result, rerender } = renderHook(
      (hasUi) => useSandboxedComponent("automation", "r1", hasUi, PROPS),
      { initialProps: false },
    );
    expect(result.current.status).toBe("idle");
    expect(mockAuthFetch).not.toHaveBeenCalled();
    rerender(true);
    await waitFor(() => expect(result.current.status).toBe("error"));
    expect(result.current.error).toBe(message);
    rerender(false);
    expect(result.current.status).toBe("idle");
    expect(result.current.error).toBeNull();
    expect(mockAuthFetch).toHaveBeenCalledOnce();
  });

  it("reports a superseded UI as changed, not as a load failure", async () => {
    mockAuthFetch.mockResolvedValue(response(409));
    const { result } = renderHook(() => useSandboxedComponent("automation", "r1", true, PROPS, "untrusted", false, false, 3));
    await waitFor(() => expect(result.current.status).toBe("error"));
    expect(result.current.error).toBe("This automation's UI has changed. Reload to show the current version.");

    mockAuthFetch.mockResolvedValue(response(500));
    const other = renderHook(() => useSandboxedComponent("automation", "r1", true, PROPS, "untrusted", false, false, 3));
    await waitFor(() => expect(other.result.current.error).toBe("Failed to load UI module (500)"));
  });
});
