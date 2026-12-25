# Contributing to Aeolus

Thanks for your interest in contributing to Aeolus! This guide will help you get started.

## Getting Started

1. Use the pinned Node version. `.nvmrc` holds it (`nvm use` picks it up), and both
   `package.json` files enforce it via `engines`. Aeolus pins one exact Node patch
   release because the `isolated-vm` automation runtime is a native V8 addon tied to a
   specific ABI — and a mismatch disables the sandbox with only a log warning rather
   than failing loudly, so automations silently stop running. See
   [ADR-0010](docs/adr/0010-node-24-runtime.md). If `npm ci` prints an `EBADENGINE`
   warning, stop and switch Node rather than continuing.
2. Fork the repository
3. Clone your fork: `git clone https://github.com/YOUR_USERNAME/aeolus.git`
4. Install dependencies:
   ```bash
   cd aeolus
   npm ci
   cd frontend && npm ci && cd ..
   ```
5. Copy the environment file: `cp .env.example .env`
6. On Linux, start the full stack with Docker Compose: `docker compose up -d --build`

   The normal Compose stack deliberately uses Linux host networking for LAN discovery and direct device access. Docker Desktop is not a supported full-stack deployment path. Source-level frontend/backend development can still use the npm scripts on other operating systems, but LAN discovery behaviour is platform-dependent.

The backend runs on port 3001, the frontend on port 3000, and Mosquitto on port 1883.

## Development Workflow

1. Create a branch from `main`: `git checkout -b feat/your-feature`
2. Make your changes
3. Run the local verification gate: `make verify`
4. Commit using [Conventional Commits](https://www.conventionalcommits.org/):
   ```
   feat(dashboard): add new pane type for weather data
   fix(kasa): handle timeout during device discovery
   docs: update API reference with new endpoint
   ```
5. Push and open a Pull Request against `main`

## Commit Convention

We use Conventional Commits with scoped types:

- `feat(scope)` — new feature
- `fix(scope)` — bug fix
- `refactor(scope)` — code change that neither fixes a bug nor adds a feature
- `docs` — documentation changes
- `test(scope)` — adding or updating tests
- `chore(scope)` — build, tooling, dependencies

Scopes: `mqtt`, `devices`, `automations`, `api`, `dashboard`, `hue`, `kasa`, `docker`, `deps`

## Adding a New Connector

Aeolus uses a pluggable connector framework. To add a new device integration:

1. Copy `src/connectors/_template/` to `src/connectors/your-connector/`
2. Implement the `Connector` interface
3. Export `metadata`, `configSchema`, and `createConnector` from `index.ts`
4. Register in `src/index.ts`

See `src/connectors/README.md` for the full developer guide.

## Architecture Decision Records

Add or update an [ADR](docs/adr/README.md) when changing a security boundary, deployment/process model, durable data contract or cross-cutting authority/identity model. A future maintainer should be able to understand *why* the choice was made and what would break if they simplified it. For ordinary feature additions, bug fixes or implementation details, update the appropriate reference/how-to documentation instead of producing ADR noise. Retrospective ADRs record their actual writing date, not an invented original decision date; leave proposals marked Proposed until implementation and validation establish the claim. Link implementation anchors and related ADRs, and update the ADR index.

## Code Standards

- TypeScript strict mode
- Use `interface` for object shapes, `type` for unions
- Explicit return types on exported functions
- kebab-case for file names, PascalCase for components
- No `any` — use `unknown` and narrow with type guards

## Testing

- Vitest as the test runner
- Test files live next to source: `device-registry.test.ts`
- Property-based tests use fast-check

Run `make verify` for type checks, lint and coverage. Type-aware ESLint rules check backend code, dashboard code and Playwright tests for unhandled promises, async callbacks in synchronous slots and awaiting non-promises. Give each asynchronous operation a caller that awaits it or handles its failure. A timer or event listener must account for its own errors.

Run `bash scripts/ci/audit-dependencies.sh` separately with registry access. CI and release validation check both npm lockfiles, including development dependencies. High or critical findings and incomplete audits fail the check. Review both reports and rerun after resolving findings or restoring registry access.

Install dependencies in both the repository root and `frontend` before linting so TypeScript can resolve the dashboard libraries. Run `npm run lint:dashboard-async` from the root to check dashboard application code alone, or `npx eslint --max-warnings 0 frontend/src/lib/auth-fetch.ts` for one file. These use the same promise rules as the repository lint gate.

For event handlers, check what happens when the operation rejects, the user changes views or the server accepts a write and the reply is lost. Test that a stale response cannot overwrite a newer edit or trigger a second write. Use `void` only when the called code already handles rejection.

Pull requests and release tags share a focused Chromium suite. With the disposable stack running, execute `bash scripts/e2e/verify-dashboard.sh` to run it once without retries. Add new critical browser cases to that script only when the extra runtime is justified.

Use `make verify-all` with Docker for the separate broker-backed integration suite. Run `make e2e` against the disposable stack for browser journeys. The full suite changes fixtures, including layout, automations and metrics history. It refuses a backend that lacks the disposable test marker.

## Licensing and contributions

Aeolus itself is licensed under `AGPL-3.0-only`. By submitting a pull request, you must have the right to submit the material you contribute and must not include code or other content under terms that are incompatible with the project.

The project also wants to preserve the option of offering Aeolus under separate commercial terms in the future. A contributor-rights policy for substantial external code contributions is therefore being established. Until that policy is published, please open an issue before starting a non-trivial code contribution. Maintainers may defer merging substantial external code changes until the contributor terms are in place. Bug reports, design discussion, documentation suggestions and small fixes remain welcome.

See [LICENSING.md](LICENSING.md) for the project licensing model.

## Pull Request Checklist

- [ ] Code builds without errors
- [ ] Typecheck, lint and tests pass (`make verify`)
- [ ] Follows Conventional Commits format
- [ ] Behaviour changes documented in the narrow relevant file under `docs/reference/` or `docs/security/`
- [ ] New API endpoints documented in `docs/reference/api.md`
- [ ] No secrets or API keys committed

## Questions?

Open a [GitHub Issue](https://github.com/j-a-m-i-e-c/aeolus/issues) or start a [Discussion](https://github.com/j-a-m-i-e-c/aeolus/discussions).
