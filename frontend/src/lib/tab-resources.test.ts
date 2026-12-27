import { describe, expect, it, vi } from "vitest";
import { request } from "./api-client";
import { consumeLocalMutation } from "./mutation-id";
import { fetchTabInventory, saveTabResources } from "./tab-resources";

vi.mock("./api-client", () => ({ request: vi.fn() }));

describe("tab resource requests", () => {
  it("reads a fresh inventory and sends a conditional selection update with an echo ID", async () => {
    vi.mocked(request).mockResolvedValueOnce({ devices: [] }).mockResolvedValueOnce({ revision: 5 });
    await expect(fetchTabInventory()).resolves.toEqual({ devices: [] });
    expect(request).toHaveBeenCalledWith("/api/layout/inventory", { cache: "no-store" });
    const empty = { deviceIds: [], projectIds: [], homeProjectIds: [], collections: [], warnings: [] };
    await expect(saveTabResources("water", empty, 4)).resolves.toEqual({ revision: 5 });
    expect(request).toHaveBeenLastCalledWith("/api/layout/resources", {
      method: "PUT", headers: { "If-Match": '"4"', "X-Aeolus-Mutation-Id": expect.any(String) },
      body: JSON.stringify({ tabId: "water", resources: empty }),
    });
    const options = vi.mocked(request).mock.calls.at(-1)?.[1];
    expect(consumeLocalMutation(new Headers(options?.headers).get("X-Aeolus-Mutation-Id"))).toBe(true);
  });

  it("rejects an unconfirmed reset", async () => {
    vi.mocked(request).mockResolvedValueOnce({ revision: 6 });
    await expect(saveTabResources("power", null, 4)).rejects.toThrow("Could not confirm");
  });
});
