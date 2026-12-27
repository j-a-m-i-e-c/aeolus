# Aeolus documentation

[Get your first reading on screen](how-to/README.md) or [choose a setup](../README.md#quick-start). The guides below cover operating a site, building a project and evaluating the design.

## Start here

| Document | Best for |
|---|---|
| [What is Aeolus?](WHAT_IS_AEOLUS.md) | Anyone who wants to see how a site works without reading code |
| [Why Aeolus?](WHY_AEOLUS.md) | Developers and technical reviewers evaluating the platform model |
| [Project README](../README.md) | Setup, feature overview and repository navigation |
| [Changelog](../CHANGELOG.md) | Release and upgrade notes |
| [Roadmap](ROADMAP.md) | Current priorities and longer term directions |

## Guides

| Document | Purpose |
|---|---|
| [How-to guides](how-to/README.md) | First project, networking, hardware and administration |
| [Move or restore a project](how-to/manage-projects.md) | Package export, Library installation, reviewed activation and deployment history |
| [Connect projects](how-to/connect-automation-events.md) | Declare events and approve a local subscription |
| [Microcontrollers](MICROCONTROLLERS.md) | Connecting ESP32 and Arduino devices over MQTT |
| [Connector developer guide](../src/connectors/README.md) | Building a new local integration |
| [Production deployment](production-deployment.md) | HTTPS, firewalling, backups, monitoring and upgrades |
| [Testing](TESTING.md) | Test layers, coverage and CI |
| [Contributing](../CONTRIBUTING.md) | Development workflow and pull requests |
| [Branding](BRANDING.md) | Visual design system |

## Technical reference

| Reference | Covers |
|---|---|
| [Reference index](reference/README.md) | Map of the technical reference |
| [Architecture](reference/architecture.md) | Runtime layers, events, devices, APIs and process boundaries |
| [Automation runtime](reference/automations.md) | Logic, triggers, sandbox, state, custom UI and command results |
| [Custom UI SDK](reference/custom-ui-sdk.md) | State, events, controls and outcomes |
| [Project APIs](reference/project-apis.md) | Publish a read-only endpoint and grant a client access |
| [Connector validation](reference/connector-validation.md) | Test a connector against the acceptance criteria |
| [Connectors](reference/connectors.md) | Connector module contract and lifecycle |
| [Data and storage](reference/data-and-storage.md) | SQLite, migrations, state history and Data Store |
| [API and WebSocket](reference/api.md) | Current HTTP routes and real time protocol |
| [Dashboard](reference/dashboard.md) | Pages, panes, stores and the custom UI host |
| [Operations](reference/operations.md) | Configuration, Docker, logging, metrics, CI and failure handling |
| [Architecture decisions](adr/README.md) | Why major technical choices were made, alternatives and trade-offs |

## Security reference

| Document | Covers |
|---|---|
| [Security policy](../SECURITY.md) | Report a vulnerability privately |
| [Security index](security/README.md) | Security model and navigation |
| [Human authentication](security/authentication.md) | First run setup, login, users and groups |
| [Permissions](security/permissions.md) | Admin role and tab permission model |
| [Tokens and API access](security/tokens-and-api.md) | Access tokens, refresh cookies, public endpoints and WebSockets |
| [MQTT security](security/mqtt.md) | Open, shared and per-device broker modes |
| [Troubleshooting](security/troubleshooting.md) | Login, token, WebSocket and MQTT recovery |

## Documentation maintenance

The code and tests are the final authority for runtime behaviour. Documentation should describe stable contracts and user-visible behaviour rather than mirror every class or file.

When a change affects behaviour:

1. update the narrowest relevant reference;
2. update the README only when first run setup or a major public capability changes;
3. update WHY or WHAT only when the product explanation changes;
4. add or update tests alongside the implementation;
5. avoid copying the same detailed explanation into several files.
