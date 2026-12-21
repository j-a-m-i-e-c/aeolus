// src/api/routes/event-contracts.routes.ts — checking a draft `contracts/events.json` while
// it is written (F3-E3, the editor's Events view).
//
//   POST /api/event-contracts/inspect   { source }  →  { ok: true, contracts } | { ok: false, errors }
//
// Pure: the one parser that saves and registration use (parseEventContracts) runs on the
// text sent, and nothing is read or written. So the digests shown are the ones an admin
// approves, and nothing here needs an automation or grants anything. Any signed-in user may
// call it, as anyone may author a project. The public demo's fail-closed allowlist does
// not include it, so demo sessions get 403.
import { Router, type Request, type Response } from "express";
import { z } from "zod";
import { validate } from "../middleware/validate.js";
import { UnauthorizedError } from "../middleware/error-handler.js";
import { AutomationProjectCompileError } from "../../automations/project-compile-error.js";
import { EVENT_CONTRACTS_PATH, MAX_EVENT_CONTRACTS_BYTES, parseEventContracts } from "../../automations/event-contracts.js";

/**
 * Bounded in characters, generously: a source within the byte limit always fits, and one
 * over it reaches the parser, whose error says so in bytes.
 */
export const MAX_INSPECT_SOURCE_CHARS = 4 * MAX_EVENT_CONTRACTS_BYTES;
const inspectBody = z.object({ source: z.string().max(MAX_INSPECT_SOURCE_CHARS) }).strict();

export interface InspectedContracts {
  strict: boolean;
  publishes: Array<{ name: string; version: number; description: string | null; digest: string; schema: unknown }>;
  subscribes: Array<{ alias: string; event: string; version: number; description: string | null }>;
}
export type InspectResult =
  | { ok: true; contracts: InspectedContracts }
  | { ok: false; errors: Array<{ path: string; line: number; column: number; message: string }> };

/** What the parser makes of a draft: the contracts with their digests, or its errors. */
export function inspectEventContracts(source: string): InspectResult {
  try {
    const contracts = parseEventContracts(source);
    return {
      ok: true,
      contracts: {
        strict: contracts.strict,
        publishes: [...contracts.publishes.values()].map((e) => ({
          name: e.name, version: e.version, description: e.description ?? null, digest: e.digest, schema: e.schema,
        })),
        subscribes: contracts.subscribes.map((s) => ({ alias: s.alias, event: s.event, version: s.version, description: s.description ?? null })),
      },
    };
  } catch (error) {
    if (error instanceof AutomationProjectCompileError) {
      return { ok: false, errors: error.details.map((e) => ({ path: e.path ?? EVENT_CONTRACTS_PATH, line: e.line, column: e.column, message: e.message })) };
    }
    throw error;
  }
}

export function createEventContractsRoutes(): Router {
  const router = Router();
  router.post("/inspect", validate({ body: inspectBody }), (req: Request, res: Response) => {
    if (!req.user) throw new UnauthorizedError();
    res.setHeader("Cache-Control", "no-store");
    res.json(inspectEventContracts((req.body as z.infer<typeof inspectBody>).source));
  });
  return router;
}
