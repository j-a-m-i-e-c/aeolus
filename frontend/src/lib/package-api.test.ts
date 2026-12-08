// frontend/src/lib/package-api.test.ts — the package client sends what the server
// expects (media type, If-Match, mutation ids) and reports refusals by reason.
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";

const { mockAuthFetch } = vi.hoisted(() => ({ mockAuthFetch: vi.fn() }));
vi.mock("./auth-fetch", () => ({ authFetch: mockAuthFetch }));
vi.mock("./env", () => ({ API_URL: "http://test.local:3001", PUBLIC_DEMO: false }));

import {
  deleteLibraryEntry,
  describePackageTrigger,
  downloadText,
  enableReviewed,
  exportPackage,
  fetchActivation,
  fetchLibrary,
  fetchLibraryEntry,
  fetchPackageMetadata,
  importPackage,
  inspectPackage,
  installLibraryEntry,
  PACKAGE_MEDIA_TYPE,
  PackageRequestError,
  readFileText,
  savePackageMetadata,
  saveRoleBindings,
  shortDigest,
} from "./package-api";

const json = (body: unknown, status = 200, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json", ...headers } });
const headersOf = (call = 0) => (mockAuthFetch.mock.calls[call]![1] as RequestInit).headers as Record<string, string>;

beforeEach(() => mockAuthFetch.mockReset());

describe("package-api", () => {
  it("sends package documents as themselves in the package media type", async () => {
    mockAuthFetch.mockImplementation(() => Promise.resolve(json({ summary: {} })));
    await inspectPackage("{\"format\":1}");
    expect(mockAuthFetch.mock.calls[0]![0]).toBe("http://test.local:3001/api/project-packages/inspect");
    const init = mockAuthFetch.mock.calls[0]![1] as RequestInit;
    expect(init).toMatchObject({ method: "POST", body: "{\"format\":1}", cache: "no-store" });
    expect(headersOf()["Content-Type"]).toBe(PACKAGE_MEDIA_TYPE);
    expect(headersOf()["X-Aeolus-Mutation-Id"]).toBeTruthy();
    await importPackage("doc");
    expect(mockAuthFetch.mock.calls[1]![0]).toMatch(/\/api\/project-packages\/library$/);
  });

  it("enables, binds and saves metadata against a revision", async () => {
    mockAuthFetch.mockImplementation(() => Promise.resolve(json({})));
    await enableReviewed("a 1", 4);
    expect(mockAuthFetch.mock.calls[0]![0]).toBe("http://test.local:3001/api/automations/a%201/toggle");
    expect(mockAuthFetch.mock.calls[0]![1]).toMatchObject({ method: "PATCH", body: JSON.stringify({ enabled: true }) });
    expect(headersOf(0)["If-Match"]).toBe('"4"');
    await saveRoleBindings("a1", 5, { pump: "p1", level: null });
    expect(mockAuthFetch.mock.calls[1]![1]).toMatchObject({ method: "PUT", body: JSON.stringify({ bindings: { pump: "p1", level: null } }) });
    expect(headersOf(1)["If-Match"]).toBe('"5"');
    await savePackageMetadata("a1", 6, { package: { id: "x.y", name: "X", version: "1.0.0" }, requirements: { roles: [], connectors: [] } });
    expect(headersOf(2)["If-Match"]).toBe('"6"');
    await installLibraryEntry("l1", { trigger: { type: "none" } });
    expect(mockAuthFetch.mock.calls[3]![0]).toMatch(/\/library\/l1\/install$/);
    await fetchActivation("a1");
    expect(mockAuthFetch.mock.calls[4]![0]).toMatch(/\/api\/automations\/a1\/activation$/);
    expect(headersOf(4)["X-Aeolus-Mutation-Id"]).toBeUndefined();
    await fetchLibrary();
    await fetchLibraryEntry("l1");
    expect(mockAuthFetch.mock.calls[6]![0]).toMatch(/\/library\/l1$/);
  });

  it("treats 204 as no body", async () => {
    mockAuthFetch.mockResolvedValue(new Response(null, { status: 204 }));
    await expect(deleteLibraryEntry("l1")).resolves.toBeUndefined();
    expect(mockAuthFetch.mock.calls[0]![1]).toMatchObject({ method: "DELETE" });
  });

  it("reports a refusal with its reason, problems and current revision", async () => {
    mockAuthFetch.mockResolvedValue(json({ error: "Changed", details: { reason: "revision-changed", revision: 3, problems: [{ role: "pump", message: "x" }] } }, 409));
    const error = await enableReviewed("a1", 2).catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(PackageRequestError);
    expect(error).toMatchObject({ status: 409, message: "Changed", reason: "revision-changed", revision: 3, problems: [{ role: "pump", message: "x" }] });
  });

  it("falls back to the status when a refusal has no usable body", async () => {
    mockAuthFetch.mockResolvedValue(new Response("<html>", { status: 502 }));
    const error = await fetchLibrary().catch((caught: unknown) => caught) as PackageRequestError;
    expect(error).toMatchObject({ status: 502, message: "Request failed (502)", reason: undefined, problems: [], revision: undefined });
  });

  it("returns null for an automation without package metadata, and rethrows anything else", async () => {
    mockAuthFetch.mockResolvedValueOnce(json({ error: "none" }, 404));
    await expect(fetchPackageMetadata("a1")).resolves.toBeNull();
    mockAuthFetch.mockResolvedValueOnce(json({ error: "no" }, 403));
    await expect(fetchPackageMetadata("a1")).rejects.toMatchObject({ status: 403 });
    mockAuthFetch.mockResolvedValueOnce(json({ automationId: "a1" }));
    await expect(fetchPackageMetadata("a1")).resolves.toEqual({ automationId: "a1" });
  });

  it("exports exactly a revision and reads the file name and revision from the response", async () => {
    mockAuthFetch.mockResolvedValueOnce(new Response("{doc}", { status: 200, headers: { "Content-Disposition": 'attachment; filename="com.x-1.0.0.aeolus-project.json"', ETag: '"7"' } }));
    await expect(exportPackage("a1", 7)).resolves.toEqual({ text: "{doc}", filename: "com.x-1.0.0.aeolus-project.json", revision: 7 });
    expect(headersOf(0)["If-Match"]).toBe('"7"');
    mockAuthFetch.mockResolvedValueOnce(new Response("{doc}", { status: 200 }));
    await expect(exportPackage("a1", 2)).resolves.toEqual({ text: "{doc}", filename: "package.aeolus-project.json", revision: 2 });
    // Cross-origin, the headers are hidden: the name comes from the document itself.
    const document = JSON.stringify({ package: { id: "com.x", version: "2.1.0" } });
    mockAuthFetch.mockResolvedValueOnce(new Response(document, { status: 200 }));
    await expect(exportPackage("a1", 3)).resolves.toEqual({ text: document, filename: "com.x-2.1.0.aeolus-project.json", revision: 3 });
    mockAuthFetch.mockResolvedValueOnce(new Response(JSON.stringify({ package: { id: 1 } }), { status: 200 }));
    await expect(exportPackage("a1", 3)).resolves.toMatchObject({ filename: "package.aeolus-project.json" });
    mockAuthFetch.mockResolvedValueOnce(json({ error: "Set the package name", details: { reason: "no-package-metadata" } }, 409));
    await expect(exportPackage("a1", 2)).rejects.toMatchObject({ reason: "no-package-metadata" });
  });

  it("describes triggers and shortens digests", () => {
    expect(describePackageTrigger({ type: "cron", cronExpression: "*/5 * * * *" })).toBe("Schedule */5 * * * *");
    expect(describePackageTrigger({ type: "cron" })).toBe("Schedule");
    expect(describePackageTrigger({ type: "none" })).toMatch(/no trigger/);
    expect(describePackageTrigger({ type: "shared-state", topic: "tank/level" })).toBe("Shared State tank/level");
    expect(describePackageTrigger({ type: "shared-state" })).toBe("Shared State");
    expect(describePackageTrigger({ type: "mqtt", topic: "a/b" })).toBe("MQTT a/b");
    expect(describePackageTrigger({ type: "mqtt" })).toMatch(/no topic/);
    expect(shortDigest("a".repeat(58) + "bcdefg")).toBe(`${"a".repeat(12)}…bcdefg`);
  });

  it("reads a chosen file as text, and reports a file that cannot be read", async () => {
    await expect(readFileText(new Blob(["{\"a\":1}"]))).resolves.toBe("{\"a\":1}");
    const original = globalThis.FileReader;
    class Failing {
      result: unknown = null;
      error: Error | null = null;
      onload: (() => void) | null = null;
      onerror: (() => void) | null = null;
      readAsText() { setTimeout(() => this.onerror?.(), 0); }
    }
    class NoText extends Failing {
      readAsText() { this.result = new ArrayBuffer(1); setTimeout(() => this.onload?.(), 0); }
    }
    try {
      globalThis.FileReader = Failing as unknown as typeof FileReader;
      await expect(readFileText(new Blob(["x"]))).rejects.toThrow("The file could not be read");
      globalThis.FileReader = NoText as unknown as typeof FileReader;
      await expect(readFileText(new Blob(["x"]))).resolves.toBe("");
    } finally {
      globalThis.FileReader = original;
    }
  });

  describe("downloadText", () => {
    const original = { create: URL.createObjectURL, revoke: URL.revokeObjectURL };
    afterEach(() => {
      URL.createObjectURL = original.create;
      URL.revokeObjectURL = original.revoke;
      vi.useRealTimers();
    });

    it("saves the text through a temporary link and releases it", () => {
      vi.useFakeTimers();
      const create = vi.fn(() => "blob:x");
      const revoke = vi.fn();
      URL.createObjectURL = create;
      URL.revokeObjectURL = revoke;
      const click = vi.spyOn(HTMLAnchorElement.prototype, "click").mockImplementation(() => undefined);
      downloadText("{}", "p.aeolus-project.json");
      expect(create).toHaveBeenCalledOnce();
      expect(click).toHaveBeenCalledOnce();
      expect(document.querySelector("a[download]")).toBeNull();
      vi.runAllTimers();
      expect(revoke).toHaveBeenCalledWith("blob:x");
      click.mockRestore();
    });

    it("does nothing where object URLs are unavailable", () => {
      // @ts-expect-error simulating an environment without object URLs
      URL.createObjectURL = undefined;
      expect(() => downloadText("{}", "x")).not.toThrow();
    });
  });
});
