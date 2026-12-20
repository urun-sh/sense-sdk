#!/usr/bin/env bash
# Build and pack @urun-sh/sense, install the tarball into a clean consumer
# outside the checkout, run the conformance check and typecheck a consumer
# snippet against the installed declarations. Usage: ci/ts-consumer.sh [pack-dir]
set -euo pipefail
pack_dir="${1:-$RUNNER_TEMP}"
mkdir -p "$pack_dir"
# shellcheck source=ci/bun.sh
. ci/bun.sh
bun install --cwd typescript --frozen-lockfile
(cd typescript && npm run build && npm pack --pack-destination "$pack_dir")
CONSUMER="$RUNNER_TEMP/consumer"
mkdir -p "$CONSUMER"
cd "$CONSUMER"
npm init -y >/dev/null
npm install "$pack_dir"/urun-sh-sense-*.tgz
cp "$GITHUB_WORKSPACE/conformance/consumer_check.mjs" .
cp "$GITHUB_WORKSPACE/conformance/consumer_typecheck.ts" .
cp -r "$GITHUB_WORKSPACE/conformance/fixtures" fixtures
node consumer_check.mjs
npm install --no-save typescript@5.9
./node_modules/.bin/tsc --noEmit --strict --target esnext \
  --module nodenext --moduleResolution nodenext consumer_typecheck.ts
