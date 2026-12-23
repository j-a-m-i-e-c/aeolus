#!/usr/bin/env bash
# From the checkout root after npm ci. Only --images invokes Docker.
set -euo pipefail
if (( $# > 1 )) || [[ $# == 1 && $1 != --images ]]; then
  echo "Usage: bash scripts/connector-sdk/check.sh [--images]" >&2
  exit 2
fi
kit=scripts/connector-sdk
work=$(mktemp -d)
work=$(cd "$work" && pwd -P)
trap 'rm -rf -- "$work"' EXIT
mkdir "$work/author" "$work/input"
cp examples/polling-connector/{package.json,tsconfig.json,index.ts,check.ts,README.md} "$work/author/"
node "$kit/pack.mjs" "$work/author"
(
  cd "$work/author"
  npm install --include=dev --ignore-scripts --no-audit --no-fund
  npm run build
  npm test
  npm pack --ignore-scripts --pack-destination "$work/input"
)
archive=aeolus-example-polling-0.0.0.tgz
node "$kit/private-image.mjs" lock "$work/input" "$archive"
node "$kit/private-image.mjs" dockerfile > "$work/Dockerfile.private"
node "$kit/verify-image.mjs" < "$work/input/$archive"
echo "PASS external build, registry and local CLI recovery"
if [[ $# == 0 ]]; then
  echo "Docker image checks omitted (use --images)"
  exit 0
fi

# Supply only committed build inputs. Never use a live Compose stack or its volumes.
git diff --quiet HEAD -- .dockerignore Dockerfile package.json package-lock.json tsconfig.json src scripts examples || {
  echo "Run image checks from an unchanged checkout" >&2
  exit 1
}
revision=$(git rev-parse HEAD)
mkdir "$work/context"
git archive "$revision" Dockerfile .dockerignore package.json package-lock.json tsconfig.json src scripts |
  tar -xf - -C "$work/context"
echo "Revision $revision"
build() {
  local variant=$1 start=$SECONDS
  shift
  docker buildx build --load --iidfile "$work/$variant.id" --build-arg "BUILD_COMMIT=$revision" "$@" "$work/context"
  echo "$variant build seconds $((SECONDS - start))"
  docker image inspect --format '{{.Architecture}} {{.Size}} {{.Id}}' "$(cat "$work/$variant.id")"
}
build baseline
build private --build-context "connectorinput=$work/input" -f "$work/Dockerfile.private"
for variant in baseline private; do
  docker run --rm --network none --read-only --user aeolus --entrypoint node "$(cat "$work/$variant.id")" -e '
    const fs = require("node:fs")
    const found = fs.readdirSync("dist", {recursive:true}).some(file =>
      file.endsWith(".js") && fs.readFileSync("dist/" + file, "utf8").includes("Simulated meter and plug"))
    if (found !== (process.argv[1] === "private")) throw new Error("Unexpected image contents")
  ' "$variant"
done
node "$kit/verify-image.mjs" --images "$(cat "$work/baseline.id")" "$(cat "$work/private.id")" < "$work/input/$archive"
echo "PASS isolated image CLI migration, missing-connector refusal, rotation and recovery"
