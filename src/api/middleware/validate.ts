import type { ZodType } from "zod";
import type { Request, RequestHandler, Response, NextFunction } from "express";

interface ValidateOptions<Body, Query> {
  body?: ZodType<Body>;
  params?: ZodType<Request["params"]>;
  query?: ZodType<Query>;
}

// Express shares a route's request generics across its middleware. Expose the
// schema outputs to the handler while treating unparsed inputs as unknown.
export function validate<Body = unknown, Query = Request["query"]>(
  schemas: ValidateOptions<Body, Query>,
): RequestHandler<Request["params"], unknown, Body, Query> {
  return (req: Request<Request["params"], unknown, unknown, unknown>, _res: Response, next: NextFunction): void => {
    try {
      if (schemas.body) req.body = schemas.body.parse(req.body);
      if (schemas.params) req.params = schemas.params.parse(req.params);
      if (schemas.query) req.query = schemas.query.parse(req.query);
      next();
    } catch (err) {
      // Forward ZodError (and anything else) to the central errorHandler,
      // which formats validation failures as a 400 in one place.
      next(err);
    }
  };
}
