import { once } from "node:events";
import type { Express } from "express";

interface Options {
  headers?: Record<string, string>;
  ifMatch?: number | null;
  omitContentType?: boolean;
}

/** Exercise Express over loopback, including its real JSON parser and error middleware. */
export async function request(app: Express, method: string, path: string, body?: unknown, options: Options = {}) {
  const server = app.listen(0, "127.0.0.1");
  try {
    await once(server, "listening");
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("No HTTP test server address");
    const headers: Record<string, string> = { ...options.headers };
    if (!options.omitContentType) headers["Content-Type"] = "application/json";
    if (options.ifMatch != null) headers["If-Match"] = `"${options.ifMatch}"`;

    const response = await fetch(`http://127.0.0.1:${address.port}${path}`, {
      method: method.toUpperCase(),
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const contentType = response.headers.get("content-type") ?? "";
    const parsed: unknown = contentType.includes("application/json") ? await response.json() : await response.text();
    return { status: response.status, body: parsed, contentType, headers: Object.fromEntries(response.headers) };
  } finally {
    server.close();
  }
}

// Assert the container shape before a test reads fields. The test still has to
// check each field, including nested records, against its expected value.
function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function objectBody(value: unknown) {
  if (!isObject(value)) throw new Error("Expected a JSON object");
  return value;
}

export function objectRows(value: unknown): Record<string, unknown>[] {
  if (!Array.isArray(value) || !value.every(isObject)) throw new Error("Expected an array of JSON objects");
  return value;
}
