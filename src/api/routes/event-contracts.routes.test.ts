// src/api/routes/event-contracts.routes.test.ts — POST /api/event-contracts/inspect (F3-E3):
// the parser's own result for a draft, with no state read or written, for any signed-in
// user, and refused to public-demo sessions by the fail-closed allowlist.
import { describe, it, expect, beforeEach, afterEach, vi } from "vitest";
import type { Database as DatabaseType } from "better-sqlite3";
import { EventEmitter } from "node:events";
import request from "supertest";
import { createTestDatabase, createTestApp, createAuthToken, cleanup } from "../../__test-helpers__/index.js";
import { parseEventContracts } from "../../automations/event-contracts.js";
import { MAX_INSPECT_SOURCE_CHARS } from "./event-contracts.routes.js";
vi.mock("../../db/database.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../db/database.js")>();
  return { ...original, getDatabase: () => testDb };
});
let testDb: DatabaseType;
vi.mock("../../logger.js", () => ({
  default: {
    info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn(),
    child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn() }),
  },
}));
const TANK_LOW = { name: "tank.low", version: 1, description: "Low", schema: { type: "object", properties: { level: { type: "number", description: "Percent" } } } };
const contracts = (body: Record<string, unknown>) => JSON.stringify({ formatVersion: 1, ...body }, null, 2);
const user = () => `Bearer ${createAuthToken({ userId: "u-user", username: "author", role: "user" })}`;
const inspect = (app: ReturnType<typeof createTestApp>, source: unknown, auth: string | null = user()) => {
  const req = request(app).post("/api/event-contracts/inspect");
  return (auth ? req.set("Authorization", auth) : req).send({ source });
};
const tables = (db: DatabaseType) => db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").pluck().all() as string[];
const rowCounts = (db: DatabaseType) => Object.fromEntries(tables(db).map((t) => [t, db.prepare(`SELECT COUNT(*) FROM "${t}"`).pluck().get()]));

describe("POST /api/event-contracts/inspect", () => {
  let db: DatabaseType;
  let app: ReturnType<typeof createTestApp>;
  beforeEach(() => {
    db = createTestDatabase();
    testDb = db;
    app = createTestApp(db, new EventEmitter());
  });
  afterEach(() => cleanup({ databases: [db] }));

  it("returns the parser's contracts, with the digests approval uses, to any signed-in user", async () => {
    const source = contracts({ publishes: [TANK_LOW], subscribes: [{ alias: "tank", event: "tank.low", version: 1, description: "Upstream" }] });
    const res = await inspect(app, source);
    expect(res.status).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const parsed = parseEventContracts(source);
    expect(res.body).toEqual({
      ok: true,
      contracts: {
        strict: true,
        publishes: [{ name: "tank.low", version: 1, description: "Low", digest: parsed.publishes.get("tank.low")!.digest, schema: TANK_LOW.schema }],
        subscribes: [{ alias: "tank", event: "tank.low", version: 1, description: "Upstream" }],
      },
    });
    const empty = await inspect(app, contracts({}));
    expect(empty.body).toEqual({ ok: true, contracts: { strict: false, publishes: [], subscribes: [] } });
  });

  it("returns the parser's errors with their positions, as data, not as a failed request", async () => {
    const source = contracts({ publishes: [TANK_LOW, { ...TANK_LOW, name: "tank.high", version: 0 }] });
    const res = await inspect(app, source);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    const [error] = res.body.errors as Array<{ path: string; line: number; column: number; message: string }>;
    expect(error).toMatchObject({ path: "contracts/events.json", message: expect.stringMatching(/^publishes\.1\.version: /) });
    expect(source.split("\n")[error!.line - 1]).toContain('"version": 0');
    const syntax = await inspect(app, "{\n  \"formatVersion\": 1,\n}");
    expect(syntax.body).toMatchObject({ ok: false, errors: [{ line: 3, column: 0, message: expect.stringMatching(/not valid JSON/) }] });
    const oversized = await inspect(app, contracts({ publishes: [{ ...TANK_LOW, description: "x".repeat(400) }] }).padEnd(40_000, " "));
    expect(oversized.body).toMatchObject({ ok: false, errors: [{ message: expect.stringMatching(/exceeds 32768 bytes/) }] });
  });

  it("answers deeply nested input with a contract error, not a failed request", async () => {
    // 16,000 levels fit the 32 KiB limit; they used to overflow the stack in the position scanner.
    const deep = "[".repeat(16_000) + "]".repeat(16_000);
    for (const source of [`{"formatVersion":1,"unknownField":${deep}}`, contracts({ publishes: [{ ...TANK_LOW, schema: { type: "object", enum: "ENUM" } }] }).replace('"ENUM"', deep)]) {
      const res = await inspect(app, source);
      expect(res.status).toBe(200);
      expect(res.body).toMatchObject({ ok: false, errors: [{ path: "contracts/events.json", message: "is nested deeper than 32 levels of objects and arrays" }] });
      expect(res.body.errors).toHaveLength(1);
      expect(res.body.errors[0].line).toBeGreaterThanOrEqual(1);
    }
  });
  it("answers a shallow, wide file with a long key with ordinary positioned errors", async () => {
    const longKey = "k".repeat(16_000);
    const source = `{"formatVersion":1,"publishes":[{"name":"wide.one","version":1,"schema":{"type":"object","properties":{"${longKey}":{"type":"number","enum":[${Array(7_000).fill(0).join(",")}]}}}}]}`;
    const res = await inspect(app, source);
    expect(res.status).toBe(200);
    expect(res.body.ok).toBe(false);
    expect(res.body.errors).toEqual([{ path: "contracts/events.json", line: 1, column: source.indexOf(`"${longKey}":`) + longKey.length + 3, message: `publishes.0.schema.properties.${"k".repeat(63)}…: Invalid key in record` }]);
    // The response quotes the key shortened, not 16,000 characters per error.
    expect(JSON.stringify(res.body).length).toBeLessThan(1_000);
  });
  it("refuses a missing token, a malformed body and a source beyond the character bound", async () => {
    expect((await inspect(app, contracts({}), null)).status).toBe(401);
    expect((await request(app).post("/api/event-contracts/inspect").set("Authorization", user()).send({})).status).toBe(400);
    expect((await request(app).post("/api/event-contracts/inspect").set("Authorization", user()).send({ source: 1 })).status).toBe(400);
    expect((await request(app).post("/api/event-contracts/inspect").set("Authorization", user()).send({ source: "{}", automationId: "x" })).status).toBe(400);
    expect((await inspect(app, "x".repeat(MAX_INSPECT_SOURCE_CHARS + 1))).status).toBe(400);
  });

  it("reads and writes nothing", async () => {
    // The test app creates the token's account on its first request; count after that.
    await inspect(app, contracts({}));
    const before = rowCounts(db);
    await inspect(app, contracts({ publishes: [TANK_LOW] }));
    await inspect(app, "not json");
    expect(rowCounts(db)).toEqual(before);
  });

  it("is refused to public-demo sessions, as every route outside the allowlist is", async () => {
    const demoApp = createTestApp(db, new EventEmitter(), { publicDemo: true });
    const demo = `Bearer ${createAuthToken({ userId: "u-demo", username: "demo", role: "user", sessionType: "public-demo" })}`;
    expect((await inspect(demoApp, contracts({}), demo)).status).toBe(403);
    expect((await inspect(demoApp, contracts({}))).status).toBe(200);
  });
});
