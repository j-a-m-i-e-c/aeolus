// frontend/src/lib/deployment-api.test.ts — the deployment history client: requests,
// refusals parsed with what runs afterwards, and the plain-words descriptions.
import { describe, it, expect, vi, beforeEach } from "vitest";
import {
  DeploymentRequestError,
  describeOrigin,
  describeRestoreRefusal,
  describeRuntime,
  describeTriggerPair,
  fetchDeploymentHistory,
  restoreDeployment,
} from "./deployment-api";

const { mockAuthFetch } = vi.hoisted(() => ({ mockAuthFetch: vi.fn() }));
vi.mock("./auth-fetch", () => ({ authFetch: mockAuthFetch }));
vi.mock("./env", () => ({ API_URL: "http://test.local", PUBLIC_DEMO: false }));

describe("deployment-api", () => {
  beforeEach(() => { mockAuthFetch.mockReset(); });

  it("restores with the previewed revision and a trimmed note, never caching", async () => {
    mockAuthFetch.mockResolvedValue({ ok: true, status: 200, json: async () => ({ revision: 5 }) });
    await restoreDeployment("a 1", 2, 4, { trigger: "current", note: "   " });
    const [url, init] = mockAuthFetch.mock.calls[0]!;
    expect(url).toBe("http://test.local/api/automations/a%201/deployments/2/restore");
    expect(init).toMatchObject({ method: "POST", cache: "no-store", headers: { "If-Match": '"4"', "Content-Type": "application/json" } });
    expect((init.headers as Record<string, string>)["X-Aeolus-Mutation-Id"]).toBeTruthy();
    expect(JSON.parse(String(init.body))).toEqual({ trigger: "current" });

    await fetchDeploymentHistory("a1");
    expect(mockAuthFetch.mock.calls[1]![1].headers["X-Aeolus-Mutation-Id"]).toBeUndefined();
  });

  it("parses a refusal with its reason and the runtime it left, and copes with a body that is not JSON", async () => {
    mockAuthFetch.mockResolvedValueOnce({ ok: false, status: 409, json: async () => ({ error: "Drained too slowly", details: { reason: "drain-timeout", running: 2, runtime: { state: "running", generation: 2, since: 1 } } }) });
    const error = await fetchDeploymentHistory("a1").catch((e: unknown) => e) as DeploymentRequestError;
    expect(error).toBeInstanceOf(DeploymentRequestError);
    expect([error.status, error.reason, error.message, error.details.running]).toEqual([409, "drain-timeout", "Drained too slowly", 2]);
    expect(error.runtime).toEqual({ state: "running", generation: 2, since: 1 });

    mockAuthFetch.mockResolvedValueOnce({ ok: false, status: 502, json: async () => { throw new Error("not json"); } });
    const opaque = await fetchDeploymentHistory("a1").catch((e: unknown) => e) as DeploymentRequestError;
    expect([opaque.status, opaque.reason, opaque.message, opaque.runtime]).toEqual([502, undefined, "Request failed (502)", null]);
  });

  it("describes every origin", () => {
    expect(["baseline", "created", "installed", "source", "metadata"].map((origin) => describeOrigin({ origin: origin as never, restoredFromGeneration: null }))).toEqual([
      "Recorded when history began", "Created", "Installed from a package", "Source or trigger saved", "Package details saved",
    ]);
    expect(describeOrigin({ origin: "restored", restoredFromGeneration: 3 })).toBe("Restored from version 3");
    expect(describeOrigin({ origin: "restored", restoredFromGeneration: null })).toBe("Restored");
  });

  it("describes every trigger and condition pair", () => {
    const trigger = (type: string | null, topic: string | null, cronExpression: string | null = null) => ({ type, topic, cronExpression });
    expect(describeTriggerPair({ trigger: trigger("cron", null, "*/5 * * * *"), condition: null })).toBe("Schedule */5 * * * *");
    expect(describeTriggerPair({ trigger: trigger("none", ""), condition: null })).toBe("No trigger");
    expect(describeTriggerPair({ trigger: trigger("shared-state", "site/tank"), condition: null })).toBe("Shared State site/tank");
    expect(describeTriggerPair({ trigger: trigger("mqtt", "sensor/tank"), condition: { type: "value_above", value: "5" } })).toBe("MQTT sensor/tank, when value_above 5");
    expect(describeTriggerPair({ trigger: trigger(null, null), condition: { type: "changed", value: null } })).toBe("MQTT, when changed");
  });

  it("describes every runtime state", () => {
    expect(describeRuntime(null)).toEqual({ tone: "off", text: "Not started yet" });
    expect(describeRuntime({ state: "running", generation: 3, since: 1 })).toEqual({ tone: "ok", text: "Running version 3" });
    expect(describeRuntime({ state: "running", generation: null, since: 1 })).toEqual({ tone: "ok", text: "Running its current source" });
    expect(describeRuntime({ state: "stopped", generation: 3, since: 1 })).toEqual({ tone: "off", text: "Disabled (version 3)" });
    expect(describeRuntime({ state: "paused", generation: 3, reason: "restoring", running: 1, since: 1 }).text).toBe("Restoring: waiting for 1 running execution");
    expect(describeRuntime({ state: "paused", generation: 3, reason: "restoring", running: 2, since: 1 }).text).toBe("Restoring: waiting for 2 running executions");
    expect(describeRuntime({ state: "paused", generation: 3, reason: "drained", running: 0, since: 1 })).toEqual({ tone: "warn", text: "Paused (version 3)" });
    expect(describeRuntime({ state: "not-running", generation: 3, reason: "projection-mismatch", message: "Active source not running.", since: 1 })).toEqual({ tone: "error", text: "Active source not running." });
  });

  it("explains every restore refusal, and passes through anything else", () => {
    const reasons = ["revision-changed", "restore-in-progress", "drain-timeout", "bindings-incomplete", "compile-failed", "already-current", "history-full", "busy"];
    const texts = reasons.map((reason) => describeRestoreRefusal(new DeploymentRequestError(409, "server text", reason)));
    expect(new Set(texts).size).toBe(reasons.length);
    expect(texts.every((text) => text !== "server text")).toBe(true);
    expect(describeRestoreRefusal(new DeploymentRequestError(500, "server text"))).toBe("server text");
  });
});
