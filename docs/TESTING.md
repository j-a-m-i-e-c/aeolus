# Testing strategy

Aeolus uses several test layers because no single style catches the full range of problems in an edge platform.

## Test tools

- **Vitest** for backend and frontend tests
- **fast-check** for property-based testing (checking invariants across generated inputs)
- **Supertest** and the [loopback request helper](../src/__test-helpers__/route-request.ts) exercise real Express middleware on temporary ports
- **Testing Library** and jsdom for React behaviour
- **Playwright** for browser and full-stack end-to-end tests

## Test layers

### Unit tests

Colocated `*.test.ts` and `*.test.tsx` files test modules with focused dependencies.

```text
src/connectors/connector-manager.ts
src/connectors/connector-manager.test.ts
```

### Property-based tests

`*.property.test.ts` files generate varied inputs and check invariants, especially around parsers, lifecycle transitions, registries, migrations and validation.

### Backend integration tests

`src/__integration__/` runs real Express routes and SQLite-backed services. Current coverage includes API routes, Data Store behaviour, metrics history, the MQTT-to-automation pipeline, command acknowledgement, public-demo reset invariants, and a Linux-only real `isolated-vm` execution test. The isolate test proves Node globals are unavailable, optional capabilities do not break bootstrap, async host-mediated device commands cross the boundary, `actionAll()` keeps its predicate inside the isolate, and timeout/runtime errors are classified. A companion test proves an authored `http` `timeoutMs` reaches the host, defaults when absent and is clamped when excessive.

#### Load and failure checks

- `src/__integration__/simulator-command.integration.test.ts` uses a disposable Mosquitto broker. One gateway sends 500 readings across 100 sensor topics alongside an acknowledged pump command. A separate case drops the simulator acknowledgement and disconnects Aeolus while another subscriber watches for duplicate commands. The command must time out once and the next explicit command must succeed.
- `src/__integration__/server-command-restart.integration.test.ts` stops a child process after dispatch with confirmation pending. On the next startup the server must record an interruption before accepting traffic, preserve the completed command and replay neither action.
- `src/connectors/hue/hue-local-transport.network.test.ts` uses local sockets to check timeouts when a bridge stops responding. `src/data-store/data-store-retention.test.ts` covers expiry, rollback, eviction order and the SQLite query plan at capacity.

Run `npm run test:integration` with Docker for the broker and restart cases. Run `npm test -- hue-local-transport.network data-store-retention` for the socket and storage checks. The burst checks correctness at a fixed workload. For before-and-after timings of Logic runs, command dispatch, WebSocket delivery and SQLite access, use the [local runtime benchmark](../scripts/bench/README.md#local-runtime-benchmark). Measure sustained throughput separately on the target hardware.

The demo operations regression suite also checks the golden/checksum contract. A non-root functional regression runs the real golden creator twice with prior sidecars made `0444`; structural tests remain active everywhere so checksum-required reset and timer/release-gate safety do not silently regress.

### Frontend tests

Frontend Vitest tests cover stores, utilities and practical component behaviour. Browser-specific areas such as Monaco, drag-and-drop and real iframe communication are covered more effectively through Playwright.

### End-to-end tests

Playwright runs against the disposable E2E stack (`e2e/docker-compose.e2e.yml`) and exercises first-run setup, authentication and user-visible workflows in a real browser.

`e2e/project-package.spec.ts` moves a project between the stack's two installations (the `peer` service is A, the backend under test is B). A authors, binds, publishes and exports it through the API; B's dashboard inspects and imports it, installs it with a reviewed trigger and an unbound role, and enables it on the activation screen after one refusal for a changed revision. A second copy with a different local pump stays disabled across a restart of B, each copy's Logic receives its own pump, neither copy has a Project API on B, and B's dashboard exports a copy. It issues no API key.

#### Disposable stack only

The specs replace the dashboard layout, delete test automations by name and create API clients and keys. Use only a disposable environment with its own database, keys and broker. The suite checks the target before running.

- the E2E stack has its own Compose project (`aeolus-e2e`), volume and ports (SPA on 3100, API on 3011), which are also the suite's defaults;
- its backend sets `AEOLUS_E2E=true`, which adds `"e2e": true` to `/api/health`. The marker comes only from the environment; the base `docker-compose.yml` never passes it;
- `e2e/global-setup.ts` refuses to run unless the backend at `E2E_API_URL` reports the marker and the SPA at `E2E_BASE_URL` sends its API calls to that same backend;
- the Project API spec revokes its keys and disables its client when it ends, pass or fail.

For a compatible individual spec on dev servers, isolate the database, secrets directory and broker first. Set `AEOLUS_E2E=true` only on the throwaway backend and point `E2E_BASE_URL` and `E2E_API_URL` to that environment. Use the disposable Compose stack for the full suite. Some specs require its containers or peer installation.

#### Declared events on a Raspberry Pi

For F3 E3, use a clean checkout on a 64-bit Pi with Docker Compose, Node from
`.nvmrc`, and Playwright Chromium dependencies. Use an isolated test network.
The test replaces the disposable dashboard layout and restarts its backend.
Check that the `aeolus-e2e` project, its volumes and ports 3100, 3011 and 3012
are unused. Use the default endpoints with no E2E overrides or production .env.

```bash
git rev-parse HEAD
npm ci
npx playwright install chromium
make e2e-up
CI=true npx playwright test e2e/declared-events.spec.ts --retries=0 --reporter=list
```

Record the Pi model, commit and test result. Require a pass for the event test
itself, not just the sign-in setup. A skip is inconclusive. The Gauge pane
must show the approved reading. Disabling and withdrawing stop delivery.
A legacy observer sees forged live and retained Mosquitto messages, including
the retained copy after restart, while Gauge counts only approved local emits.
Changing the producer schema makes the binding stale.

Afterwards, run `make e2e-down` to remove the disposable stack and its volumes
only if you created it for this test. The daily hosted run checks the same
scenario on GitHub's runner. It does not establish Pi behaviour. This focused
test does not run the H6 load suite.

#### API keys in E2E artifacts

`e2e/project-endpoints.spec.ts` issues a real Project API key, so its artifacts must not carry one:

- the spec turns trace, video and automatic screenshots off;
- `maskedScreenshot()` in `e2e/credential-safety.ts` is the only screenshot call in `e2e/`; it masks the key fields and refuses to capture if a key is visible anywhere else;
- the key is entered without `fill()`, whose step title would contain it, and assertions about it are boolean so a failure message cannot print it;
- on failure, the DOM is scrubbed before Playwright writes its page snapshot to `error-context.md`;
- Playwright's global teardown runs `scripts/e2e/credential-scan.mjs` over `test-results/` and fails the run if it finds the `aeo_<16 hex>_<43 base64url>` format in a file, a ZIP entry (traces, the HTML report's embedded data), a gzip stream or a base64 run. An archive it cannot read also counts as a finding.

Pixels cannot be scanned, which is why screenshots rely on masking. `npm run test:e2e-safety` tests the scanner and checks statically that every screenshot goes through the masked helper.

#### Adverse-condition drill

`npm run test:h5-drill` (`scripts/h5/adverse-drill.mjs`) builds the backend image and runs it in its own containers, volumes and network, named `aeolus-h5-<run id>-*` and labelled `aeolus.h5.run=<run id>`. A name that already exists is refused, never removed. It hard-kills the backend around revocations and sign-outs, restores an older database, damages and deletes the access journal, removes the keyring and substitutes another installation's, recovers each time with the documented CLI or dashboard steps, and checks proxy-header spoofing on an HTTPS-only server and the handler limits. It ends by scanning its logs, responses, journal and CLI output for credentials. It needs Docker, takes a few minutes, removes only what its own run created (`--keep` removes nothing and lists it), and writes `test-results/h5-drill/<run id>/report.md`. `npm run test:h5-harness` tests that ownership logic, and the H6 parsing of Vitest and `docker stats` output, without Docker; CI runs it in the backend job. Results are recorded in `docs/architecture/project-apis-security-hardening.md` (H5).

For a focused recovery rehearsal run `npm run test:h5-drill -- --recovery-only`
on a Docker host. It takes a live SQLite backup in a disposable installation,
restores into an empty volume, checks integrity and keyring compatibility,
and verifies revocations, explicit recovery and another restart. It retains
the current secrets volume throughout. This exercises application recovery.
The operator still needs to verify off-host storage, deployment-specific
configuration and the [restore procedure](production-deployment.md#restore).
CI and release validation reuse the disposable E2E backend image by ID and
withhold raw output, which can contain generated credentials.

#### ARM64 and Raspberry Pi validation

`node scripts/h6/pi-validation.mjs` (H6) runs on a Raspberry Pi or another ARM64 Docker host, or with `--emulate` under QEMU elsewhere. It builds the ARM64 images, checks the native modules and SQLite durability inside the image, exercises a disposable installation, an automation, Project API limits and an Aeolus Remote connection, and runs the security suites, the F2-D2 deployment activation and crash-point suites, and the H5 drill on that image. It also measures project package verification and compilation (`scripts/h6/package-compile-bench.mjs`), which can run on its own inside any backend image, and runs the F3-E2-C4 practical event-dispatch validation (`scripts/h6/event-load.mjs`; `--benchmark` keeps the original fan-out-32 target for optimisation work, and `--stress` full-duration regression runs; each run is a fresh process of `src/__test-helpers__/event-load-worker.ts`, the real app with real isolates), which also runs on its own on any host; its pass criteria (`scripts/h6/event-load-criteria.mjs`) are unit tested by `npm run test:h5-harness`. Its report states whether the results come from Pi hardware, another ARM64 host or emulation. See [Validate Aeolus on a Raspberry Pi](how-to/validate-on-raspberry-pi.md).

## Test pyramid

Choose the smallest test that exercises the boundary in question. Test names alone do not determine which services a run requires.

| Check | What runs | Dependencies and skips |
|---|---|---|
| Backend coverage | `npm run test:coverage:no-broker` includes unit, property and in-process integration cases | SQLite and the native sandbox on Linux CI. The no-broker mode skips Docker-dependent groups within mixed files. Platform-specific skips still apply. |
| Serial integration | `npm run test:integration` runs `__integration__` with file parallelism off | Real broker and container cases require Docker. Unavailable Docker can skip those groups locally and fails the GitHub integration job. |
| Dashboard coverage | `npm run test:coverage` from `frontend/` | Component and store tests use the dashboard dependencies. Browser checks exercise the real editor and iframe. |
| Selected browser checks | [Dashboard checks](../scripts/e2e/verify-dashboard.sh) run serially without retries | Disposable Compose stack and Chromium in CI and release validation. |
| Full browser checks | [Full workflow](../.github/workflows/e2e.yml) runs all ordinary specs and a separate demo check | Every PR targeting `main`, manual dispatch and scheduled runs with recent changes. Use a disposable stack. |

[Vitest configuration](../vitest.config.ts) selects the mode. The [Docker probe](../src/__test-helpers__/docker-available.ts) applies it to individual groups. A passing broker-free run gives no result for a skipped broker case.

The job totals overlap. For example, the [startup check](../src/__integration__/server-startup-order.integration.test.ts) starts a real server with a temporary database and substitutes the broker connection. Both backend jobs run it. The selected browser specs also run in the full suite. Report results by job to avoid counting the same checks twice.

## What is tested where

| Boundary / concern | Unit | Property | Integration | E2E |
|---|:---:|:---:|:---:|:---:|
| Sandbox error classification | ✓ | ✓ | ✓ (real V8 on Linux) | |
| Command lifecycle transitions | ✓ | ✓ | | |
| Pending-command tracker (ack/timeout/cancel) | ✓ | ✓ | ✓ | |
| Completion-tier resolution | ✓ | ✓ | | |
| Command envelope (MQTT 5 correlation) | | ✓ | | |
| Fail-fast automation body ordering | ✓ | ✓ | | |
| Bulk action arithmetic / isolate boundary | | ✓ | ✓ (real V8 on Linux) | |
| MQTT topic parsing | ✓ | ✓ | ✓ | |
| MQTT ack routing (correlationId resolution) | ✓ | | ✓ | |
| MQTT ingestion → device registry | | | ✓ | |
| MQTT → automation engine → action dispatch | | | ✓ | |
| Command → ack → ACKNOWLEDGED / TIMED_OUT | | | ✓ | |
| HTTP API → auth → Zod → SQLite | | | ✓ | |
| Demo golden/checksum/reset/deploy invariants | ✓ | | ✓ | |
| Shared outbound HTTP / SSRF policy | ✓ | | ✓ (timeout bridge, real V8 on Linux) | |
| Shared Automation State (durable current values/reactive triggers) | ✓ | | ✓ | |
| Data Store Collections (write/query/retention) | ✓ | | ✓ | |
| Metrics sampling and aggregation | | | ✓ | |
| Connector lifecycle (register/restore/discovery) | ✓ | | | ✓ |
| WebSocket real-time delivery | | | | ✓ |
| Auth token refresh / cookie rotation | | | | ✓ |
| First-run setup and dashboard workflows | | | | ✓ |
| Custom UI sandbox (iframe isolation) | | | | ✓ |

Blank cells mean the concern is not tested at that layer. This is
intentional — each layer covers what it is best suited for, minimising
expensive E2E runs while keeping confidence high at the boundaries that
matter.

## Coverage thresholds

Backend thresholds in `vitest.config.ts` use paths relative to Vitest’s `src/`
root. The directory minimums apply in addition to the aggregate gate.
For example, `mqtt/**/*.ts` matches the MQTT implementation. Prefixing that
pattern with `src/` would silently leave the group empty.

The backend requires 90% each for lines, branches, functions and statements.
The simulator must also meet all four minimums on its own. Core, MQTT, Data Store
and automations each have a 90% line minimum for the directory as a whole.
Startup, the TypeScript sandbox host and every runnable simulator scenario
count towards the global thresholds.
Within `src/`, the report excludes tests, declarations, test helpers (including
the test certificates), the integration harness, connector scaffolding,
dependencies and generated reports.

The pre-push hook, `make test`, PR checks and release validation compare each
coverage report with tracked source files. To repeat that comparison, run
`node scripts/ci/coverage-scope.mjs backend` or
`node scripts/ci/coverage-scope.mjs frontend` from the repository root after the
respective full coverage run. Missing modules and extra files fail validation even
if global coverage is high. Zero-hit files count. The backend also reports the simulator
separately so gaps in its scenarios stay visible. The inventory expects runtime
JavaScript, JSX, MJS, CJS, MTS and CTS under either source root. Adding such a
file requires configuring Vitest to measure it.

The same checks reject inline coverage exclusions in measured sources. The V8
provider reads some range and line-count hints directly from the source text,
even outside comments. The checks also flag literal examples and comments
stripped at build time. Keep examples in documentation. If a path cannot run
in this suite, explain why in review, identify its alternative test and record
when to revisit the exclusion. Update the inventory and Vitest together for
any agreed file-level change.

The TypeScript report measures the host code that builds sandbox scripts.
It cannot measure branches inside the embedded JavaScript or native
`isolated-vm` internals. Linux CI exercises the real isolate. Local tests
that need the native module can skip when it is unavailable.

Frontend thresholds from `frontend/vite.config.ts` are 90% for lines, statements,
functions and branches. The aggregate includes Data Store management and charts,
the System page, the sidebar and tab layout. The component tests check behaviour
such as stale responses, permission changes, display of sampled data and layout
updates. Browser tests separately exercise real gestures and rendering. Playwright
runs do not add to the Vitest coverage counts.

The frontend counts all TypeScript and TSX under `frontend/src/` except tests,
test setup and declarations. This includes app startup, Monaco worker setup, the
project editor and flow diagram, and the sandbox host and runtime. Host tests
simulate the frame peer. Keep the Chromium checks for worker packaging, real
cross-window message transfer and iframe isolation.

The radar collector ships in the backend image but lives outside `src/`.
`npm run test:radar` prints separate Node line, branch and function coverage
locally, in PR checks and in release validation. It includes unloaded JavaScript
files under `scripts/radar/` and excludes tests and the tile fixture. There is
no radar threshold. Keep Node’s line counts separate from Vitest’s counts.
Demo projects and operational scripts also fall outside the application
percentages. Use the demo checks and recovery drills for those paths.

## Common commands

Run `make check` for all four TypeScript checks. The root `npm run typecheck`
checks the production backend, backend with tests, and Playwright (including
its config). The frontend uses its own dependencies and includes component tests.
Backend, dashboard, Vitest and Playwright files use type-aware ESLint rules
to catch missing awaits, promises passed to synchronous callbacks and
awaits on non-promises.

Use `npm run typecheck:tests` to check backend TypeScript including the tests.
This separate check inherits strict production settings and emits no files.
It infers the exports of JavaScript demo fixtures imported by tests.
It does not type-check the JavaScript implementation or replace the checks
for the frontend, browser tests or sandbox projects.

The showcase typography test reads authored UI files from each seed project.
It reports new inline sizes below 11 and SVG sizes below 10. Existing small
sizes are listed by project in the test so they can be removed as the layouts
are updated. This check reads literal sizes and cannot measure rendered text.

```bash
# Backend tests
npm test

# Backend TypeScript with tests included
npm run typecheck:tests

# Backend coverage, everything including the Docker-gated suites
npm run test:coverage

# Run the coverage job, including non-Docker tests from mixed suites
npm run test:coverage:no-broker

# Broker-backed integration suites, serially (needs Docker; self-skips without it)
npm run test:integration

# RainViewer radar collector (scripts/radar, node:test; outside vitest's src/ root)
npm run test:radar

# E2E artifact credential scanner (scripts/e2e, node:test)
npm run test:e2e-safety

# Frontend tests and coverage
cd frontend
npm test
npm run test:coverage

# End-to-end tests against the disposable E2E stack (start it with make e2e-up)
cd ..
npm run test:e2e

# Full local typecheck, lint and unit test gate
make verify

# Recreate the disposable E2E stack from an empty volume, then run end-to-end tests
make e2e-fresh

# Stop the disposable E2E stack and delete its volume
make e2e-down
```

## Documentation checks

Run `make docs-check` after installing the root dependencies. [The checker](../scripts/docs/check.mjs) reads tracked files and uses the TypeScript syntax tree. It checks repository-relative links, images, reference definitions and local headings in the Markdown forms used here. It ignores external URLs, comments and fenced code. It does not check live services or execute shell snippets.

The checker compares literal `router.method` paths and local string constants in `src/api/routes/*.routes.ts` against the method and path columns in [API](reference/api.md) and [security](security/README.md) tables. It follows mounts from `src/index.ts`. Implicit health HEAD and the dynamic GET and HEAD Project API prefix are listed separately. When adding a different registration pattern, extend the checker and its tests. This check covers the route catalogue. Authorisation, payloads and status codes still need contract tests.

To add a runnable example, place a line such as `<!-- example: reading logic/index.ts -->` immediately before a fenced `ts`, `tsx` or `json` block. Add its file list and expected results to [the documentation fixtures](../src/__integration__/documentation.integration.test.ts). Run `npm test -- documentation.integration` on a machine with the native sandbox. The tests compile the marked project files and exercise Logic and read-only API handlers with disposable storage and simulated command results.

The [README browser test](../e2e/readme.spec.ts) pastes both files into the real editor, saves and verifies the result after a refresh. It runs in the full browser workflow. To run it locally on the [disposable stack](#end-to-end-tests), use `npx playwright test e2e/readme.spec.ts --retries=0`.

## CI

### Code scanning

[CodeQL](../.github/workflows/codeql.yml) analyses JavaScript and TypeScript
together and GitHub Actions separately. It runs for PRs targeting `main`,
pushes to `main` and every Wednesday at 03:17 UTC. Neither job needs
an application build or an npm install.

Check both jobs in Actions for scan and upload errors. Review alerts in
**Security → Code scanning**. A successful workflow means the analysis
completed. It can still report findings. This workflow does not configure
branch protection or a required check.

### Dependency audits

Dependabot checks npm versions weekly in the root and dashboard projects.
It checks GitHub Actions monthly and looks for Dockerfile updates monthly
in the root, `frontend`, `mosquitto` and `scripts/bench` directories.
A new Dockerfile outside these directories needs a corresponding entry
in `.github/dependabot.yml`. Review Node updates against the runtime pins
before merging.

Version update PRs and security alerts are separate. Check the repository’s
private Dependabot alerts for the current queue. The version schedule
does not tell you whether alerts or security updates are enabled.

Run `bash scripts/ci/audit-dependencies.sh` with registry access. The lint job
and tag release validation run this separately from installation. The script
reports both lockfiles, including build and test tools. High or critical
findings, missing lockfiles and failed registry checks fail the job. Lower
severities still appear in the report.

To triage a finding, record the commit, lockfile, advisory ID and resolved
version. Use `npm explain <package>` in the affected project after `npm ci` to
trace the dependency. Repeat the audit with
`npm audit --package-lock-only --offline=false --omit=dev` to check the
production subset. A clean subset leaves build and test findings to resolve.
Compare GitHub alerts by advisory and manifest. npm can also flag packages
that depend on an affected version, so raw totals can differ.

### Dependency install scripts and finished images

Run `node scripts/ci/list-install-scripts.mjs` before installing dependencies.
Lint and release validation check that the exact `allowScripts` approvals in
each package manifest match every `hasInstallScript` entry in its lockfile.
Nested and optional packages count even on other platforms. Stale and broad
approvals fail. Use the npm supplied with the pinned Node version. Both
projects set `strict-allow-scripts=true`. Docker builds pass the flag explicitly.

The root project also explicitly denies the implicit native build for
`better-sqlite3@13.2.0`. Its lockfile has no installer flag, but npm can infer
a build from the extracted `binding.gyp`. Use the bundled binaries and keep
the exact denial in sync with the inventory check. Test database startup and
WAL writes on both architectures before changing this version.

When updating a dependency, review the resolved source, integrity, lifecycle
commands, secondary downloads and platform needs before updating its exact
approval. Review changes to the project's own scripts separately. The
package approval is not a sandbox. The build disables install hooks during
the production prune. The backend copies the exact Debian Bookworm builder
Node binary and pruned dependencies into Ubuntu 24.04 LTS. On both
architectures, the final image checks the Node pin, SQLite, bcrypt, isolate
and esbuild as the application user. A network-isolated build step exercises
the real entrypoint from root and from an explicit numeric user. It checks
user and group IDs, arguments, environment, secrets permissions, SQLite WAL
writes and Mosquitto configuration writes on temporary storage. The recovery
job also runs the built image as Docker user `1000:1000` with no capabilities
and a read-only root filesystem before the disposable restore.
Run npm commands in the builder or development checkout.
The runtime excludes global package managers. Both
application manifests remain available for inspection.

The image job exports temporary OCI archives and runs a checksum-pinned
Grype scanner on the finished backend, frontend and Mosquitto reloader for
Linux amd64 and arm64. The reloader is built only for reporting. A failed
reloader build leaves its rows unavailable and the other scans still run.
The upstream Mosquitto broker and deployed images are outside this check.
No image is pushed. Read the job summary for package and advisory
match counts. Matches are advisory. Missing scanner or database evidence
and failed scans are reported separately and do not block release validation.
Do not interpret an absent or incomplete report as zero matches.

All tables use one validated Grype JSON document per image and platform.
Empty, malformed, multiple or wrong-platform results appear as unavailable.
The Ignored column counts matches Grype excluded from the severity totals
and the detail table. A missing or null ignored list counts as zero.

The second table breaks critical and high matches down by package type and
fix status. It includes only successful scans with matches in those severities.
A Go module match counts once, even if the scanner lists several locations.
Use the `app dependency` label to investigate installed application dependencies
and `system binary` to inspect programs in standard binary directories. All
locations must agree. Mixed, missing, malformed or unrecognised locations get
`unknown location`. The labels describe where to look. Confirm ownership
privately before choosing an update. Run `bash scripts/ci/test-image-fix-counts.sh`
to check the summary offline with synthetic data.

A reported version is a lead to investigate, with no guarantee of a compatible
vendor update. Other or missing fix states, including `fixed` without a version,
count as unknown. Check the original image privately before changing a base
image or dependency. A match is not proof that the code can be reached.
Keep architecture totals separate because they can include the same packages.

For each successful scan, the last table records the selected platform's
manifest digest and the advisory database build time reported by Grype.
Compare the digest when checking whether two scans used the same image.
An unchanged image can have different findings after a database update.
Missing or malformed metadata appears as unavailable without hiding valid
counts. The digest identifies the local scan input. A separate deployment
build can produce a different image from the same commit.

To check a disposable build on a Docker host with
[Grype](https://oss.anchore.com/docs/reference/grype/cli/) installed, build
the images from the intended commit. Inspect them locally by ID. Record
the commit, image IDs, platform, scanner and database versions with results.
This example checks the two local E2E images without starting services.

```bash
set -euo pipefail
docker compose --project-directory . -f e2e/docker-compose.e2e.yml build backend frontend
grype version
grype db update
grype db status
for tag in aeolus-e2e-app:local aeolus-e2e-frontend:local; do
  image=$(docker image inspect --format '{{.Id}}' "$tag")
  docker image inspect --format '{{.Id}} {{.Os}}/{{.Architecture}}' "$image"
  grype "docker:$image"
done
```

Check each release platform separately. The example covers only the locally
built images. Keep reports private during triage. Group matches by component,
installed version, advisory and available fix. Rebuild and check the new
image after remediation. Treat a scanner error as missing evidence. A green
npm audit or successful Docker build says nothing about OS package findings.

### Pushes and pull requests

- repository-wide ESLint with zero warnings, including typed promise checks in application code, Vitest and Playwright
- production backend, backend tests, Playwright and frontend TypeScript checks
- parallel backend coverage with the native sandbox, SQLite and other in-process integration tests
- radar, E2E artifact scanner and validation harness tests
- serial integration tests with real Mosquitto, simulator and Docker reset cases
- frontend tests with coverage
- Chromium checks for project editing and recovery with and without local diagnostics, custom UI iframe isolation, session and draft recovery, storage settings and creation, Automation networking, Library installs, read-only navigation after sign-in and reload, and keyboard inspection of device history in Chromium’s accessibility tree.

After the backend and frontend jobs pass, [the browser job](../.github/workflows/ci.yml) runs the selected specs once against a single disposable stack. They share the authenticated setup and run serially. A first-attempt failure fails the job. The daily suite runs all specs with one retry for diagnostics. Container logs print on failure only if the credential scan finds no API key in them.

For tests that need a container, use `dockerAvailable()` from
`src/__test-helpers__/docker-available.ts` to select the smallest relevant
`describe` block. The no-broker mode skips those blocks before probing Docker.
This keeps the database restore tests in coverage while leaving the real broker
case from the same file to serial integration. In GitHub Actions a missing
Docker daemon fails serial integration and a failed native isolate import fails
the real sandbox suite. Ordinary local runs can still skip unavailable services.

### Multi-platform builds

After lint, backend, frontend and integration pass, CI builds the three images
on pushes to `main` and manual CI runs. PRs trigger these builds when they
change package or npm configuration, the application or reloader Dockerfiles or their
ignore files, the backend entrypoint, the dashboard Nginx configuration,
CI scripts, the benchmark Dockerfile, root Compose file or CI and release workflows.

PRs changing the reloader Dockerfile, its ignore file, the root Compose file
or `scripts/ci/test-reloader.sh` also run the reloader test on Linux amd64
and arm64. Manual CI runs include it too. The test runs the Compose watcher
in a disposable container with a private PID namespace and no network. A
stand-in for the broker records the startup signal and checks for another
after an atomic file replacement. No live broker or site volume is used.

Use **Actions → CI → Run workflow** to refresh the image report on a selected
ref without pushing a new commit. The browser job runs independently.
Tag validation runs the same builds and advisory report.

### Full Docker E2E suite

Every pull request targeting `main` runs the [full browser workflow](../.github/workflows/e2e.yml), including documentation changes. The PR run uses no retries and does not upload a report. It checks ordering and shared fixtures beyond the selected browser cases. The workflow also supports manual runs and the daily schedule below.

The full workflow follows the ordinary run with a separate API check against
the same disposable backend in public-demo mode. It reuses authentication
setup and requires demo sessions to work. The ordinary suite skips this
mode-specific case. The second run keeps its output under `test-results/demo`
so the credential scanner can check both runs.

### Daily E2E

When `main` has changed in the previous 24 hours, the daily run follows these steps.

1. builds and starts the disposable E2E stack;
2. installs Chromium;
3. runs the ordinary Playwright suite and the demo check,
4. scans `test-results/` and `playwright-report/` for API keys, failing the job on a finding;
5. on failure, prints backend logs and uploads the report, each only if the credential scan finds no key in them;
6. tears the stack down.

The workflow can also be triggered manually.

## Test-writing guidelines

- Place tests next to the code they describe.
- Prefer behaviour and contracts over implementation detail.
- Use property tests where many inputs should obey the same invariant.
- Use integration tests for route and persistence boundaries.
- Use Playwright for browser APIs, sandboxed iframes, Monaco and drag-and-drop.
- Add a regression test when fixing a bug.
- Keep test names readable as specifications.
