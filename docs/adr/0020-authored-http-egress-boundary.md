# ADR-0020: Separate outbound HTTP trust boundaries for authored code and connectors

- **Status:** Accepted (retrospective)
- **Date:** 2026-09-30
- Amended 2026-12-27 for administrator-approved local HTTP in Automation Projects.

## Context

Aeolus must reach private LAN devices through its trusted connector implementations, while automation authors can also request HTTP or configure generic webhooks. Giving these two callers identical unrestricted network access would turn authored scripts into a way to contact routers, host infrastructure, metadata endpoints and otherwise private services. Simply disallowing all egress would rule out legitimate cloud API automations.

## Decision

Use a **shared bounded HTTP transport** for authored Logic and general outbound webhooks. Both default to public HTTP(S) destinations. Reject URL-embedded credentials, limit request and response sizes and timeouts, and return redirects without following them. Connectors have separate policies for operator-configured hardware.

On trusted installations an administrator can [approve local networks and select projects](../reference/automations.md#local-http-for-automation-projects). The host checks the site switch, project identity and current authority on every Logic request. Only selected admin-controlled projects may also reach the approved private IPv4 ranges. The public demo, scoped automations and general webhooks retain public-only access. Neither Logic nor a project package can set these permissions.

Timeouts are bounded per request, not fixed. The default is 10 seconds. Authored code may request a longer or shorter one with `timeoutMs`, which the host clamps to 1–25 seconds (`resolveOutboundTimeoutMs`): the ceiling keeps a single request inside the 30-second completion budget of an automation run, because a request still waiting when the run ends is abandoned with it. Some public services take longer than 10 seconds to answer even a small query, and a fixed limit made them unusable rather than safer. Webhook actions are configured data rather than code and keep the default. A timeout is reported as `Outbound request timed out after N ms` rather than the transport's bare abort message.

**Connection-time enforcement (hardening H1).** The original implementation checked DNS answers before calling `fetch()`, which resolved the name again when it connected, so a rebinding DNS answer could reach a private address (DNS rebinding / TOCTOU; reproduced against the old code). Requests now go through `src/security/guarded-request.ts` on `node:http`/`node:https`. The name is resolved once, inside the `lookup` hook that `net.connect` calls: every answer is checked there and only checked addresses are dialled. IP literals are checked before connecting, and the connected socket's address is checked again. TLS verification is Node's default against the URL host. Each request sets its own dual-stack attempts (2.5 s per address) and connection deadline (5 s, never longer than the request timeout); nothing process-wide changes; sockets are not pooled and environment proxies are not used. The policy is a required argument. Logic, webhooks and the Aeolus Remote connector each supply their own destination policy.

This remains an **application egress boundary**, not a network sandbox: it governs what Aeolus's own HTTP clients dial. A deployment that needs a hard guarantee against every process on the host must still enforce egress at the network layer.

## Alternatives considered

- **Unrestricted `fetch` everywhere:** easy for connector authors, unsafe for user-authored code.
- **Block all external HTTP:** strong isolation but eliminates useful integrations.
- **Treat every RFC1918 request as safe because the Pi is local:** inverts the intended trust boundary; the operator's local infrastructure is precisely what authored code must not reach by default.
- **Implement independent rules in each automation/webhook caller:** policies would diverge and a new call site could accidentally omit a critical check.

## Consequences

Each approved project can contact services throughout the approved ranges, including routers. Approval follows the installed project through edits. It does not follow exported source to another installation. Turning off the site switch pauses all grants. Local destinations must resolve entirely within approved ranges. Host interface addresses, loopback and link-local destinations remain blocked. Retain coverage for mixed DNS answers, mapped IPv6, redirect handling, body limits, timeouts and revocation during a run.

## Revisit when

Aeolus supports untrusted third-party package distribution or host-network isolation that could offer stronger connection-time guarantees.

## Implementation anchors

- `src/security/automation-networking.ts` and `src/security/automation-networks.ts`
- `src/__integration__/automation-networking.integration.test.ts`
- `src/security/outbound-http.ts`
- `src/security/guarded-request.ts` (connection-time enforcement, shared with the Aeolus Remote connector)
- `src/security/outbound-http.test.ts`
- `src/__integration__/sandbox-http-timeout.integration.test.ts` (authored `timeoutMs` across the real isolate boundary)
- `src/connectors/`
- [ADR-0012](0012-automation-project-portability.md)
