import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import express from "express";
import request from "supertest";
import Database from "better-sqlite3";
import { runMigrations } from "../db/migration-runner.js";
import { migrations } from "../db/migrations/index.js";
import { createSystemRoutes } from "../api/routes/system.routes.js";
import { errorHandler } from "../api/middleware/error-handler.js";
import { ExecutionLog } from "../automations/execution-log.js";
import { createHousekeeping } from "../core/housekeeping.js";
import { createRetentionSettings } from "../core/retention-settings.js";

const path = "/api/system/retention";
describe("execution retention writes against a reviewed period", () => {
  let db: Database.Database;
  let app: express.Express;
  let log: ExecutionLog;
  const applyNow = vi.fn<() => void>();

  beforeEach(() => {
    db = new Database(":memory:");
    runMigrations(db, migrations);
    const settings = createRetentionSettings(db);
    log = new ExecutionLog(10, db);
    const housekeeping = createHousekeeping({
      executionLog: log, retention: () => settings.get(), logger: { info: vi.fn(), error: vi.fn() },
    });
    applyNow.mockReset().mockImplementation(() => { housekeeping.runOnce(); });
    app = express();
    app.use(express.json());
    app.use((req, _res, next) => {
      req.user = { userId: "admin", username: "admin", role: "admin", groupId: null };
      next();
    });
    app.use("/api/system", createSystemRoutes({ retention: { settings, applyNow } }));
    app.use(errorHandler);
  });
  afterEach(() => db.close());

  it("does not prune a newly protected log on a stale extension, then accepts a reviewed shortening", async () => {
    const first = (await request(app).get(path).expect(200)).body;
    expect(first).toEqual({ executionHistoryDays: 7 });
    // An older client can still set unlimited retention while the first tab is open.
    await request(app).put(path).send({ executionHistoryDays: null }).expect(200);
    log.push({
      id: "protected", ruleId: "pump", ruleName: "Pump", triggerTopic: "tank", ruleType: "script",
      actions: [], duration: 1, timestamp: Date.now() - 40 * 86_400_000,
    });
    const stored = () => db.prepare("SELECT id FROM execution_history WHERE id = 'protected'").get();
    const conflict = await request(app).put(path)
      .send({ executionHistoryDays: 30, expectedExecutionHistoryDays: first.executionHistoryDays }).expect(409);
    expect(conflict.body.error).toMatch(/retention changed/i);
    expect(stored()).toBeDefined();
    expect(applyNow).toHaveBeenCalledOnce();
    await request(app).get(path).expect(200, { executionHistoryDays: null });
    await request(app).put(path).send({ executionHistoryDays: 30, expectedExecutionHistoryDays: null })
      .expect(200, { executionHistoryDays: 30 });
    expect(applyNow).toHaveBeenCalledTimes(2);
    expect(stored()).toBeUndefined();
    await request(app).put(path).send({ executionHistoryDays: 1, expectedExecutionHistoryDays: null }).expect(409);
    expect(applyNow).toHaveBeenCalledTimes(2);
  });

  it("accepts only one of two changes from the same reviewed value", async () => {
    const responses = await Promise.all([30, 90].map(executionHistoryDays => request(app).put(path)
      .send({ expectedExecutionHistoryDays: 7, executionHistoryDays })));
    expect(responses.map(r => r.status).sort()).toEqual([200, 409]);
    expect(applyNow).toHaveBeenCalledOnce();
    const accepted = responses.find(r => r.status === 200)!;
    await request(app).get(path).expect(200, accepted.body);
  });
});
