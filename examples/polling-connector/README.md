# Private polling connector example

Build a simulated meter and plug outside the Aeolus checkout. Use Node 24.24 or later in the 24.x line and npm. Both packages are private prototypes. No registry publication, image change, runtime loader, dashboard or hardware is involved. In-process code has host privileges. Use trusted fixtures only.

## Try the standalone project

Start at the repository root after `npm ci`. The SDK build uses the checkout's TypeScript compiler. The example installs its own pinned compiler from npm and the SDK from the local archive.

```sh
project=$(mktemp -d)
cp examples/polling-connector/{package.json,tsconfig.json,index.ts,check.ts,README.md} "$project/"
node scripts/connector-sdk/pack.mjs "$project"
cd "$project"
npm install --ignore-scripts
npm run build
npm test
npm pack --ignore-scripts
```

The check prints connected health, a meter with no actions and a plug with on and off. It sends no commands. The output archive `aeolus-example-polling-0.0.0.tgz` exposes the compiled factory. Neither TypeScript nor the SDK is required at runtime. Keep the SDK archive beside the example manifest for rebuilds and use `npm ci --ignore-scripts` once the lockfile exists.

## Verify with Aeolus

From the checkout run `npx vitest run src/connectors/sdk-adapter.test.ts`. This repeatable offline check builds both archives, deletes the author directory, installs the connector in a second temporary project and exercises it through the host adapter, manager and router with an in-memory store, a simulated sender and fake time. The temporary projects are removed after loading the self-contained module. This is a test harness only. There is no installation path into a running Aeolus instance.

To exercise another deterministic fixture, import `checkPollingFixture` from `@aeolus/connector-sdk/testing` and pass its definition and dummy config. It checks pre-cancellation, health and stable keys across two instances and recreation. Test transport-specific cancellation and writes separately.

## Authoring rules

- Declare every secret as a password field. Let the host handle storage and masked edits. Read only the resolved instance config. Keep values out of errors, state and logs.
- Keep validation pure. Allocate resources per session. Pass the discovery signal into all I/O, release listeners and timers on disconnect and tolerate disposal after failure. The manager schedules polls.
- Return a full sample with stable local keys and original observation times. Omit never-sampled devices. Missing devices lose command access. Existing host registry entries can remain visible. Configuration changes invalidate controls until discovery succeeds. The prototype does not change host persistence failure handling.
- A read-only sample has no commands. A controllable sample declares a subset of on, off and toggle and supplies a per-device executor. No parameters are accepted. Production callers must use the Command Service. Never replay a timed-out write. A resolved send means dispatch only. Only discovery supplies observed state. The example always samples an off plug, even after dispatch.
- The host adapter is in `src/connectors/sdk-adapter.ts`. Its identifiers encode type, persisted instance ID and local key separately. Native connectors keep their existing identifiers and behaviour.
