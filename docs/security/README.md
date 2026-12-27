# Security

Start by identifying what is connecting. Each entry point checks its own credentials.

| Task | Access |
|---|---|
| Sign in to the dashboard, call its API or open a WebSocket | [User account](authentication.md) with [role and tab permissions](permissions.md). See [tokens and refresh sessions](tokens-and-api.md). |
| Connect an MQTT device | A broker login in Shared Password or Per-Device mode. Open mode permits anonymous connections. See [MQTT security](mqtt.md) and [device setup](../how-to/add-mqtt-device.md). |
| Read a published Project API from a LAN device | A [Project API key and route grant](../reference/project-apis.md#publishing-and-access-in-the-editor). An admin publishes a read-only snapshot in **Endpoints**. |
| Call a LAN device from Logic | An admin enables [local HTTP](../reference/automations.md#local-http-for-automation-projects) in **Security → Automation networking**, selects approved networks and grants the individual project access. This controls outbound HTTP only. |
| Scrape `/metrics` | A [metrics bearer token](tokens-and-api.md#public-http-routes). The endpoint stays closed until configured. |
| Explore a public demo | A [restricted demo session](../../demo/README.md#3-public-demo-application-mode) on a dedicated demo server. |

## Operating a site

- [First-run setup](../how-to/first-run-setup.md) covers the initial administrator and broker access.
- [Production deployment](../production-deployment.md) covers network exposure, HTTPS and backups.
- [Troubleshooting](troubleshooting.md) covers sign-in, MQTT and restored credentials.
- [Report a security problem privately](../../SECURITY.md).
