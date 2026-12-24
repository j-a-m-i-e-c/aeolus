// Keep the real client and auth store together. A retry can be a device command.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useAuthStore } from "../store/auth-store";
import { authFetch } from "./auth-fetch";

const environment = vi.hoisted(() => ({ API_URL: "", PUBLIC_DEMO: false }));
vi.mock("./env", () => environment);

const state = useAuthStore.getState;
const request = vi.fn<typeof fetch>();
const command = () => authFetch("/api/device/action", { method: "POST", body: "{}" });
const denied = () => new Response(null, { status: 401 });
function token(userId: string, issued = 1, grants: { role?: string; groupId?: string } = {}) {
  return `header.${btoa(JSON.stringify({ userId, username: userId, role: "user", iat: issued, ...grants }))}.signature`;
}
function session(user: string, issued = 1) {
  return Response.json({ accessToken: token(user, issued) });
}
async function login(user = "one") {
  request.mockResolvedValueOnce(session(user));
  await state().login(user, "fixture");
  request.mockClear();
}
function delayed() {
  let resolve!: (response: Response) => void;
  request.mockReturnValueOnce(new Promise<Response>(done => { resolve = done; }));
  return resolve;
}

describe("session ownership across API requests", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    useAuthStore.setState(useAuthStore.getInitialState(), true);
    vi.stubGlobal("fetch", request.mockReset());
  });

  afterEach(() => {
    environment.PUBLIC_DEMO = false;
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  it("shares one refresh between the timer, recovery and simultaneous 401s", async () => {
    await login();
    const finish = delayed();
    vi.advanceTimersByTime(13 * 60_000);
    const recovery = state().refresh();
    request.mockResolvedValueOnce(denied()).mockResolvedValueOnce(denied())
      .mockResolvedValueOnce(Response.json({})).mockResolvedValueOnce(Response.json({}));
    const commands = [command(), command()];
    await Promise.resolve();
    finish(session("one", 2));
    expect(await recovery).toBe(true);
    expect((await Promise.all(commands)).map(r => r.status)).toEqual([200, 200]);
    expect(request).toHaveBeenCalledTimes(5);
    expect(request.mock.calls[0][0]).toMatch(/\/auth\/refresh$/);
    for (const [, init] of request.mock.calls.slice(-2)) {
      expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${token("one", 2)}`);
    }
  });

  it("keeps the session signed out when a previous refresh finally succeeds", async () => {
    await login();
    const finish = delayed();
    const renewal = state().refresh();
    request.mockResolvedValueOnce(Response.json({}));
    await state().logout();
    finish(session("one", 2));
    expect(await renewal).toBe(false);
    expect(state()).toMatchObject({ accessToken: null, isAuthenticated: false, connectionInterrupted: false });
    await vi.advanceTimersByTimeAsync(13 * 60_000);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each([401, 403, 503])("ignores an old %i during a newer login", async status => {
    await login();
    const finish = delayed();
    const renewal = state().refresh();
    await login("two");
    finish(new Response(null, { status }));
    expect(await renewal).toBe(false);
    expect(state()).toMatchObject({ accessToken: token("two"), connectionInterrupted: false });
    request.mockResolvedValueOnce(session("two", 2));
    await vi.advanceTimersByTimeAsync(13 * 60_000);
    expect(state().accessToken).toBe(token("two", 2));
  });

  it.each(["one", "two"])("does not retry a late 401 in a new session for %s", async user => {
    await login();
    const reply = delayed();
    const sent = command();
    await login(user);
    request.mockResolvedValueOnce(session(user, 2)).mockResolvedValueOnce(Response.json({}));
    reply(denied());
    expect((await sent).status).toBe(401);
    expect(request).not.toHaveBeenCalled();
  });

  it.each([{ role: "admin" }, { groupId: "different" }])(
    "adopts refreshed scope %o without retrying any earlier command under it",
    async grants => {
      await login();
      const release = delayed();
      const late = command();
      const renewed = token("one", 2, grants);
      request.mockResolvedValueOnce(denied()).mockResolvedValueOnce(Response.json({ accessToken: renewed }))
        .mockResolvedValue(Response.json({}));
      const sent = await command();
      release(denied());
      expect((await late).status).toBe(401);
      expect(sent.status).toBe(401);
      expect(request).toHaveBeenCalledTimes(3); // Two commands and one renewal.
      expect(state()).toMatchObject({ accessToken: renewed, user: grants, isAuthenticated: true });
      expect((await command()).status).toBe(200);
      expect(new Headers(request.mock.calls[3][1]?.headers).get("Authorization")).toBe(`Bearer ${renewed}`);
    },
  );

  it("isolates a new session's 401 from a previous pending refresh", async () => {
    await login();
    request.mockResolvedValueOnce(denied());
    const finish = delayed();
    const first = command();
    await Promise.resolve();
    await login("two");
    request.mockResolvedValueOnce(denied()).mockResolvedValueOnce(session("two", 2))
      .mockResolvedValueOnce(Response.json({}));
    const second = command();
    await Promise.resolve();
    finish(session("one", 2));
    expect((await first).status).toBe(401);
    expect((await second).status).toBe(200);
    expect(state().accessToken).toBe(token("two", 2));
    expect(request).toHaveBeenCalledTimes(3);
  });

  it("reuses a newer token from the same session for one retry of a delayed 401", async () => {
    await login();
    const reply = delayed();
    const sent = command();
    request.mockResolvedValueOnce(session("one", 2));
    await state().refresh();
    request.mockResolvedValueOnce(denied());
    reply(denied());
    expect((await sent).status).toBe(401);
    expect(request).toHaveBeenCalledTimes(3);
    const [url, init] = request.mock.calls[2];
    expect(url).toBe("/api/device/action");
    expect(new Headers(init?.headers).get("Authorization")).toBe(`Bearer ${token("one", 2)}`);
  });

  it.each(["current", "legacy"])("suspends refresh and retries after an account change on a %s server", async server => {
    await login();
    const mismatch = server === "legacy" ? session("two")
      : Response.json({ details: { reason: "refresh-account-changed" } }, { status: 409 });
    request.mockResolvedValueOnce(denied()).mockResolvedValueOnce(mismatch);
    expect((await command()).status).toBe(401);
    expect(JSON.parse(String(request.mock.calls[1][1]?.body))).toMatchObject({ expectedUserId: "one" });
    expect(state()).toMatchObject({
      accessToken: token("one"), isAuthenticated: true, accountChanged: true, connectionInterrupted: false,
    });
    await vi.advanceTimersByTimeAsync(60 * 60_000);
    expect(await state().refresh()).toBe(false);
    expect(request).toHaveBeenCalledTimes(2);
    await login("two");
    expect(state()).toMatchObject({ accessToken: token("two"), accountChanged: false });
  });

  it("retires a delayed 401 even when a newer token arrived before an account change", async () => {
    await login();
    const finish = delayed();
    const sent = command();
    request.mockResolvedValueOnce(session("one", 2))
      .mockResolvedValueOnce(Response.json({ details: { reason: "refresh-account-changed" } }, { status: 409 }));
    expect(await state().refresh()).toBe(true);
    expect(await state().refresh()).toBe(false);
    finish(denied());
    expect((await sent).status).toBe(401);
    expect(request).toHaveBeenCalledTimes(3);
    expect(state().accessToken).toBe(token("one", 2));
  });

  it("allows recovery after a stuck refresh, even if abort is ignored", async () => {
    await login();
    const finish = delayed();
    const renewal = state().refresh();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(state()).toMatchObject({ connectionInterrupted: true, accessToken: token("one") });
    expect(await renewal).toBe(false);
    request.mockResolvedValueOnce(session("one", 2));
    expect(await state().refresh()).toBe(true);
    finish(denied());
    await Promise.resolve();
    expect(state()).toMatchObject({ connectionInterrupted: false, accessToken: token("one", 2) });
  });

  it("coalesces startup checks and ignores a delayed setup status after successful setup", async () => {
    request.mockResolvedValueOnce(denied());
    const finish = delayed();
    const checks = [state().checkSetupNeeded(), state().checkSetupNeeded()];
    await Promise.resolve();
    expect(request).toHaveBeenCalledTimes(2);
    expect(request.mock.calls[1][0]).toMatch(/\/auth\/status$/);
    request.mockResolvedValueOnce(session("one"));
    await state().setup("one", "fixture");
    finish(Response.json({ needsSetup: true }));
    await Promise.all(checks);
    expect(state()).toMatchObject({ isAuthenticated: true, needsSetup: false, loading: false });
  });

  it("ignores an old logout completion and revoked timer after a new login", async () => {
    await login();
    const complete = delayed();
    const logout = state().logout();
    await login("two");
    complete(Response.json({}));
    await logout;
    expect(state()).toMatchObject({ accessToken: token("two"), isAuthenticated: true });
  });

  it("does not retry a cancelled caller or cancel a renewal shared with another request", async () => {
    await login();
    const controller = new AbortController();
    request.mockResolvedValueOnce(denied()).mockResolvedValueOnce(denied());
    const finish = delayed();
    const read = authFetch("/api/read", { signal: controller.signal });
    const action = command();
    await Promise.resolve();
    controller.abort();
    request.mockResolvedValueOnce(Response.json({}));
    finish(session("one", 2));
    expect((await read).status).toBe(401);
    expect((await action).status).toBe(200);
    expect(request).toHaveBeenCalledTimes(4);
    expect(request.mock.calls[3][0]).toBe("/api/device/action");
  });

  it("ignores a delayed refresh body even after successful response headers", async () => {
    await login();
    const response = Response.json({});
    let complete!: (body: unknown) => void;
    const read = vi.spyOn(response, "json").mockReturnValue(new Promise(resolve => { complete = resolve; }));
    request.mockResolvedValueOnce(response);
    const refresh = state().refresh();
    await Promise.resolve();
    expect(read).toHaveBeenCalledOnce();
    await login("two");
    complete({ accessToken: token("one", 2) });
    expect(await refresh).toBe(false);
    expect(state().accessToken).toBe(token("two"));
  });

  it("keeps recovery paused until logout clears the cookie, even after going offline", async () => {
    await login();
    request.mockRejectedValueOnce(new Error("offline"));
    expect(await state().refresh()).toBe(false);
    const finish = delayed();
    const logout = state().logout();
    expect(state()).toMatchObject({ loading: true, isAuthenticated: false, accessToken: null });
    await state().checkSetupNeeded();
    finish(Response.json({}));
    await logout;
    expect(await state().refresh()).toBe(false);
    expect(request).toHaveBeenCalledTimes(2);
    expect(state()).toMatchObject({ loading: false, connectionInterrupted: false, isAuthenticated: false });
  });

  it("rejects an obsolete login without navigating its caller or restoring its timer", async () => {
    const finish = delayed();
    const obsolete = state().login("one", "fixture");
    await login("two");
    finish(session("one"));
    await expect(obsolete).rejects.toThrow("superseded");
    expect(state().accessToken).toBe(token("two"));
    request.mockResolvedValueOnce(session("two", 2));
    await vi.advanceTimersByTimeAsync(13 * 60_000);
    expect(request).toHaveBeenCalledOnce();
    expect(state().accessToken).toBe(token("two", 2));
  });

  it("retains an existing demo session on an outage without retrying on a failed renewal", async () => {
    environment.PUBLIC_DEMO = true;
    request.mockResolvedValueOnce(session("demo"));
    await state().checkSetupNeeded();
    request.mockResolvedValueOnce(denied()).mockResolvedValueOnce(new Response(null, { status: 503 }));
    expect((await command()).status).toBe(401);
    expect(state()).toMatchObject({ accessToken: token("demo"), isAuthenticated: true });
    expect(request.mock.calls.map(([url]) => url)).toEqual([
      "/api/auth/demo-session", "/api/device/action", "/api/auth/demo-session",
    ]);
  });

  it("renews an explicit login with the cookie even on a public demo build", async () => {
    environment.PUBLIC_DEMO = true;
    request.mockResolvedValueOnce(session("demo"));
    await state().checkSetupNeeded();
    request.mockResolvedValueOnce(Response.json({}));
    await state().logout();
    await login("one");
    request.mockResolvedValueOnce(session("one", 2));
    await vi.advanceTimersByTimeAsync(13 * 60_000);
    expect(request.mock.calls[0][0]).toBe("/api/auth/refresh");
    expect(state().accessToken).toBe(token("one", 2));
  });

  it("keeps startup passive and only reports recent gestures on a live refresh", async () => {
    request.mockResolvedValueOnce(session("one"));
    await state().checkSetupNeeded();
    expect(request.mock.calls[0][1]?.body).toBeUndefined();
    request.mockResolvedValueOnce(session("one", 2)).mockResolvedValueOnce(session("one", 3));
    window.dispatchEvent(new Event("keydown"));
    await state().refresh();
    expect(request.mock.calls[1][1]?.body).toBe(JSON.stringify({ active: true, expectedUserId: "one" }));
    vi.setSystemTime(Date.now() + 15 * 60_000);
    await state().refresh();
    expect(request.mock.calls[2][1]?.body).toBe(JSON.stringify({ active: false, expectedUserId: "one" }));
  });

  it("does not let a delayed demo renewal recreate a logged-out session", async () => {
    request.mockResolvedValueOnce(session("demo"));
    await state().initDemoSession();
    const finish = delayed();
    const renewal = state().initDemoSession();
    request.mockResolvedValueOnce(Response.json({}));
    await state().logout();
    finish(session("demo", 2));
    expect(await renewal).toBe(false);
    expect(state().isAuthenticated).toBe(false);
  });
});
