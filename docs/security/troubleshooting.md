# Security troubleshooting

## First-run page does not appear

Check `GET /api/auth/status` on the intended server. If `needsSetup` is false, an admin already exists. If that surprises you on a fresh site, keep access restricted while you confirm which server and data volume you reached and who completed setup.

## Login is rate limited

The login endpoint allows five requests per minute per IP address. For HTTP 429, wait for the `Retry-After` interval before trying again.

## Access token expired

The dashboard renews access using a refresh cookie. It retries temporary connection failures. If the session has expired, sign in again. If you get HTTP 409 because another tab changed accounts, keep any unsaved work and check which account is signed in before continuing.

If setup, login or refresh returns HTTP 403 on a custom dashboard URL, check the [browser origin and proxy settings](tokens-and-api.md#cors-and-rate-limits). Use the same scheme and host as the API and the configured dashboard port, or configure the exact additional dashboard origin.

## Admin password is lost

A signed-in administrator can [reset just the affected password](../how-to/reset-admin-password.md). The guide also covers a lost last administrator login and the separate **Dashboard sign-in is locked** error after a restore.

## User signs in but sees no tabs

In **Security → Users & Groups**, check that the user belongs to a group and that the group has assignments for the current tabs. See [Set up groups and permissions](../how-to/setup-groups-permissions.md).

## WebSocket closes with an authentication error

Confirm that the dashboard can refresh its access token and reconnect. If the HTTP API works but the WebSocket connection fails, check the socket URL and the proxy’s WebSocket upgrade settings.

## MQTT device cannot connect

1. Open **Security → MQTT** as an admin. Choose **Refresh status** if prompted. After an unconfirmed change, the saved settings may differ from the live broker.
2. Check the selected mode, broker address and port, the device’s username and password and whether its credential has been revoked. Use a distinct MQTT client ID on each device.
3. Check Mosquitto logs and the `mqtt` field of `GET /api/health`. This field describes the backend’s connection. Verify the device separately by checking for a fresh reading.
4. If the mode did not take effect, check the [shared configuration volume and reload sidecar](mqtt.md#shared-volume-wiring). The standard Compose health probe connects anonymously and can report an unhealthy broker after authentication is enabled. Keep the intended mode and test an authorised client.

## Token or credential changes after restore

A database backup alone omits the keyring and access journal. Preserve the data and secrets volumes, any external credentials and site-specific broker configuration. When restoring a database, keep the **current** secrets volume so Aeolus can reapply later revocations. A keyring export alone cannot supply the journal. Follow the [restore guide](../production-deployment.md#restore) before restarting services.

Changing `JWT_SECRET` invalidates access tokens signed with the previous key. A valid refresh session can still obtain a new access token. [Credential rotation](../reference/operations.md#key-rotation-pruning-and-credential-rotation) and [detected database restores](../reference/operations.md#machine-access-after-a-restore) have separate effects on sessions.

If machine access is suspended, check which callers and subscriptions depend on it **before** confirming recovery. Recovery revokes all Project API keys and grants and withdraws event subscription approvals. Restoring those deliveries requires rebinding and reapproving the subscriptions. Dashboard sign-in can also be locked independently.
