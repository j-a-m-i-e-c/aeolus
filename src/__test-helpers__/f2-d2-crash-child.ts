// src/__test-helpers__/f2-d2-crash-child.ts — runs one F2-D2 activation through the real
// routes in its own process and, at the named point, kills itself with SIGKILL: no
// rollback handler, no reconcile, no file close runs. Used by
// src/__integration__/f2-d2-activation-crash.integration.test.ts.
//
//   node --import tsx f2-d2-crash-child.ts create   <dbPath> -            [point]
//   node --import tsx f2-d2-crash-child.ts save     <dbPath> <automation> [point]
//   node --import tsx f2-d2-crash-child.ts metadata <dbPath> <automation> [point]
//   node --import tsx f2-d2-crash-child.ts restore  <dbPath> <automation> [point]   (F2-D3: restores generation 1)
//
// Points:
//   after-drain       restore only: the automation is drained and held, nothing written;
//   in-transaction    after the deployment is recorded and the pointer moved, before the
//                     save's transaction commits;
//   before-reconcile  after the transaction commits, before the engine is reconciled.
//
// DB_PATH must name the same database: the auth middleware reads users through getDatabase().
import Database from "better-sqlite3";
import fs from "node:fs";
import { EventEmitter } from "node:events";
import request from "supertest";
import { createTestApp, createAuthToken } from "./app-factory.js";
import type { ActivationService } from "../project-deployments/activation-service.js";

const [operation, dbPath, target, point] = process.argv.slice(2) as [string, string, string, string | undefined];

const fault = (reached: string) => {
  if (reached !== point) return;
  fs.writeSync(2, `killed at ${reached}\n`);
  process.kill(process.pid, "SIGKILL");
};

const logic = (marker: string) => ({ path: "logic/index.ts", content: `export default async function run() { return "${marker}"; }\n` });
const METADATA = {
  package: { id: "com.example.water", name: "Water", version: "2.0.0" },
  requirements: { roles: [], connectors: [] },
};

try {
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  const app = createTestApp(db, new EventEmitter());
  const activation = app.locals.activation as ActivationService;
  // The routes call these through the shared service object, so wrapping them here puts
  // each kill point inside the real route's own transaction and sequence.
  const commit = activation.commit;
  const reconcile = activation.reconcile;
  activation.commit = (...args: Parameters<typeof commit>) => {
    const result = commit(...args);
    fault("in-transaction");
    return result;
  };
  activation.reconcile = (...args: Parameters<typeof reconcile>) => {
    fault("before-reconcile");
    return reconcile(...args);
  };
  // A restore commits and reconciles through its lease rather than the methods above.
  const beginRestore = activation.beginRestore;
  activation.beginRestore = (...args: Parameters<typeof beginRestore>) => {
    const lease = beginRestore(...args);
    return {
      automationId: lease.automationId,
      drain: async (timeoutMs?: number) => {
        const drained = await lease.drain(timeoutMs);
        fault("after-drain");
        return drained;
      },
      commit: (capture) => {
        const result = lease.commit(capture);
        fault("in-transaction");
        return result;
      },
      end: () => {
        fault("before-reconcile");
        return lease.end();
      },
    };
  };
  const auth = `Bearer ${createAuthToken({ userId: "u-admin", username: "admin", role: "admin" })}`;
  const revision = () => (db.prepare("SELECT revision FROM automation_rules WHERE id = ?").get(target) as { revision: number }).revision;

  let res: request.Response;
  switch (operation) {
    case "create":
      res = await request(app).post("/api/automations").set("Authorization", auth)
        .send({ name: "Created", ruleType: "script", triggerType: "mqtt", triggerTopic: "sensor/tank", project: { files: [logic("created")] } });
      break;
    case "save":
      res = await request(app).put(`/api/automations/${target}/project`).set("Authorization", auth).set("If-Match", `"${revision()}"`)
        .send({ files: [logic("v2")] });
      break;
    case "metadata":
      res = await request(app).put(`/api/automations/${target}/package-metadata`).set("Authorization", auth).set("If-Match", `"${revision()}"`)
        .send(METADATA);
      break;
    case "restore":
      res = await request(app).post(`/api/automations/${target}/deployments/1/restore`).set("Authorization", auth).set("If-Match", `"${revision()}"`)
        .send({ note: "crash point" });
      break;
    default:
      throw new Error(`unknown operation ${operation}`);
  }
  if (res.status !== 200) throw new Error(`HTTP ${res.status}: ${JSON.stringify(res.body)}`);
  (app.locals.engine as { dispose(): void }).dispose();
  db.close();
  fs.writeSync(1, `${JSON.stringify(res.body)}\ncompleted\n`);
  process.exit(0);
} catch (error) {
  fs.writeSync(2, `failed: ${error instanceof Error ? error.message : String(error)}\n`);
  process.exit(3);
}
