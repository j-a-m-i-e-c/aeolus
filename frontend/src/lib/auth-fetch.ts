// frontend/src/lib/auth-fetch.ts — Authenticated fetch wrapper that injects Bearer token

import { useAuthStore } from "../store/auth-store";

/** Retry a 401 at most once, and only within the original login. */
export async function authFetch(input: RequestInfo | URL, init?: RequestInit & { retryUnauthorized?: boolean }): Promise<Response> {
  const { retryUnauthorized = true, ...request } = init ?? {};
  const { accessToken, session } = useAuthStore.getState();

  function send(token: string | null) {
    const headers = new Headers(init?.headers);
    if (token) headers.set("Authorization", `Bearer ${token}`);
    if (!headers.has("Content-Type")) headers.set("Content-Type", "application/json");
    return fetch(input, { ...request, headers, credentials: "include" });
  }

  const response = await send(accessToken);
  if (!retryUnauthorized || response.status !== 401 || !accessToken || init?.signal?.aborted) return response;

  const current = useAuthStore.getState();
  if (current.session !== session) return response;
  // A timer or another request may already have renewed this token.
  if (current.accessToken === accessToken && !await current.refresh()) return response;

  const next = useAuthStore.getState();
  if (next.session !== session || !next.accessToken || init?.signal?.aborted) return response;
  return send(next.accessToken);
}
