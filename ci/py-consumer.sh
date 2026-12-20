#!/usr/bin/env bash
# Build urun-sense (sdist + wheel into dist/), install the wheel into a clean
# consumer outside the checkout and run the conformance check against it.
set -euo pipefail
uv build --project python
CONSUMER="$RUNNER_TEMP/py-consumer"
mkdir -p "$CONSUMER/fixtures"
cp dist/urun_sense-*.whl "$RUNNER_TEMP/"
uv venv "$CONSUMER/.venv"
uv pip install --python "$CONSUMER/.venv/bin/python" "$RUNNER_TEMP"/urun_sense-*.whl aiohttp
cp "$GITHUB_WORKSPACE/conformance/python_consumer_check.py" "$CONSUMER/"
cp "$GITHUB_WORKSPACE"/conformance/fixtures/* "$CONSUMER/fixtures/"
cd "$CONSUMER"
.venv/bin/python python_consumer_check.py
