# Contributing to Aeolus

Thanks for your interest in contributing to Aeolus! This guide will help you get started.

## Getting Started

1. Fork the repository and clone your fork.

   ```bash
   git clone https://github.com/YOUR_USERNAME/aeolus.git
   cd aeolus
   ```

2. Select the Node version in [`.nvmrc`](.nvmrc) with `nvm use` or your preferred version manager. The images and CI use this exact patch. The npm engine range also allows later patches of Node 24.

### Try a dashboard change

Want to see how a tab warns you when a tank reading is overdue? Try these tests from the repository root. They run on sample data with just the frontend dependencies. You won't need Docker, an `.env` file or a real tank.

```bash
npm ci --prefix frontend
npm test --prefix frontend -- src/lib/tab-resources.test.ts src/components/tabs/ReadingWarnings.test.tsx
```

Start with [ReadingWarnings.tsx](frontend/src/components/tabs/ReadingWarnings.tsx) and the test beside it. Change the paths after `--` to run the tests for your own change.

### Run the full checks

`make verify` needs Make and both dependency sets, including the backend's [native addons](docs/adr/0010-node-24-runtime.md) for SQLite (`better-sqlite3`) and the sandbox (`isolated-vm`). You can run it without starting the stack. The [broker and browser tests](docs/TESTING.md) run separately.

```bash
npm ci
npm ci --prefix frontend  # Skip if you ran this above
make verify
```

### Run Aeolus locally

On Linux, copy `.env.example` to `.env` and start the full stack with `docker compose up -d --build`.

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
5. Push and open a pull request against `main`. Use the [pull request template](.github/PULL_REQUEST_TEMPLATE.md) to record what you tested and any skips or failures.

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

For a **private polling connector**, build the [standalone example](examples/polling-connector/README.md) and follow the [custom image guide](scripts/connector-sdk/README.md). You can use it locally without submitting a pull request. Only install trusted code because it runs in the backend process.

For a **bundled connector**, copy `src/connectors/_template/`, implement the connector and export its module. Add the module to `BUNDLED_CONNECTOR_MODULES` in [bundled.ts](src/connectors/bundled.ts). The backend registers that list at startup. See the [connector developer guide](src/connectors/README.md) for the contract and test fixtures.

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

Install dependencies in both the repository root and `frontend` before linting so TypeScript can resolve the dashboard libraries. Use `make lint` for the full lint gate. It checks the dashboard in a separate process to reduce peak memory use. Run `npm run lint:dashboard-async` from the root to check dashboard application code alone, or `npx eslint --max-warnings 0 frontend/src/lib/auth-fetch.ts` for one file. These use the same promise rules as the repository lint gate.

For event handlers, check what happens when the operation rejects, the user changes views or the server accepts a write and the reply is lost. Test that a stale response cannot overwrite a newer edit or trigger a second write. Use `void` only when the called code already handles rejection.

Use `make verify-all` with Docker for the separate broker-backed integration suite.

For browser tests, install Chromium once after `npm ci` with `npx playwright install --with-deps chromium`. Run `make e2e-up` to start the disposable stack, then choose a suite.

- `bash scripts/e2e/verify-dashboard.sh` runs the focused pull request and release checks once without retries.
- `make e2e` runs the full browser journeys. The tests change layout, automations and metrics history. They refuse a backend that lacks the disposable test marker.

After testing, `make e2e-down` stops the disposable stack and deletes its test volume.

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
