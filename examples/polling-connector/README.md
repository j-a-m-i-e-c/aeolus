# Private polling connector example

Copy index.ts to start a simulated connector. Its only dependency is the SDK type entry point. This prototype has no package release, loader, registry entry or live endpoint. In-process code has host privileges. Use trusted fixtures only.

Run `npx vitest run src/connectors/sdk-adapter.test.ts` from the repository root. The test uses the real manager and router with an in-memory store, a simulated sender and fake time. To exercise another deterministic fixture, pass its definition and dummy config to `checkPollingFixture` in `src/connector-sdk/testing.ts`. It checks pre-cancellation, health and stable keys across two instances and recreation. Test transport-specific cancellation and writes separately.

- Declare every secret as a password field. Let the host handle storage and masked edits. Read only the resolved instance config. Keep values out of errors, state and logs.
- Keep validation pure. Allocate resources per session. Pass the discovery signal into all I/O, release listeners and timers on disconnect and tolerate disposal after failure. The manager schedules polls.
- Return a full sample with stable local keys and original observation times. Omit never-sampled devices. Missing devices lose command access. Existing host registry entries can remain visible. Configuration changes invalidate controls until discovery succeeds. The prototype does not change host persistence failure handling.
- A read-only sample has no commands. A controllable sample declares a subset of on, off and toggle and supplies a per-device executor. No parameters are accepted. Production callers must use the Command Service. Never replay a timed-out write. A resolved send means dispatch only. Only discovery supplies observed state. The example always samples an off plug, even after dispatch.
- The host adapter is in `src/connectors/sdk-adapter.ts`. Its identifiers encode type, persisted instance ID and local key separately. Native connectors keep their existing identifiers and behaviour.
