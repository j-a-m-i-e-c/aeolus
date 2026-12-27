import type { Request, RequestHandler } from "express";
import { BadRequestError } from "./error-handler.js";

// Only the action name is validated here. Each handler owns its parameters.
type ActionBody = { type: string; params?: unknown };
export const validateAction: RequestHandler<Request["params"], unknown, ActionBody> = (
  req: Request<Request["params"], unknown, { type?: unknown }>, _res, next,
) => {
  const { type } = req.body ?? {};

  if (!type || typeof type !== "string" || type.trim().length === 0) {
    next(new BadRequestError("Action type is required and must be a non-empty string"));
    return;
  }

  next();
};
