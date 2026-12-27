import cors from "cors";
import type { Request, RequestHandler } from "express";
import { config } from "../../config.js";

// Cookies can cross ports. Require an exact origin for credentialed browser
// access. Express uses its configured proxy trust when deriving the scheme.
function trustedOrigin(req: Request, origin: string): boolean {
  try {
    const source = new URL(origin);
    if (source.origin !== origin || !["http:", "https:"].includes(source.protocol)) return false;
    if (config.corsOrigins.includes(origin)) return true;

    const host = req.get("host");
    if (!host) return false;
    const api = new URL(`${req.protocol}://${host}`);
    if (origin === api.origin) return true;
    if (config.frontendPort === null) return false;
    api.port = String(config.frontendPort);
    return origin === api.origin;
  } catch {
    return false;
  }
}

export const corsMiddleware: RequestHandler = cors<Request>((req, done) => {
  const origin = req.get("origin");
  done(null, { origin: origin !== undefined && trustedOrigin(req, origin), credentials: true });
});

// CORS governs which responses a browser can read. Check the request itself
// before any session handler can change state or read a refresh cookie.
export const requireSessionOrigin: RequestHandler = (req, res, next) => {
  let origin = req.get("origin");
  if (origin === undefined) {
    const referer = req.get("referer");
    if (referer === undefined) {
      // CLI clients and the seeder have no browser source headers.
      if (req.get("sec-fetch-site") === undefined) {
        next();
        return;
      }
    } else {
      try {
        origin = new URL(referer).origin;
      } catch {
        // A malformed browser source is refused below.
      }
    }
  }
  if (origin === undefined || !trustedOrigin(req, origin)) {
    res.status(403).json({ error: "Untrusted session origin" });
    return;
  }
  next();
};
