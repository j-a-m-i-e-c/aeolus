# Connector and multi-site validation session

Run once on the final candidate revision. Keep F4 and F5 results separate even if they share a session. Use disposable installations, synthetic readings and dedicated test credentials. Keep production data, hardware, the live broker and existing Compose volumes out of the exercise.

## Automated checks

Use a clean Linux ARM64 checkout, Node 24.24+ in the 24.x line, Bash, tar and local Docker Buildx. See [image drill prerequisites and outputs](../../scripts/connector-sdk/README.md#repeatable-validation). From the repository root run the block as one session. Stop on failure and retain the revision and failing step. If a native dependency is unavailable, record the corresponding test as unverified.

```bash
(
  set -euo pipefail
  git rev-parse HEAD
  node -v
  HUSKY=0 npm ci
  node --no-node-snapshot --input-type=module -e 'await import("isolated-vm")'
  NODE_OPTIONS=--no-node-snapshot npm test -- \
    src/connectors/sdk-adapter.test.ts src/connectors/aeolus-remote \
    src/__integration__/project-api-remote-suspended.integration.test.ts \
    src/__integration__/read-surface-authorization.integration.test.ts \
    src/core/device-registry.test.ts \
    --no-file-parallelism --reporter=verbose
  bash scripts/connector-sdk/check.sh --images
)
```

Check that the multi-site integration tests ran without skips. The HTTPS tests use two loopback publishers with simulated grants. The integration tests exercise a real local Project API publisher, grant store, sandbox and Remote consumers over loopback HTTP. The read-surface test uses an in-memory consumer, synthetic Remote responses and a read-only account to check the state API and the device inventory of a tab-scoped automation. The registry test checks a consumer reload. Keep the live dashboard and independent installation checks below separate.

## F4 operator evidence

- Ask a developer unfamiliar with the example to build the [polling connector](../../examples/polling-connector/README.md) using only the guide. Record any edits or undocumented imports required.
- On a disposable system running the private image, [enable the example](../../src/connectors/README.md#try-the-private-example) once. Confirm two read-only devices. Rename the plug, keep the masked token, then send a blank name. Expect HTTP 400 and the previous name. Restart the test backend and check the same IDs and saved name. [Verify the meter as a reader](../../src/connectors/README.md#show-devices-on-a-dashboard), then disable the instance. The saved settings remain in storage.
- Record architecture, build times, sizes, digests and rotation results from the drill. Keep build cache conditions with the numbers.
- Compare baseline and private backends under matching disposable workloads on the same Pi. Record sample duration, enabled instances, poll interval, RSS, CPU and event-loop delay with units and measurement source. Record missing telemetry as unknown. CLI build timings cannot substitute for backend measurements.
- Confirm ordinary local functionality remains usable during an upstream outage. Do not point the sample at physical equipment.

## F5 read-only operator evidence

Use a publisher and consumer plus a second publisher with overlapping names. Keep each installation's storage, keys and ports separate. Use HTTPS with an explicitly trusted certificate where needed. Configure one Remote instance per granted GET route. Use labels such as “North tank” and “South tank” and track the instance IDs. Do not include credentials in captured evidence.

| Exercise | What to check |
| --- | --- |
| Two routes with independent grants | Withdraw one grant. The affected current reading clears on the next refusal. The other route stays available. A missing route and an ungranted route both return 404. |
| Overlapping names and paths | Confirm identical display names never combine readings. Identify each origin from local configuration. Check label edits preserve ownership. |
| Old, missing or future measurement time | Compare source time with fetch time. Require source time for the trial. An old sample or one more than two minutes ahead must be stale even after a successful fetch. |
| Dashboard fields | Map a nested number with a unit, a false boolean and a missing field. Check order, units and missing values, edit the mapping and clear it. Verify raw data is unchanged. |
| Outage and restart | Observe stale last-known data after loss, then restart before recovery. Before the first poll, check the registry and a newly loaded dashboard have no current or mapped reading. Keep the publisher offline through the first poll and check again. Reconnect and confirm only the new reading appears. Confirm local automations continue and record what remote state is readable between polls. |
| Key rotation and recovery | Revoke the old key, confirm refusal, set the replacement and check fresh data returns. Revoke the route and restart the publisher. It must stay withdrawn. |
| Limited account without a panel | Give a test group read access to a tab with no Sensor Panel and no other accessible tabs. Confirm neither remote ID appears in the dashboard or `GET /api/state`. Check an automation scoped to that tab has neither ID. |
| Limited account with a panel | Add a Sensor Panel to that tab. Both sites should be visible, including sensors added later. Confirm the API exposes unmapped fields. After one publisher refuses access, check its current data and preview clear while `lastKnown` can remain readable. Remove the panel, reconnect and repeat the first check. See [Sensor Panel access](../security/permissions.md#sensor-panel-access). |

Remote updates its observation when a poll completes. The stored stale flag alone cannot prove freshness between polls. A missing current reading must not be replaced with lastKnown for control. This pilot grants no cross-site commands or shared accounts.

Capture each result as pass, fail or unverified, with the exact revision and sanitised observations. Review gaps before adoption.
