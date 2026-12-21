import { afterEach, describe, expect, it, vi } from "vitest";

const fetcher = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock("./auth-fetch", () => fetcher);
vi.mock("./env", () => ({ API_URL: "http://aeolus.local:3001" }));

import {
  CONTRACTS_EXAMPLE, CONTRACTS_TEMPLATE, EventContractsRequestError, inspectEventContracts, type InspectResult,
} from "./event-contracts-api";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

afterEach(() => fetcher.authFetch.mockReset());

describe("inspectEventContracts", () => {
  it("posts the draft and returns the server's result", async () => {
    const result: InspectResult = { ok: true, contracts: { strict: false, publishes: [], subscribes: [] } };
    fetcher.authFetch.mockResolvedValue(json(200, result));
    const controller = new AbortController();
    await expect(inspectEventContracts("{}", controller.signal)).resolves.toEqual(result);
    expect(fetcher.authFetch).toHaveBeenCalledWith("http://aeolus.local:3001/api/event-contracts/inspect", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ source: "{}" }),
      signal: controller.signal,
    });
  });

  it("sends no signal when none is given", async () => {
    fetcher.authFetch.mockResolvedValue(json(200, { ok: false, errors: [] }));
    await inspectEventContracts("x");
    expect(fetcher.authFetch.mock.calls[0][1]).not.toHaveProperty("signal");
  });

  it("raises the server's message with the status", async () => {
    fetcher.authFetch.mockResolvedValue(json(403, { error: "Not available in the public demo" }));
    const error = await inspectEventContracts("{}").catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EventContractsRequestError);
    expect(error).toMatchObject({ status: 403, message: "Not available in the public demo" });
  });

  it("falls back to a generic message when the body says nothing useful", async () => {
    fetcher.authFetch.mockResolvedValue(new Response("<html>", { status: 502 }));
    await expect(inspectEventContracts("{}")).rejects.toMatchObject({ status: 502, message: "The contracts could not be checked (502)" });
    fetcher.authFetch.mockResolvedValue(json(500, { error: { code: 1 } }));
    await expect(inspectEventContracts("{}")).rejects.toMatchObject({ status: 500, message: "The contracts could not be checked (500)" });
  });
});

describe("contract starting points", () => {
  it("creates a file that publishes and subscribes to nothing", () => {
    expect(JSON.parse(CONTRACTS_TEMPLATE)).toEqual({ formatVersion: 1, publishes: [], subscribes: [] });
    expect(CONTRACTS_TEMPLATE.endsWith("\n")).toBe(true);
  });

  it("offers an example event in the declared shape", () => {
    expect(JSON.parse(CONTRACTS_EXAMPLE)).toMatchObject({ name: "tank.low", version: 1, schema: { type: "object" } });
  });
});
