# Validate Aeolus on a Raspberry Pi

Run the H6 validation package on a Raspberry Pi (or another Linux ARM64 host) to check that the security architecture works there: native modules, SQLite durability, project package compilation, the secrets volume and keyring, the access journal, crash and restore handling, MQTT broker authentication, Project API limits and the sandbox, an Aeolus Remote connection, and resource use. The same run covers project deployment activation and restore (F2-D2, F2-D3): crash points, dropped queued work, deleted-automation refusals, and the restore drain. It also runs the declared-event suites and the trusted event-dispatch load test (F3-E2-C4), which decides the installation's declared-event rate limit ([decision 13](../architecture/application-events.md#e2-c4-as-built)).

The package runs only on disposable containers and volumes that it creates for the run (`aeolus-h6-<run id>-*` and `aeolus-h5-<run id>-*`). It never stops, changes or removes an existing Aeolus installation or its data, and it refuses to continue if a resource name it needs already exists.

## Before you start

- A Raspberry Pi 4 or 5 with at least 2 GB of RAM (4 GB or more recommended), on a 64-bit OS such as Raspberry Pi OS (Bookworm or later). Check with `uname -m`, which must print `aarch64`.
- Docker Engine running natively on the Pi (`docker info --format '{{.Architecture}}'` prints `aarch64`), with your user in the `docker` group.
- Node.js 24.20.0 (the version in `.nvmrc`), npm and git.
- At least 4 GB of free disk, and internet access to pull `node`, `eclipse-mosquitto` and `alpine` images.
- The official power supply and some cooling. The run keeps the CPU busy for a long time.
- About 1–2 hours on a Pi 4; less on a Pi 5. The event-dispatch load test adds 20 to 40 minutes: about 5 for its scenarios, 1½ for each configuration it screens (less when one fails early), and 11 for the one soak, which runs only if a configuration passes screening.

The package does not need to stop an existing installation. Use a separate checkout so that it cannot read that installation's `.env` file.

## Steps

```bash
git clone https://github.com/j-a-m-i-e-c/aeolus.git ~/aeolus-h6
cd ~/aeolus-h6
git checkout <commit to validate>
npm ci
node scripts/h6/pi-validation.mjs
```

The script prints each check as it runs. It exits `0` only when every check passed.

Options:

- `--skip-suites` skips the Vitest security suites, `--skip-drill` skips the H5 drill, `--skip-package-compile` skips the package compile measurement and `--skip-event-load` skips the event-dispatch load test. Use them only to re-run one part; a full validation needs all four.
- `--event-load-args "<options>"` passes options to the load test, for example `--event-load-args "--fanouts 32 --rates 1,2"` to screen only those configurations.
- `--keep` leaves this run's containers and volumes in place, labelled `aeolus.h6.run=<run id>`, for inspection. Remove them afterwards with `docker rm -f`, `docker volume rm` and `docker network rm`.

## Checklist

1. The report's first line reads **Verified on Raspberry Pi hardware**. If it reads "ARM64 Linux host (not a Raspberry Pi)", `/proc/device-tree/model` did not name a Pi.
2. Every check passed, including these sections:
   - native dependencies and SQLite durability;
   - project package compilation;
   - the disposable installation;
   - sign-in, dashboard and automation;
   - Project API load, timeouts and sandbox cleanup;
   - Aeolus Remote;
   - the security and deployment suites, with "MQTT broker authentication, revocation and reload ran against a real broker". `suites.json` must list the F2-D2 and F2-D3 files (`activation-service`, `027-active-deployments`, `028-deployment-notes`, `f2-d2-activation`, `f2-d2-activation-crash`, `f2-d2-runtime`, `sandbox-deleted-automation`, `f2-d3-restore`, `f2-d3-restore-runtime`), the F3-E1 files (`event-contracts`, `automation-event-service`, `automation-event-ingest`, `f3-d0-baseline`, `f3-e1-contracts`) and the F3-E2 files (`event-authority`, `event-journal`, `startup-order`, `029-event-subscriptions`, `030-event-subscriptions-rebind-after-withdrawal`, `trusted-event-dispatcher`, `event-rate-limiter`, `execution-gate`, `automation-engine.events-trigger`, `automation-engine.cron-origin`, `command-history-store.provenance`, `automation.routes.events-trigger`, `f3-e2-event-journal-crash`, `f3-e2-delete-route`, `f3-e2-c2-approvals`, `f3-e2-c3-dispatch`) with none skipped; the check "F3-E2 integration suites ran in real isolates with nothing skipped" covers the four integration files. The crash-point suites start child processes, so their timings are worth noting on an SD card;
   - the event-dispatch load test: "C4 performance validation: fan-out 32 passes screening and the soak", and each scenario (`broker-outage`, `withdraw-and-replace`, `kill-and-restart`, `bucket-churn`). The check's detail gives the highest passing rate per fan-out (1, 4, 8, 32). If the validation fails, the run has still done its job: report the verdict, the envelope and the probe's cost per execution, which are what decision 13 needs;
   - offline checks;
   - credential safety;
   - the H5 drill (`85/85`).
3. Note the measurements: start times, peak CPU and memory, package compile latency and peak memory, Project API latency and volume sizes. Raspberry Pi kernels disable the memory cgroup by default, so `docker stats` has no memory figures; the report then gives each container's PID 1 resident size, labelled as such. For container-level figures, add `cgroup_enable=memory` to `/boot/firmware/cmdline.txt` and reboot.
4. After the run, `vcgencmd get_throttled` prints `throttled=0x0`. Any other value means under-voltage or heat throttling, which can make timings fail.
5. `docker ps -a` and `docker volume ls` show no `aeolus-h6-*` or `aeolus-h5-*` resources (unless you used `--keep`), and your existing containers and volumes are unchanged. Compare with `untouched.txt` in the results.

## Results

Each run writes `test-results/h6/<run id>/`:

| File | Contents |
|---|---|
| `report.md` | Environment, hardware, every check and every measurement |
| `results.json` | The same, machine-readable |
| `hardware.json` | Board model, OS, CPU, RAM, disk, Docker and throttling state |
| `untouched.txt` | The existing Aeolus containers and volumes, which the run left alone |
| `package-compile.json` | Package verify and compile timings and peak memory per scenario |
| `suites.txt`, `suites.json`, `drill.txt` | Output of the security suites (text, and Vitest's JSON report naming every skipped test) and of the H5 drill |
| `event-load/event-load.md`, `event-load/event-load.json` | The event-dispatch load test: the verdict, the cost of one execution, every configuration screened (and why the others were not run), the soak and each scenario, with every check and measurement; one JSON file per run beside them. `event-load.txt` is its console output |

Before writing the results, the script scans its own logs, responses and CLI output and fails if they contain an API key, password or token. `report.md`, `results.json` and `hardware.json` are safe to share. Attach them when you report the result. The outcome is recorded in [the hardening plan](../architecture/project-apis-security-hardening.md#h6-raspberry-pi-validation), and for the deployment suites in [D2 as built](../architecture/project-deployments.md#d2-as-built).

To measure only package compilation, on the Pi from the same checkout:

```bash
docker build -t aeolus-h6-app:local .
docker run --rm --network none -v "$PWD/scripts/h6:/h6:ro" -v "$PWD/src:/bench-src:ro" \
  -w /app --entrypoint node aeolus-h6-app:local /h6/package-compile-bench.mjs
```

It prints a line per scenario and then one JSON object. It verifies and compiles three packages (the E2E walkthrough's 3 files, a typical 16-file project with a UI, and a 64-file project close to the size limits), each in a fresh Node process, cold and then warm, and then two near-limit compiles at once, the most the server runs together. Memory is the Node process's peak RSS and the peak of Node and the esbuild service process together, sampled every 10 ms.

To run only the event-dispatch load test, on the Pi from the same checkout (no Docker needed; without `--mqtt-url` the broker-outage scenario uses the test app's recording publisher instead of a real broker):

```bash
node scripts/h6/event-load.mjs --out test-results/event-load/pi
```

It first measures what one execution costs the main thread (the probe). It then screens configurations, each with a 30 s warm-up and up to 60 s measured. For each fan-out (1, 4, 8, 32) it screens the lowest rate, then binary-searches the rates (`1,2,5,10,20,50,100,200`) up to the smaller fan-out's best. A configuration stops early once three consecutive 10 s windows each have a p99 event-loop delay of 50 ms or more, and is recorded as failed; the criterion itself is unchanged. One soak (60 s + 600 s) then runs the largest fan-out that passed, at its highest passing rate. The validation passes only if fan-out 32 passes both.

Options: `--fanouts`, `--rates`, `--screen-warmup` (30), `--screen-seconds` (60), `--fail-windows` (3), `--soak-warmup` (60), `--soak-seconds` (600), `--no-soak`, `--scenario-seconds` (60), `--only probe|screen|scenarios`, and `--mqtt-url mqtt://127.0.0.1:<port> --mqtt-container <name>` for a broker with an anonymous listener that the run may stop and start. For regression testing, `--stress` runs every given fan-out × rate at full duration (`--stress-warmup` 60, `--stress-seconds` 600) with no early stop and no search, for example `node scripts/h6/event-load.mjs --stress --fanouts 32 --rates 200 --only screen`.

To re-read a saved suite summary without repeating the run: `node scripts/h6/report-parsing.mjs test-results/h6/<run id>/suites.txt test-results/h6/<run id>/suites.json`.

## If a check fails

- **A timing check fails** (a `504` that took too long, a start that timed out). Check `vcgencmd get_throttled` and the storage. SD cards are much slower than USB SSDs, and the measurements show where the time went.
- **The native dependency checks fail.** Nothing else can be trusted on that host. Report the `native dependencies` lines and `hardware.json`.
- **A leftover name is refused.** An earlier run was kept or interrupted. Remove only the resources with that run's label after checking them.
