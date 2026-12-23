# F4 private image prototype

Build a local backend image with a reviewed, self-contained Node 24 ESM connector. The normal Dockerfile and host checkout stay unchanged. Nothing is published or deployed. There is no upload endpoint or runtime module discovery.

## Trust and inputs

Only use code you would trust in the backend **and the offline secrets CLI**. Both include this code and can access sensitive data. The lock detects changes to reviewed bytes. It does not establish publisher identity or sandbox code. Review the source, built JavaScript and lock together. Keep top-level code deterministic and free of I/O. Do not put credentials in the package or build context.

The prototype accepts one or more local npm archives up to 8 MiB each. Each must export a default SDK definition from a single self-contained `./dist/index.js` with no runtime packages or relative imports. Use a numeric three-part package version. Declare `aeolus.id` and `aeolus.sdk` in package.json as in the example. The SDK constraint is an exact version while the interface is private. Native and MQTT IDs are reserved. The archive and its extracted entry must each fit the size limit.

The lock command reads package metadata and records the package name, version, type, SDK, entry point, filename and SHA-512 integrity. It refuses to overwrite an existing lock. The private build checks every pin before evaluating any connector. It reads two archive members with tar and runs no npm installation or lifecycle scripts for the connector. The export check rejects missing or malformed device type lists. The build stage runs the check as a non-root user without networking. Runtime code remains privileged.

## Build the example

Use Bash, tar, Node 24.20+ in the 24.x line and Docker Buildx with named build contexts. Start in a clean Aeolus checkout with `npm ci` completed. Keep the private input outside the repository.

```bash
set -euo pipefail
work=$(mktemp -d)
mkdir "$work/author" "$work/input"
cp examples/polling-connector/{package.json,tsconfig.json,index.ts,check.ts,README.md} "$work/author/"
node scripts/connector-sdk/pack.mjs "$work/author"
(
  cd "$work/author"
  npm install --ignore-scripts
  npm run build
  npm test
  npm pack --ignore-scripts --pack-destination "$work/input"
)
node scripts/connector-sdk/private-image.mjs lock "$work/input" aeolus-example-polling-0.0.0.tgz
cat "$work/input/connectors.lock.json"
```

Review the lock before building. Keep it with the exact archives in private versioned storage. To build multiple connectors, pass all their basenames to the same lock command. The generated Dockerfile uses the checkout's backend stages and overlays a static registry in the builder only. Supply the named context every time.

```bash
node scripts/connector-sdk/private-image.mjs dockerfile > "$work/Dockerfile.private"
docker buildx build --load --build-context "connectorinput=$work/input" \
  --build-arg BUILD_COMMIT="$(git rev-parse HEAD)" \
  -f "$work/Dockerfile.private" -t aeolus-private:example .
```

## Check the artifacts

The example's default export has no transport. Both devices should be read-only. Run `npm test -- src/connectors/sdk-adapter.test.ts` for the generated registry, discovery, refusal cases and offline key rotation. The test builds the actual secrets CLI entry point with and without the private registry. It migrates a disposable SQLite fixture using the private CLI, checks that the stock CLI refuses rotation without changing the stored configuration, settings or keyring, then rotates and verifies with the private CLI. The backend codec must recover the original token with the new active key alone. The installed factory tests separately inject a simulated sender for commands.

For a local image comparison, run the following from the same checkout. This only inspects compiled files in disposable containers without networking, secrets or data volumes. It checks for the example's description anywhere in the compiled JavaScript, including shared chunks.

```bash
docker buildx build --load -t aeolus-baseline:example .
for variant in baseline private; do
  image="aeolus-$variant:example"
  docker image inspect "$image" --format '{{.Architecture}} {{.Size}} {{.Id}}'
  docker run --rm --network none --read-only --user aeolus --entrypoint node "$image" -e '
    const fs = require("node:fs")
    const found = fs.readdirSync("dist", {recursive:true}).some(file =>
      file.endsWith(".js") && fs.readFileSync("dist/" + file, "utf8").includes("Simulated meter and plug"))
    if (found !== (process.argv[1] === "private")) process.exit(1)
  ' "$variant"
done
```

Keep the last working image by digest. Build upgrades with a new input directory and tag. Reject any failed build and retain the previous image, lock and archives. Do not remove a connector or change a password field while stored instances still depend on it. Reverting an image alone does not roll back data.

These artifact checks do not validate a deployed instance. The fixture runs the full schema migrations alongside synthetic native connector and MQTT credentials. Before adoption, verify the built images against a disposable full-schema installation through offline rotation, failed upgrade and recovery. Measure build time, size, RSS, CPU and event-loop delay on ARM64 against the same baseline. No hardware or deployment is required for the local registry tests.
