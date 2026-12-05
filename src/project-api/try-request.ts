// src/project-api/try-request.ts — the Endpoints view's test request (H4: F8 and the
// HTTPS-only test route).
//
// The test request goes through this server's own /api/exposed pipeline (key, grant,
// limits, sandbox), never a second one. It is sent to one destination the operator
// configured, never one the browser supplies:
//
//   - by default, plain HTTP over loopback to this server;
//   - with EXPOSED_API_TEST_URL, that HTTPS origin, which must reach this server through
//     its TLS-terminating proxy. The certificate is verified as for any HTTPS request
//     (system CAs, NODE_EXTRA_CA_CERTS, or EXPOSED_API_TEST_CA_FILE); verification is
//     never off, and no forwarding header is added here: the proxy sets them.
//
// With EXPOSED_API_REQUIRE_HTTPS=true and no test URL, the loopback request would be
// refused as plain HTTP, so testing is unavailable with an actionable message instead.
//
// The path is built from the published route with each parameter percent-encoded, and
// refused when a parameter could change the path's structure (a dot segment, a slash or
// backslash, a control character), so the key is only ever sent to the route tested.
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { parseTrustedCertificates } from "../connectors/aeolus-remote/config.js";
import { MAX_PARAM_BYTES, type CompiledApiRoute } from "./manifest.js";

export type TryTarget =
  | { kind: "ready"; baseUrl: string; ca?: string }
  | { kind: "unavailable"; reason: "test-url-required" | "test-url-invalid"; message: string };

const REQUIRES_URL = "This server serves Project APIs over HTTPS only (EXPOSED_API_REQUIRE_HTTPS=true), so a test request over the internal plain-HTTP loopback would be refused. "
  + "To test from the dashboard, set EXPOSED_API_TEST_URL to this server's HTTPS address through its reverse proxy (for example https://aeolus.example.lan), or call the endpoint with curl through the proxy.";

/** Where the test request goes, from the configuration. Never throws. */
export function resolveTryTarget(input: { port: number; requireHttps: boolean; testUrl?: string; testCaFile?: string }): TryTarget {
  const testUrl = input.testUrl?.trim();
  if (!testUrl) {
    return input.requireHttps ? { kind: "unavailable", reason: "test-url-required", message: REQUIRES_URL } : { kind: "ready", baseUrl: `http://127.0.0.1:${input.port}` };
  }
  let url: URL;
  try {
    url = new URL(testUrl);
  } catch {
    return { kind: "unavailable", reason: "test-url-invalid", message: "EXPOSED_API_TEST_URL is not a valid URL; set it to this server's HTTPS origin, such as https://aeolus.example.lan" };
  }
  if (url.protocol !== "https:" || url.username || url.password || (url.pathname !== "/" && url.pathname !== "") || url.search || url.hash) {
    return { kind: "unavailable", reason: "test-url-invalid", message: "EXPOSED_API_TEST_URL must be an https origin only (scheme, host and port), such as https://aeolus.example.lan" };
  }
  let ca: string | undefined;
  const caFile = input.testCaFile?.trim();
  if (caFile) {
    let text: string;
    try {
      text = fs.readFileSync(caFile, "utf8");
    } catch {
      return { kind: "unavailable", reason: "test-url-invalid", message: "EXPOSED_API_TEST_CA_FILE cannot be read" };
    }
    const parsed = parseTrustedCertificates(text);
    if ("problem" in parsed || !parsed.pem) return { kind: "unavailable", reason: "test-url-invalid", message: `EXPOSED_API_TEST_CA_FILE: ${"problem" in parsed ? parsed.problem.replace(/^trustedCertificate:?\s*/, "") : "no certificate"}` };
    ca = parsed.pem;
  }
  return { kind: "ready", baseUrl: url.origin, ...(ca ? { ca } : {}) };
}

export class TryPathError extends Error {}

/** Why a parameter value could change the request path, or null when it is safe. */
function unsafeParameter(value: string): string | null {
  if (value === "." || value === "..") return "cannot be . or ..";
  if (/[/\\]/.test(value)) return "cannot contain / or \\";
  if (/[\u0000-\u001f\u007f]/.test(value)) return "cannot contain control characters";
  if (Buffer.byteLength(value, "utf8") > MAX_PARAM_BYTES) return `must be at most ${MAX_PARAM_BYTES} bytes`;
  return null;
}

/**
 * The exposed path for one route with the given parameters. Throws TryPathError for a
 * missing or unsafe parameter. The result is checked to survive URL normalisation
 * unchanged under `baseUrl`, so the request reaches exactly this route.
 */
export function tryPath(slug: string, route: CompiledApiRoute, params: Record<string, string> | undefined, baseUrl: string): string {
  const parts: string[] = [];
  for (const segment of route.segments) {
    if (segment.kind === "literal") { parts.push(segment.value); continue; }
    const value = params?.[segment.name];
    if (value === undefined) throw new TryPathError(`Fill in the path parameter ${segment.name}`);
    const problem = unsafeParameter(value);
    if (problem) throw new TryPathError(`The path parameter ${segment.name} ${problem}`);
    parts.push(encodeURIComponent(value));
  }
  const path = `/api/exposed/v1/${slug}/${parts.join("/")}`;
  const resolved = new URL(path, baseUrl);
  if (resolved.pathname !== path || resolved.origin !== new URL(baseUrl).origin) {
    throw new TryPathError("The path parameters would change the request's path; use plain values");
  }
  return path;
}

export interface TryResponse {
  status: number;
  requestId: string | null;
  retryAfter: string | null;
  text: string;
}

export type TryFailure = "tls" | "unreachable";

/**
 * GET `path` on the configured target with the key as a bearer token. No redirect is
 * followed and nothing is logged. Resolves with the response, or rejects with a TryFailure.
 */
export function sendTryRequest(target: Extract<TryTarget, { kind: "ready" }>, path: string, key: string, options: { timeoutMs: number; maxChars: number }): Promise<TryResponse> {
  const url = new URL(path, target.baseUrl);
  const client = url.protocol === "https:" ? https : http;
  return new Promise<TryResponse>((resolve, reject) => {
    const request = client.request(url, {
      method: "GET",
      agent: false,
      headers: { Authorization: `Bearer ${key}`, Accept: "application/json" },
      ...(url.protocol === "https:" && target.ca ? { ca: target.ca } : {}),
      signal: AbortSignal.timeout(options.timeoutMs),
    }, (response) => {
      const chunks: Buffer[] = [];
      let size = 0;
      response.on("data", (chunk: Buffer) => {
        if (size < options.maxChars * 4) { chunks.push(chunk); size += chunk.length; }
      });
      response.on("end", () => {
        const header = (name: string) => { const value = response.headers[name]; return typeof value === "string" ? value : null; };
        resolve({ status: response.statusCode ?? 0, requestId: header("x-request-id"), retryAfter: header("retry-after"), text: Buffer.concat(chunks).toString("utf8").slice(0, options.maxChars) });
      });
      response.on("error", () => reject("unreachable" satisfies TryFailure));
    });
    request.on("error", (error: NodeJS.ErrnoException) => {
      const code = error.code ?? "";
      reject((/^(ERR_TLS|ERR_SSL|CERT_|UNABLE_TO_|DEPTH_ZERO|SELF_SIGNED|ERR_OSSL|HOSTNAME_MISMATCH)/.test(code) || /certificate/i.test(error.message) ? "tls" : "unreachable") satisfies TryFailure);
    });
    request.end();
  });
}
