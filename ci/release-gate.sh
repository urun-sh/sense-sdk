#!/usr/bin/env bash
# Release gate for a v* tag (frozen tag.yml lane), ported from the retired
# release.yml jobs version + python-gate + ts-gate: the tag must match both
# package versions, the LICENSE copies must match, and the exact wheel, sdist
# and npm tarball left in dist/ (what the frozen publish job uploads) must pass
# the clean-consumer checks; the npm bin must serve the demo and refuse an
# unauthenticated /ws.
set -euo pipefail
GITHUB_OUTPUT="$(mktemp)"
case "$GITHUB_REF" in
  refs/tags/v*) version="${GITHUB_REF#refs/tags/v}" ;;
  *)
    echo "::error::release runs only from a v* tag ref (got ${GITHUB_REF}). For a re-run, dispatch this workflow from the tag."
    exit 1
    ;;
esac
py="$(python3 -c 'import tomllib; print(tomllib.load(open("python/pyproject.toml", "rb"))["project"]["version"])')"
ts="$(node -p 'require("./typescript/package.json").version')"
if [ "$version" != "$py" ]; then
  echo "::error::tag v${version} does not match python/pyproject.toml version (${py}); fix the version and re-tag."
  exit 1
fi
if [ "$version" != "$ts" ]; then
  echo "::error::tag v${version} does not match typescript/package.json version (${ts}); fix the version and re-tag."
  exit 1
fi
# python/ and typescript/ carry real-file LICENSE copies (hatchling
# and npm only embed files that exist inside their own directory).
# Fail hard if either copy has drifted from the canonical root LICENSE.
diff LICENSE python/LICENSE
diff LICENSE typescript/LICENSE
echo "Releasing urun-sense and @urun-sh/sense v${version}."
echo "version=${version}" >> "$GITHUB_OUTPUT"

ci/py-consumer.sh
cd "$GITHUB_WORKSPACE"
ci/ts-consumer.sh "$GITHUB_WORKSPACE/dist"
cd "$GITHUB_WORKSPACE"
cd "$RUNNER_TEMP/consumer"
PORT=8999 ./node_modules/.bin/sense-cheese-demo > bin.out 2>&1 &
bin_pid=$!
trap 'kill $bin_pid 2>/dev/null || true' EXIT
ok=""
for _ in $(seq 1 20); do
  if curl -fk --max-time 5 https://127.0.0.1:8999/ -o page.html 2>/dev/null && grep -q "<html" page.html; then
    ok=1
    break
  fi
  kill -0 $bin_pid 2>/dev/null || break
  sleep 0.5
done
if [ -z "$ok" ]; then
  kill $bin_pid 2>/dev/null || true
  echo "bin never served the demo page; output:"; cat bin.out; exit 1
fi
echo "bin serves the demo page:"; head -3 page.html
# A fresh random handshake nonce (RFC 6455), not a credential.
ws_key="$(openssl rand -base64 16)"
status="$(curl -k --max-time 5 -o /dev/null -w '%{http_code}' \
  -H 'Connection: Upgrade' -H 'Upgrade: websocket' -H 'Sec-WebSocket-Version: 13' \
  -H "Sec-WebSocket-Key: ${ws_key}" -H 'Origin: https://127.0.0.1:8999' \
  https://127.0.0.1:8999/ws)"
kill $bin_pid 2>/dev/null || true
if [ "$status" != "403" ]; then
  echo "::error::/ws without the access token returned ${status}, expected 403"; exit 1
fi
echo "bin refuses an unauthenticated /ws upgrade (403)."

cd "$GITHUB_WORKSPACE"
gh release view "v${version}" >/dev/null 2>&1 || gh release create "v${version}" dist/* --title "v${version}" --generate-notes
