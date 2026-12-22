import { afterEach, describe, expect, it, vi } from "vitest";

const fetcher = vi.hoisted(() => ({ authFetch: vi.fn() }));
vi.mock("./auth-fetch", () => fetcher);
vi.mock("./env", () => ({ API_URL: "http://aeolus.local:3001" }));

import {
  approveSubscription, bindSubscription, describeDrop, describeSubscription, describeSubscriptionRefusal,
  EventSubscriptionsRequestError, fetchEventProducers, fetchEventSubscriptions, withdrawSubscription,
} from "./event-subscriptions-api";
import { clearRememberedMutations, consumeLocalMutation } from "./mutation-id";

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });
const sent = () => fetcher.authFetch.mock.calls.at(-1) as [string, RequestInit & { headers: Record<string, string> }];

afterEach(() => {
  fetcher.authFetch.mockReset();
  clearRememberedMutations();
});

describe("event subscription requests", () => {
  it("reads without a mutation id and never from a cache", async () => {
    fetcher.authFetch.mockResolvedValue(json(200, { automationId: "a b", aliases: [], undeclared: [], contractsReadable: true }));
    await fetchEventSubscriptions("a b");
    expect(sent()[0]).toBe("http://aeolus.local:3001/api/automations/a%20b/event-subscriptions");
    expect(sent()[1].cache).toBe("no-store");
    expect(sent()[1].headers["X-Aeolus-Mutation-Id"]).toBeUndefined();
    fetcher.authFetch.mockResolvedValue(json(200, { producers: [] }));
    await fetchEventProducers("tank.low", 2);
    expect(sent()[0]).toBe("http://aeolus.local:3001/api/event-producers?event=tank.low&version=2");
  });

  it("binds a new alias with If-None-Match: *, and rebinds with its revision", async () => {
    fetcher.authFetch.mockImplementation(async () => json(200, { subscription: {} }));
    await bindSubscription("c1", "sourceTank", "p1", null);
    const [url] = sent();
    let [, init] = sent();
    expect(url).toBe("http://aeolus.local:3001/api/automations/c1/event-subscriptions/sourceTank/binding");
    expect(init.method).toBe("PUT");
    expect(init.headers["If-None-Match"]).toBe("*");
    expect(init.headers["If-Match"]).toBeUndefined();
    expect(JSON.parse(String(init.body))).toEqual({ producerAutomationId: "p1" });
    // The echo of this browser's own change is recognised on the WebSocket.
    expect(consumeLocalMutation(init.headers["X-Aeolus-Mutation-Id"])).toBe(true);

    await bindSubscription("c1", "sourceTank", "p2", 4);
    [, init] = sent();
    expect(init.headers["If-Match"]).toBe('"4"');
    expect(init.headers["If-None-Match"]).toBeUndefined();
  });

  it("approves the reviewed digest, and withdraws, each with the revision", async () => {
    fetcher.authFetch.mockImplementation(async () => json(200, { subscription: {} }));
    await approveSubscription("c1", "sourceTank", 5, "ab".repeat(32));
    let [url, init] = sent();
    expect(url).toMatch(/\/sourceTank\/approve$/);
    expect(init).toMatchObject({ method: "POST", headers: { "If-Match": '"5"' } });
    expect(JSON.parse(String(init.body))).toEqual({ expectedDigest: "ab".repeat(32) });
    await withdrawSubscription("c1", "sourceTank", 6);
    [url, init] = sent();
    expect(url).toMatch(/\/sourceTank\/withdraw$/);
    expect(init).toMatchObject({ method: "POST", headers: { "If-Match": '"6"' } });
  });

  it("raises the server's message, reason and details", async () => {
    fetcher.authFetch.mockResolvedValue(json(409, { error: "changed", details: { reason: "contract-changed", digest: "cd".repeat(32) } }));
    const error = await approveSubscription("c1", "a", 1, "ab".repeat(32)).catch((e: unknown) => e);
    expect(error).toBeInstanceOf(EventSubscriptionsRequestError);
    expect(error).toMatchObject({ status: 409, message: "changed", reason: "contract-changed", details: { digest: "cd".repeat(32) } });
    fetcher.authFetch.mockResolvedValue(new Response("<html>", { status: 502 }));
    await expect(fetchEventSubscriptions("c1")).rejects.toMatchObject({ status: 502, message: "Request failed (502)", reason: undefined, details: {} });
    fetcher.authFetch.mockResolvedValue(json(400, { error: "Validation failed", details: [{ path: ["x"] }] }));
    await expect(fetchEventSubscriptions("c1")).rejects.toMatchObject({ status: 400, reason: undefined, details: {} });
  });
});

describe("event subscription wording", () => {
  it("names each state and why", () => {
    expect(describeSubscription(null)).toMatchObject({ tone: "off", label: "Not bound" });
    expect(describeSubscription({ status: "approved", reason: null })).toMatchObject({ tone: "ok", label: "Approved" });
    expect(describeSubscription({ status: "pending", reason: "rebound" }).detail).toMatch(/bound to a new producer/);
    expect(describeSubscription({ status: "pending", reason: null }).detail).toMatch(/^Waiting for an admin/);
    expect(describeSubscription({ status: "stale", reason: "producer-contract-changed" }).detail).toMatch(/^The producer's contract changed/);
    expect(describeSubscription({ status: "stale", reason: null }).detail).toMatch(/^The contract changed/);
    expect(describeSubscription({ status: "unavailable", reason: "producer-deleted" })).toMatchObject({ tone: "error", detail: expect.stringMatching(/^The producer was deleted/) });
    expect(describeSubscription({ status: "unavailable", reason: null }).detail).toMatch(/^The producer or the alias is gone/);
    expect(describeSubscription({ status: "withdrawn", reason: "access-recovery" }).detail).toMatch(/^Withdrawn by machine-access recovery\. Bind it again/);
    expect(describeSubscription({ status: "withdrawn", reason: null }).detail).toMatch(/^Withdrawn\./);
    expect(describeSubscription({ status: "stale", reason: "something-new" }).detail).toMatch(/^Something-new\./);
  });

  it("names drop reasons", () => {
    expect(describeDrop("queue_full")).toBe("consumer queue full");
    expect(describeDrop("brand_new")).toBe("brand new");
  });

  it("explains each refusal, journal and suspension failures included", () => {
    const refused = (status: number, reason?: string, message = "server text") => describeSubscriptionRefusal(new EventSubscriptionsRequestError(status, message, reason));
    expect(refused(403)).toMatch(/admins only, never in the public demo/);
    expect(refused(503, "machine-access-suspended")).toMatch(/refused while machine access is suspended/);
    expect(refused(503, "durability", "The access journal could not be written (EIO)")).toBe("The access journal could not record this change, so nothing changed and any approval still stands. The access journal could not be written (EIO)");
    for (const [reason, text] of [
      ["revision-changed", /changed on the server/], ["contract-changed", /review the new contract/], ["already-approved", /already approved/],
      ["needs-rebind", /bound again/], ["declaration-changed", /different event or version/], ["producer-not-declaring", /no longer publishes/],
      ["producer-missing", /no longer exists/], ["self-subscription", /its own events/], ["alias-not-declared", /Save the project first/],
      ["fan-out-limit", /\(32\)/], ["contracts-invalid", /cannot be read/],
    ] as const) expect(refused(409, reason)).toMatch(text);
    expect(refused(409, "unknown", "as the server said")).toBe("as the server said");
    expect(describeSubscriptionRefusal(new Error("offline"))).toBe("offline");
    expect(describeSubscriptionRefusal("nope")).toBe("The request failed");
  });
});
