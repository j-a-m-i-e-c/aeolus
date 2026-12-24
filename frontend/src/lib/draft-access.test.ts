import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAuthStore } from "../store/auth-store";
import { canRecoverDraft } from "./draft-access";

const author = { id: "a", username: "alex", role: "user" as const, groupId: "east" };
const project = { userId: "a", automationId: "rule" };
const request = vi.fn<typeof fetch>();
const reply = (data: unknown) => request.mockResolvedValueOnce(Response.json(data));

beforeEach(() => {
  vi.stubGlobal("fetch", request.mockReset());
  useAuthStore.setState({ user: author, session: Symbol(), isAuthenticated: true, accessToken: "test" });
});
afterEach(() => {
  vi.unstubAllGlobals();
  useAuthStore.setState(useAuthStore.getInitialState(), true);
});

describe("local draft authority", () => {
  it("checks the existing project without caching or transferring draft contents", async () => {
    reply(project);
    expect(await canRecoverDraft("a", "rule")).toBe(true);
    const [url, init] = request.mock.calls[0]!;
    expect(url).toMatch(/\/api\/automations\/rule\/draft-access$/);
    expect(init?.cache).toBe("no-store");
    expect(init?.method ?? "GET").toBe("GET");
    expect(init?.body).toBeUndefined();
  });

  it.each([{ ...project, userId: "b" }, { ...project, automationId: "other" }, {}])(
    "does not accept a mismatched project receipt %o", async result => {
      reply(result);
      expect(await canRecoverDraft("a", "rule")).toBe(false);
    });

  it("fails closed on denial, malformed responses and outages", async () => {
    request.mockResolvedValueOnce(new Response(null, { status: 403 }))
      .mockResolvedValueOnce(new Response("offline")).mockRejectedValueOnce(new Error("offline"));
    for (let i = 0; i < 3; i++) expect(await canRecoverDraft("a", "rule")).toBe(false);
  });

  it("ignores a check that crosses login boundaries even if the user returns", async () => {
    reply(project);
    const check = canRecoverDraft("a", "rule");
    useAuthStore.setState({ user: null, isAuthenticated: false, session: Symbol() });
    useAuthStore.setState({ user: author, isAuthenticated: true, session: Symbol() });
    expect(await check).toBe(false);
  });

  it("does not query drafts on behalf of a different account or a demo visitor", async () => {
    expect(await canRecoverDraft("b", "rule")).toBe(false);
    useAuthStore.setState({ demoSession: true });
    expect(await canRecoverDraft("a", "rule")).toBe(false);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([
    ["write", "tab", "tab", true],
    ["write", "tab", undefined, true],
    ["write", "tab", "other", false],
    ["write", "other", undefined, false],
    ["interact", "tab", undefined, false],
    ["read", "tab", undefined, false],
    ["write", undefined, undefined, false],
  ] as const)("validates the original tab for new projects (%s, %s, %s)", async (permission, original, pane, allowed) => {
    reply({ ...author, accessibleTabs: [{ tabId: "tab", permission }] });
    expect(await canRecoverDraft("a", null, original, pane)).toBe(allowed);
    expect(request.mock.calls[0]![0]).toMatch(/\/api\/auth\/me$/);
  });

  it("requires a freshly confirmed administrator for unscoped projects", async () => {
    const admin = { ...author, role: "admin" as const, groupId: null };
    useAuthStore.setState({ user: admin });
    for (const result of [author, { ...admin, id: "b" }, admin]) {
      reply(result);
      expect(await canRecoverDraft("a", null)).toBe(result === admin);
    }
  });
});
