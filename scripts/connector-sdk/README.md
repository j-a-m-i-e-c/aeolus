# Build a private connector image

Build a local backend image with a reviewed, self-contained Node 24 ESM connector. The normal Dockerfile and host checkout stay unchanged. Nothing is published or deployed. There is no upload endpoint or runtime module discovery.

## Trust and inputs

Only use code you would trust in the backend **and the offline secrets CLI**. Both include this code and can access sensitive data. The lock detects changes to reviewed bytes. It does not establish publisher identity or sandbox code. Review the source, built JavaScript and lock together. Keep top-level code deterministic and free of I/O. Do not put credentials in the package or build context.

The prototype accepts one or more local npm archives up to 8 MiB each. Each must export a default SDK definition from a single self-contained `./dist/index.js` with no runtime packages or relative imports. Use a numeric three-part package version. Declare `aeolus.id` and `aeolus.sdk` in package.json as in the example. The SDK constraint is an exact version while the interface is private. Native and MQTT IDs are reserved. The archive and its extracted entry must each fit the size limit.

The lock command reads package metadata and records the package name, version, type, SDK, entry point, filename and SHA-512 integrity. It refuses to overwrite an existing lock. The private build checks every pin before evaluating any connector. It reads two archive members with tar and runs no npm installation or lifecycle scripts for the connector. The export check rejects missing or malformed device type lists. The build stage runs the check as a non-root user without networking. Runtime code remains privileged.

## Build the example

Use Bash, tar, Node 24.24+ in the 24.x line and Docker Buildx with named build contexts. Start in a clean Aeolus checkout with `npm ci` completed. Keep the private input outside the repository.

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

The example’s default export has no transport. Both devices should be read-only. On a disposable installation running your image, [enable the example and verify both devices](../../src/connectors/README.md#try-the-private-example). Building an image alone does not start the backend. Run `npm test -- src/connectors/sdk-adapter.test.ts` for the generated registry, discovery, refusal cases and offline key rotation. The test builds the actual secrets CLI entry point with and without the private registry. It migrates a disposable SQLite fixture using the private CLI, checks that the stock CLI refuses rotation without changing the stored configuration, settings or keyring, then rotates and verifies with the private CLI. The backend codec must recover the original token with the new active key alone. The installed factory tests separately inject a simulated sender for commands.

## Repeatable validation

For a Linux CI job with Node 24.24+ and a clean checkout, use these steps. They build and test the bundled example in a temporary directory. They do not publish packages, send device commands or require Docker.

```bash
npm ci
bash scripts/connector-sdk/check.sh
```

For the combined image and recovery drill, run `bash scripts/connector-sdk/check.sh --images` instead of the second line. Use a local Docker Engine with Buildx, normal Linux UID mapping and a non-root developer account. Use a checkout path without commas for Docker bind mounts. The builds need network access. The test containers run offline, with a read-only root and only disposable test data and keyring directories mounted for the CLI. This leaves two untagged images and normal build cache on the machine. It does not start services or modify a running installation.

Record the printed revision, architecture, build seconds, image sizes in bytes and image IDs. The second build can reuse the first build's layers. These timings describe this run, not a controlled cold-build comparison. The script checks for the example in compiled output, then performs migration and rotation with the built CLIs against a synthetic database created through the full schema migrations. A stock image acts as a bad upgrade missing the connector. It must refuse rotation without changing the stored configurations, settings or keyring. Returning to the private image must allow rotation, verification and recovery of the original token with the current key alone.

## Compatibility, upgrades and removal

The support window for this private pilot is the exact SDK pin and the host revision tested together. A matching SDK version alone does not promise interoperability across host releases. The SDK contract and testing entry points are the only supported imports for the external project. Keep the reviewed source, compiler lockfile, archives, connector lock, host revision and working image digest together. A private build needs no upstream PR. Shipping in the standard image requires the normal repository review.

1. **Install.** Build the complete set of connectors into a new image. Use that same image for the backend and offline CLI. Creating an instance and configuring a credential are separate from including its type in the image.
2. **Upgrade.** Build a fresh input directory and lock. Compare each saved type ID and password field against the candidate. Renames, removals and changes from password to ordinary text require a migration for affected instances, including disabled ones. The archive pin cannot detect these semantic changes. Rehearse against disposable data before switching images.
3. **Recover.** Reject a failed build and keep using the previous digest. If an image is missing a type, restore the matching image before rotating credentials. A successful verify can report unexamined types. Check that count too. Reverting an image does not undo database changes.
4. **Retire.** Remove references from automations and disable the instance. The dashboard and HTTP DELETE operation both retain the saved configuration. Keep the type and its password-field definitions in both the backend and offline CLI while any saved instance needs them. Removing the type can prevent [key rotation](../../docs/reference/operations.md#key-rotation-pruning-and-credential-rotation). Aeolus has no supported permanent removal operation for these rows. Keep the matching image until a migration is available.

## Remaining acceptance evidence

Use the [combined validation session](../../docs/reference/connector-validation.md) for developer onboarding, ARM64 measurements and the read-only multi-site pilot. Passing the CLI drill alone does not establish runtime performance or validate an actual deployment.
