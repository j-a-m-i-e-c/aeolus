# Validate Aeolus on a Raspberry Pi

Run the H6 validation package on a Raspberry Pi (or another Linux ARM64 host) to check that the security architecture works there: native modules, SQLite durability, project package compilation, the secrets volume and keyring, the access journal, crash and restore handling, MQTT broker authentication, Project API limits and the sandbox, an Aeolus Remote connection, and resource use. The same run covers project deployment activation and restore (F2-D2, F2-D3): crash points, dropped queued work, deleted-automation refusals, and the restore drain.

The package runs only on disposable containers and volumes that it creates for the run (`aeolus-h6-<run id>-*` and `aeolus-h5-<run id>-*`). It never stops, changes or removes an existing Aeolus installation or its data, and it refuses to continue if a resource name it needs already exists.

## Before you start

- A Raspberry Pi 4 or 5 with at least 2 GB of RAM (4 GB or more recommended), on a 64-bit OS such as Raspberry Pi OS (Bookworm or later). Check with `uname -m`, which must print `aarch64`.
- Docker Engine running natively on the Pi (`docker info --format '{{.Architecture}}'` prints `aarch64`), with your user in the `docker` group.
- Node.js 24.20.0 (the version in `.nvmrc`), npm and git.
- At least 4 GB of free disk, and internet access to pull `node`, `eclipse-mosquitto` and `alpine` images.
- The official power supply and some cooling. The run keeps the CPU busy for a long time.
- About 1–2 hours on a Pi 4; less on a Pi 5.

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

- `--skip-suites` skips the Vitest security suites, `--skip-drill` skips the H5 drill and `--skip-package-compile` skips the package compile measurement. Use them only to re-run one part; a full validation needs all three.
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
   - the security and deployment suites, with "MQTT broker authentication, revocation and reload ran against a real broker". `suites.json` must list the F2-D2 and F2-D3 files (`activation-service`, `027-active-deployments`, `028-deployment-notes`, `f2-d2-activation`, `f2-d2-activation-crash`, `f2-d2-runtime`, `sandbox-deleted-automation`, `f2-d3-restore`, `f2-d3-restore-runtime`) and the F3-E1 files (`event-contracts`, `automation-event-service`, `automation-event-ingest`, `f3-d0-baseline`, `f3-e1-contracts`) with none skipped. The crash-point suite starts child processes, so its timings are worth noting on an SD card;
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

Before writing the results, the script scans its own logs, responses and CLI output and fails if they contain an API key, password or token. `report.md`, `results.json` and `hardware.json` are safe to share. Attach them when you report the result. The outcome is recorded in [the hardening plan](../architecture/project-apis-security-hardening.md#h6-raspberry-pi-validation), and for the deployment suites in [D2 as built](../architecture/project-deployments.md#d2-as-built).

To measure only package compilation, on the Pi from the same checkout:

```bash
docker build -t aeolus-h6-app:local .
docker run --rm --network none -v "$PWD/scripts/h6:/h6:ro" -v "$PWD/src:/bench-src:ro" \
  -w /app --entrypoint node aeolus-h6-app:local /h6/package-compile-bench.mjs
```

It prints a line per scenario and then one JSON object. It verifies and compiles three packages (the E2E walkthrough's 3 files, a typical 16-file project with a UI, and a 64-file project close to the size limits), each in a fresh Node process, cold and then warm, and then two near-limit compiles at once, the most the server runs together. Memory is the Node process's peak RSS and the peak of Node and the esbuild service process together, sampled every 10 ms.

To re-read a saved suite summary without repeating the run: `node scripts/h6/report-parsing.mjs test-results/h6/<run id>/suites.txt test-results/h6/<run id>/suites.json`.

## If a check fails

- **A timing check fails** (a `504` that took too long, a start that timed out). Check `vcgencmd get_throttled` and the storage. SD cards are much slower than USB SSDs, and the measurements show where the time went.
- **The native dependency checks fail.** Nothing else can be trusted on that host. Report the `native dependencies` lines and `hardware.json`.
- **A leftover name is refused.** An earlier run was kept or interrupted. Remove only the resources with that run's label after checking them.
