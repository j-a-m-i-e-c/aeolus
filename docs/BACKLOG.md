# Aeolus — In Progress Backlog

For the current capabilities and release checks, see the [roadmap](ROADMAP.md). Dated reviews below describe their own baselines.

## Threat model

Aeolus targets small, local-first deployments — a household, farm, or single
site with a handful of mostly-trusted users — not large multi-tenant SaaS with
thousands of untrusted accounts. The security work below is about making the
permission features Aeolus advertises (groups, tabs, roles) actually hold, and
preventing accidental cross-user data exposure and truthfulness violations
(e.g. forged acknowledgements) — not about defending a hostile public-internet
surface. Priorities follow accordingly: correctness of the advertised
authorization model first, hardening against determined insiders second.

## Status legend
- 🔴 Critical — fix before describing the system as multi-user/secure
- 🟠 High — deployment/lifecycle correctness / pre-promotion blocker
- 🟡 Medium — clarity/reproducibility/polish
- 📋 Planned — identified, not yet specced

> The original public-promotion release gate (authoring scope, read-surface
> filtering, named-trigger authorization, Data Store access control,
> connector/provisioning secret redaction, system-log gating, broker-URL
> redaction, initial-MQTT retry, Node pinning, and the docs truthfulness pass) is
> complete. A follow-up deep audit (2 Aug 2026) then found and fixed two
> authoring-composition bugs (non-admin editing/deleting an unrestricted
> automation; scope-blind device-event triggering), the Hue contributed-action
> false-success bug, and admin-password-reset refresh-token revocation.
>
> A second fresh review (2 Aug 2026) then found a further set of pre-promotion
> gates — a mis-composed unified command path, a scope-bypassing bulk sandbox
> callback, pane-removal destroying authored automations, non-admin layout edits
> the backend refuses to persist, and partial updates that erase the chosen
> completion tier. **Those gates are now closed** (see "Closed — second fresh
> review release gates" below and `git log`).
>
> A third fresh review (2 Aug 2026)
> confirmed no new core security/sandbox/MQTT flaw and verified the release-gate
> work is present in production. It found the remaining public risk had moved
> outward into the **bundled Hue and Kasa connectors**: controls advertised by
> capabilities or the UI but rejected/executed incorrectly, a Kasa discovery
> listener leak, and device IDs that did not satisfy the documented multi-instance
> guarantee. **That connector release gate has since been completed**; a follow-up
> also closed the interact-level device rename/delete gap.

---

## Operational sign-off / MQTT security

Open, Shared Password and Per-Device MQTT modes have completed real-broker Raspberry Pi field verification, including mode transitions, restart persistence and revoking an active Per-Device credential. The temporary provisioning feature flags have been removed; the standard Compose deployment exposes all three modes directly. See [ADR-0017](adr/0017-mqtt-security-modes.md).

One narrower hardening opportunity remains: the automated post-delete probe cannot replay the deleted device's original plaintext password because Aeolus intentionally does not retain that secret. Real field testing confirmed revocation works, while the automated path currently proves broker reachability/backend authentication plus regenerated password-file state rather than replaying the exact revoked secret. If stronger machine-verifiable revocation evidence becomes important, add a generation marker or a revoke flow that can retain the old secret only for the duration of verification.

---

## Concurrent configuration consistency

### Server revision preconditions implemented and verified ✅

The atomic race identified by ADR-0025 is implemented in the ADR-0026 change set:
Automation authoring and the shared dashboard layout now use server-owned revisions,
`If-Match`, transactional compare-and-swap and `409` conflicts. Configuration commits
also invalidate other connected browsers so passive clients converge and active authors
keep their local work.

[ADR-0026](adr/0026-multi-user-mutation-consistency.md) is Accepted: the unit, type and
lint gates pass, and the two-browser `e2e/multi-user-consistency.spec.ts` shows
simultaneous saves yielding one commit plus one retained conflicting editor, concurrent
layout writes yielding one `200` and one `409`, and a stale delete refused. What it does
not cover is a multi-operator field trial on a Pi.

The dashboard also checks Data Store settings, collection metadata edits and deletions against the revision the administrator reviewed. The System page checks the previous execution history retention value before applying a change. Older clients can still omit those checks. See the [mutation audit](architecture/multi-user-mutation-audit.md) for resources that need their own concurrency decisions.

---

## Product truthfulness & connector capability

### Hue `scene` / `color-loop` actions are not implemented in the connector 🟡
The contributed `hue_scene` / `hue_color_loop` action handlers now correctly
propagate the connector's `ActionResult` (so they can no longer report false
success), but `HueConnector.execute()` has no `scene` / `color_loop` cases, so
these actions currently resolve to a truthful `Unsupported action type` failure.
Either implement `scene` / `color_loop` against the Hue bridge API (scene
activation, native color-loop effect) so the actions become functional, or drop
the two contributed handlers until the connector supports them. They are not
surfaced in the dashboard UI today, so nothing depends on them yet.

### Reconcile devices that disappear from connector discovery 🟡
`ConnectorManager.startPolling()` replaces the per-instance `devices` set after a
successful non-empty discovery but never removes registry devices that were in
the previous set and are absent from the new result, so a device removed outside
Aeolus can remain stale indefinitely. Not catastrophic for early alpha, but it
matters for long-running sites. Use a grace period / consecutive-miss threshold
before removing a device so one UDP miss does not turn into data loss. (Review
M2, 2 Aug 2026.)

---

## Planned — authoring safety & portability

### Per-automation MQTT publish namespace for scoped automations 📋
Scoped (non-admin) automations are currently denied raw MQTT publish by the
`AutomationScopeResolver` (a deliberate fail-closed default from the
`scoped-automation-authoring` work). Give them a safe, bounded per-automation
publish namespace (e.g. `aeolus/automations/{ruleId}/...`) so they can publish
within their own prefix. [Scoped Logic can use public HTTP destinations](security/permissions.md). Webhook actions remain unavailable to scoped automations. Only an admin can grant an eligible project access to approved local networks.

### Automation deletion is unrecoverable 📋
Deleting an automation is an immediate hard delete (`DELETE FROM automation_rules`)
that also wipes its stored state and unregisters it from the engine. The UI now requires explicit confirmation before the DELETE request, and pane
removal no longer deletes the underlying automation. The remaining gap is
recoverability: the backend DELETE is still a hard delete with no archive/undo.
Add soft-delete or archive-on-delete plus retention of the rule's state until
deletion is finalised. Important for user trust before encouraging people to
build valuable applications in Aeolus.

> The most dangerous path — the *implicit* delete where removing a dashboard pane
> hard-deleted the underlying automation — has been decoupled and now removes
> only the pane (see "Closed — second fresh review release gates" above). The
> broader soft-delete/archive work below remains open so an explicit deletion is
> also recoverable.

### Custom UI capability manifest to close the confused-deputy boundary 📋
Custom UI runs in an opaque iframe and sends requests through the dashboard. The [host](../frontend/src/sandbox/sandbox-host.ts) sends device controls and MQTT publish requests under the viewer's account. A viewer with broader privileges than the UI author can therefore grant the panel more reach by opening it. Review the UI code before sharing it with such users. The [scope of server-side Logic](security/permissions.md) is a separate boundary.

A future design could constrain device and topic access explicitly in the host's frame grant. This remains open.

### Portable project export and installation ✅

[Portable Automation Projects](architecture/portable-automation-projects.md) support export, import into the Library, installation, role binding and activation. The separate deletion and undo question above remains open.

---

## Medium — authoring & data guardrails

### Data Store storage accounting is approximate 🟡
`DataStore.write()` estimates storage as `recordCount * 200 bytes` rather than
actual serialized size, and ignores shared-bucket size, so large JSON records
can overshoot `maxStorageMb`. Operational guardrail, not a security blocker under
the current threat model: track real serialized size and include buckets.
(The `maxCollections` auto-create bypass is fixed — the write auto-create path
now enforces the limit like explicit `createCollection()`.)

---

## Additional hardening observations

Not promotion blockers under the documented mostly-trusted single-site threat
model, but should remain visible:

- Logic and webhooks share a bounded HTTP(S) transport. Webhooks stay public-only.
  Only explicitly approved projects may reach approved private IPv4 ranges.
  Preserve connection-time DNS checks and the redirect, size and timeout limits
  described in [ADR-0020](adr/0020-authored-http-egress-boundary.md).
- Keep the fix for GHSA-864f-rcv7-6rh4 when updating `isolated-vm`.
  An `isolated-vm` major is a runtime migration.
  First adopt a line that supports both the old and new Node versions, then
  move the runtime pin separately. This is how 6.2.0 landed on Node 22 before
  the move to Node 24. See [ADR-0010](adr/0010-node-24-runtime.md).
- Internal automation MQTT publish bypasses the REST raw-publish namespace
  policy — acceptable for admin-authored code; scoped (non-admin) automations are
  already denied raw publish by the `AutomationScopeResolver`. A per-automation
  publish namespace (see Planned above) would let them publish safely.
- The bundled broker's [anonymous health probe](security/mqtt.md) can fail when authentication is required. Verify access with the intended client before diagnosing an outage. A mode-aware probe remains an improvement.
- [HTTP authentication](../src/auth/auth-middleware.ts) and [WebSocket authentication](../src/websocket/ws-server.ts) look up the current account when accepting an access token. A deleted account is refused and a demoted administrator uses the current role.

- Single-segment MQTT state topics derive an unexpected command topic: the
  fallback replaces the final segment with `set`, so a topic with no `/` (e.g.
  `pump`) yields `set` rather than `pump/set`. Deterministic and tested, but
  surprising — the current per-device MQTT command profile can avoid relying on
  this fallback when an explicit command topic is configured, or the fallback
  convention should be documented more prominently.
- Optimistic `on`/`off` state is not updated immediately: `ActionRouter`
  special-cases `toggle` but `on`/`off` normally carry empty params, so local
  state is unchanged until the next real device event/poll. Mostly UX (Aeolus
  correctly does not treat optimistic state as physical observation). Consider
  setting `updatedState.on` explicitly for `on`/`off`, marked as `optimistic` in [field provenance](reference/data-and-storage.md#device-state-provenance). (Review M3, 2 Aug 2026.)

---

## Testing

### Confirm the embedded Hue bridge root CA against Signify's published certificate 🟡
`src/connectors/hue/hue-local-transport.ts` embeds the Hue Bridge root CA that
current bridges chain to. It parses as the expected `C=NL, O=Philips Hue,
CN=root-bridge` root (valid 2017-01-01 to 2038-01-19, SHA-256 fingerprint
`F0:BD:8E:65:09:E8:2F:77:4D:63:BC:00:9D:53:88:C9:69:FE:3D:CF:7D:6D:54:1D:63:51:B7:2B:89:8D:8A:CF`),
but the fingerprint has not been checked against Signify's own published copy.
Do that before the first release that ships the Hue connector, and note that the
CA-validated code path itself is unreachable in tests — no fixture can chain to a
root whose private key Signify holds, so the modern-bridge branch is covered by
reasoning and the legacy path only.

### Coverage checks ✅

Pull requests and release validation both enforce [coverage thresholds and source inventory checks](TESTING.md#coverage-thresholds). Use the latest CI reports for the margin above each threshold.

### Adversarial end-to-end tests with a real non-admin user 📋
Resource-level authorization, read-surface filtering, named-trigger
authorization, and Data Store access control are shipped with unit and
integration coverage (see the `__integration__` suites). A full Playwright
end-to-end pass with a real non-admin user is still worth adding: prove that a
non-admin attempting to act on or read a device/automation/collection outside
their tab scope is refused through the actual UI (including 404 for hidden resources), while legitimate
in-scope actions succeed.

---

## Acceptable to leave as documented early-alpha limitations

These can ship as documented early-alpha limitations:

- [Field provenance](reference/data-and-storage.md#device-state-provenance) and [reporting timeouts](reference/dashboard.md#device-reporting-timeouts) describe readings. Any change to which observations count as [command evidence](reference/automations.md#command-evidence) needs a separate decision.
- Live command waits end on restart. [Startup reconciliation](reference/automations.md#restart-semantics-no-physical-replay) marks unfinished commands as interrupted, preserves earlier evidence and sends no command again. The final physical outcome may be unknown.
- The [standard Compose broker](security/mqtt.md) starts in Open mode. Shared Password and Per-Device are available in **Security → MQTT**. These modes authenticate clients without assigning per-topic ACLs.
- [Bundled connectors](reference/connectors.md) cover Hue, Kasa and read-only Aeolus Remote. MQTT is the native device transport. Modbus remains proposed, and a [private connector](../scripts/connector-sdk/README.md) can be built into a local backend.
- No HA/fleet/industrial-safety guarantees.

---

## Optional enhancements (not from review)

- ~~Live lifecycle progress streaming: per-transition WebSocket events so the UI
  can animate REQUESTED → DISPATCHED → ACKNOWLEDGED → OBSERVED in real time
  (cosmetic, not blocking).~~ **Done** — the `command-lifecycle` broadcast is scoped
  to the automation's exposing tabs and reaches custom UIs as `aeolus.commands`. Not
  animation: stages appear as the runtime records them. See
  [ADR-0014](adr/0014-fixed-command-proof-scaffold.md).

---

## Before an anonymous / shared public demo

Do not expose an ordinary Aeolus account to strangers. Use a dedicated demo mode
/ fail-closed allowlist, simulated devices, an isolated database and broker, no
real credentials, bounded state/fire operations and periodic reset.

---

_Completed work is recorded in git history (see `git log`)._
