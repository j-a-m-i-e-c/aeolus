# Project APIs

An Automation Project can publish read-only HTTP endpoints for other programs, including
another Aeolus installation. The decision record is [ADR-0027](../adr/0027-project-apis.md),
and the phase plan is [project-apis-plan.md](../architecture/project-apis-plan.md).

A saved project, a published API and a client grant can each change independently.

| | What it is | Changes when |
|---|---|---|
| **Development revision** | The project's current source | Anyone with write access saves the project |
| **Approved publication** | An immutable snapshot of the API an admin reviewed | An admin publishes or unpublishes |
| **Consumer access** | API clients, their keys and per-route grants | An admin creates, revokes or grants |

Each authorised request runs the approved handler against current project state. Aeolus checks client access on every request.

## Declaring endpoints

```text
api/routes.json    endpoints, as data
api/handlers.ts    the handler each route names
lib/               optional modules shared with Logic
```

### Try a tank reading without hardware

As an admin, create a **new** script automation on a test installation. Set its trigger to
**None**. Keep this separate from any project connected to equipment. The example uses one
private state value so the tank level and pump status belong to the same observation.

In `logic/index.ts`, give the project a way to record a simulated observation.

<!-- example: tank-api logic/index.ts -->
```ts
export default function run() {
  state.set("mainTank", { levelPercent: 55, pumpRunning: false, observedAt: Date.now() });
}
```

In `ui/index.tsx`, add a button to request that run from the automation pane.

<!-- example: tank-api ui/index.tsx -->
```tsx
export default function Panel(aeolus: CustomComponentProps) {
  return <button onClick={() => aeolus.fire("sample")}>
    Record simulated reading
  </button>;
}
```

Use **Files → New** to add `api/routes.json` and `api/handlers.ts`. These are the same two
examples shown under **Endpoints** before a project declares any routes.

<!-- example: tank-api api/routes.json -->
```json
{
  "version": 1,
  "routes": [
    {
      "id": "tank-status",
      "method": "GET",
      "path": "/tanks/:id",
      "handler": "getTank",
      "description": "Level and pump state of one tank",
      "response": {
        "type": "object",
        "properties": {
          "levelPercent": { "type": "number", "minimum": 0, "maximum": 100 },
          "pumpRunning": { "type": "boolean" }
        },
        "required": ["levelPercent", "pumpRunning"],
        "additionalProperties": false
      }
    }
  ]
}
```

<!-- example: tank-api api/handlers.ts -->
```ts
// In this project's Logic, save each new reading as one record. For a test run:
// state.set("mainTank", { levelPercent: 55, pumpRunning: false, observedAt: Date.now() });

// These types describe the read-only handler environment.
declare const state: { get(key: string): unknown; getAll(): Record<string, unknown> };
declare const api: { response(status: 200 | 400 | 404, body: unknown): unknown };

export function getTank(req: { params: { id: string } }) {
  if (req.params.id !== "main") return api.response(404, { error: "Tank not found" });

  const reading = state.get("mainTank") as Record<string, unknown> | undefined;
  const { levelPercent, pumpRunning, observedAt } = reading ?? {};
  const now = Date.now();
  if (
    typeof levelPercent !== "number" || !Number.isFinite(levelPercent) ||
    levelPercent < 0 || levelPercent > 100 || typeof pumpRunning !== "boolean" ||
    typeof observedAt !== "number" || !Number.isFinite(observedAt) ||
    observedAt > now || now - observedAt > 5 * 60_000
  ) {
    return api.response(404, { error: "Reading unavailable" });
  }
  return { levelPercent, pumpRunning };
}
```

Save and enable the automation. Follow the [publishing steps](#publishing-and-access-in-the-editor)
below. Choose `tank-levels` as the slug and grant `tank-status` to your test client. Use
**Calling the API** to try each request with that client's key. Between the first and second requests,
return to the pane, press **Record simulated reading** once and wait for the run to complete.
Reopen **Endpoints** to repeat the request. You can also use [curl](#publishing-and-access-through-the-api).

| Requested path under `/api/exposed/v1/tank-levels` | Expected response |
|---|---|
| `/tanks/main` before the first reading | `404` with `{"error":"Reading unavailable"}` |
| `/tanks/main` just after the run | `200` with `{"levelPercent":55,"pumpRunning":false}` |
| `/tanks/other` | `404` with `{"error":"Tank not found"}` |
| `/tanks/main` more than five minutes after the last reading | `404` with `{"error":"Reading unavailable"}` |

The five-minute window is a choice in this example. For real readings, use the observation
time in Unix milliseconds. A fresh `0` or `false` is a valid measurement. Missing fields,
invalid values and future timestamps return `404`. A generic `Not found` response means the
request never reached this handler. Check the slug, path and client's route grant.

### Handler contract

**Routes**

- `GET` only.
- At most 16 routes.
- Paths use lowercase literal segments and `:name` parameters, with no wildcards, regular
  expressions or optional segments.
- Two routes that some path could match both are a compile error.

**Handlers** may import only from `api/` and `lib/`. They run in their own sandbox and see
only `state.get` and `state.getAll`, read-only, for their own automation, plus
`api.response(status, body)` for an explicit 200, 400 or 404. They have no devices, MQTT, HTTP, Shared
State, Data Store or Node APIs. A successful response must match the route's `response`
schema, a small JSON Schema subset without `pattern`, `$ref` or `format`.

The `declare` lines describe the handler globals to TypeScript in this module only.
Saving checks the manifest and bundles the handler. The server checks each successful
response at request time. Publishing is a separate step.

## Publishing and access in the editor

Open an automation's project in the editor and choose **Endpoints**, next to **Logic** and
**UI**. Only admins can manage endpoints. The project must also be admin-authored
to publish. Management is unavailable in the public demo. **API** opens the Logic and UI
reference.

1. **Inspect.** *Declared routes* lists each route's method, path, route id, handler and
   response schema from the **saved** source, and any compile errors. Unsaved editor changes
   are not included; save first. With no `api/routes.json` it shows an example manifest and
   handler to copy.
2. **Create the API.** Under *Publication*, choose the slug. Changing it later retires the
   old URL. A retired slug can be reclaimed only after a warning that it names a different
   API, and nothing (publication, keys, grants) carries over from the API that held it.
3. **Publish.** *Publication* shows the saved source and the published snapshot side by
   side as summaries. Review the actual files under **Files** and check the
   [existing grants](#what-changes-take-effect-and-when) under **Access**.
   **Publish** sends the hash of the manifest, handlers and their imported files. A change
   to those files requires a new review. An unrelated UI edit can advance the project
   revision without changing that hash. The server also checks that the revision it compiled
   is still current when it saves the snapshot. On conflict, review the reloaded source.
4. **Create a client and a key.** Under *API clients*, create a client, open it and **Issue
   key** with an expiry (30 days, 90 days, a year, a date, or never). The key is shown once,
   with a copy button; after you close that dialog only its id and last four characters are
   ever shown. **Rotate** chooses the replacement's expiry and, separately, how long the old
   key keeps working. **Revoke** and **Disable** ask for confirmation first; disabling is
   temporary and keeps keys and grants.
5. **Grant a route.** Under *Access*, choose a client and a published route.
6. **Test it.** *Calling the API* shows each route's URL and a `curl` example with a
   placeholder key, generates the snapshot's OpenAPI 3.1 document, and sends a test
   request through the real pipeline with a key you paste in. The test key is used for that
   one request and kept nowhere.
7. **Unpublish** asks for confirmation that names how many grants are revoked for good.
   Clients and keys are untouched.

*Activity* lists this API's publication and access changes from the audit log.

## Publishing and access through the API

Everything below is admin-only, under `/api/project-apis` (see [API reference](api.md)). The
Endpoints view uses the same routes.

1. **Slug.** `PUT /api/project-apis/:automationId/slug { "slug": "tank-levels" }` gives the
   API its permanent URL: `/api/exposed/v1/tank-levels/...`.
2. **Publish.** `GET /api/project-apis/:automationId` shows the declared routes and their
   `contentHash`. `POST .../publish { "contentHash": ... }` snapshots exactly that content.
   If the API inputs changed since you looked, publication is refused.
3. **Client and key.** `POST /api/project-apis/clients { "name": "Remote farm" }`, then
   `POST /api/project-apis/clients/:clientId/keys`. The response contains the key
   `aeo_<keyId>_<secret>` **once**. It is not stored and cannot be shown again; a lost key is
   replaced by rotation.
   - **Rotating** (`POST .../keys/:credentialId/rotate { "expiresAt": ..., "overlapSeconds": ... }`)
     sets two lifetimes. `expiresAt` is the new key's expiry, a millisecond timestamp or
     `null` for none. It is required and never copied from the old key. `overlapSeconds` is
     how long the old key keeps working, up to a week and never past its own expiry. `0`,
     the default, revokes it at once.
4. **Grant.** `POST /api/project-apis/:automationId/grants { "clientId": ..., "routeId": "tank-status" }`.
   A grant covers one route. Routes added later are not included.

For a site using HTTPS at `aeolus.local`, set `AEOLUS_API_KEY` privately in the client
environment and use the site's actual hostname.

```bash
curl -H "Authorization: Bearer $AEOLUS_API_KEY" https://aeolus.local/api/exposed/v1/tank-levels/tanks/main
```

Use HTTPS unless the network is fully trusted. Plain HTTP on a trusted LAN is an explicit
development choice: the key crosses the network unencrypted, and the Endpoints view says so
whenever the dashboard itself is reached over HTTP. Admins can download the snapshot's OpenAPI
3.1 document via `GET /api/project-apis/:automationId/openapi.json` using dashboard
authentication. A device with a bearer key needs neither a browser origin entry nor
outbound HTTP permission for the project.

## What changes take effect, and when

| Change | Effect |
|---|---|
| Editing the project | The published handler stays the same. Live state can still change, including through edits to Logic. Changes to API inputs appear as unpublished until an admin republishes |
| Disabling the automation | Callers get `503` on the routes they are granted, until it is enabled again, and `404` on every other route. Grants are kept |
| An Aeolus upgrade that changes the handler runtime contract | The same `503`/`404` split until an admin republishes. Grants are kept |
| Unpublishing | Serving stops, and **every grant to that API is revoked** in the same transaction. Republishing, even identical source, restores none; grant again |
| Republishing changed source | A grant survives when the route ID, method, path, exported handler **name** and serialised response schema all match |
| Demoting or deleting the admin who published | The publication is withdrawn and its grants revoked. Promoting them back restores nothing; an admin must republish and grant again |
| Revoking a key, disabling a client, revoking a grant | Refused from the next request. A request already running is allowed to finish (at most the 5 s handler deadline); for read-only endpoints this is intended |
| Changing the slug | The old slug stops resolving and is retired. Reusing it needs `reclaim: true`; grants, keys and publications belong to API ids, so a reclaimed slug inherits none of them |
| Deleting the automation | Its API, snapshots and grants are removed (audited) and the slug is retired. Reseeding the showcase does this to showcase APIs |

**Check who will keep access before republishing.** Changing the body of `getTank` to read
a different sensor can change what clients see while keeping every grant. The grant check
compares the exported name, even if the code behind it has changed. Review **Access** and
revoke any grants that should end before publishing. Other routes granted to that client
continue to work.

## Responses

| Status | When |
|---|---|
| `200` | The handler's JSON, schema-checked |
| `400` | A query string was sent (none are supported yet), or the handler chose 400 |
| `401` | No key, or a malformed, unknown, wrong, expired or revoked key, or a disabled client. Same body for all |
| `403` | `EXPOSED_API_REQUIRE_HTTPS` is on and the request was not HTTPS |
| `404` | Unknown slug, route or version, or any route the key is not granted, including other projects' APIs, whether or not the API is currently available. Same body for all; a handler's own 404 is passed through only to a granted caller |
| `405` | Any method but `GET`/`HEAD`, on every path, including `OPTIONS`. No CORS approval |
| `414` | The request URL exceeds 2,048 characters, including the `/api/exposed` prefix |
| `429` | Over the per-minute or concurrency limit. Wait for `Retry-After` |
| `500` | The handler threw, or returned something that breaks its schema |
| `503` with `Retry-After: 300` | Machine access suspended. Ask an admin to [review access](operations.md#machine-access-after-a-restore). No handler ran |
| `503` with `Retry-After: 1` | All handler sandboxes are busy. Wait before trying again |
| `503` without `Retry-After` | The granted API is unavailable. Check **Endpoints → Publication** for disabled automation, lost authority, runtime contract or integrity problems |
| `504` | The handler did not finish within 5 s |

Keys are accepted only in the `Authorization` header. A credential anywhere in a URL is
refused, and keys, query strings and response bodies are never logged.

## Network and limits

- **Supported:** a private LAN or a VPN (WireGuard, Tailscale). Exposing Aeolus to the
  internet through your own reverse proxy is possible but not a supported target.
- **Over plain HTTP the key crosses the network unencrypted.** Anyone who sees it can use it
  until it is revoked. Use HTTPS whenever the network is not fully trusted.
- **`EXPOSED_API_REQUIRE_HTTPS=true`** refuses any request Express does not establish as
  HTTPS. Behind a proxy:
  - set `TRUST_PROXY_HOPS` so `X-Forwarded-Proto` is trusted only from that proxy;
  - make the proxy **overwrite** `X-Forwarded-Proto` rather than pass a client's value on;
  - firewall the backend port so callers cannot bypass the proxy.

  With `TRUST_PROXY_HOPS=0`, a client-sent `X-Forwarded-Proto` is ignored. To use the Endpoints view's test request in this mode, set `EXPOSED_API_TEST_URL` to the proxy's HTTPS address ([operations](operations.md#project-apis-in-operation)).
- **Limits:**
  - 60 requests per minute per key and per client by default (`EXPOSED_API_REQUESTS_PER_MINUTE`, 1–600)
  - 2 concurrent requests per client by default (`EXPOSED_API_CONCURRENT_PER_CLIENT`, 1–8)
  - 4 handler sandboxes at once across the server;
  - 64 KiB responses and a 5 s handler deadline;
  - a caller that disconnects has its handler stopped at once, and its slots freed.

  Limits are **in memory**: they reset when the backend restarts and are not shared between
  processes. One backend with one database is the supported topology.
- In public-demo mode every `/api/exposed` request gets `404`, and API management is
  refused.
