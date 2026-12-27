# shellcheck shell=bash
# Sourced by the lanes: Bun pinned to the version the lockfile was written with.
curl -fsSL https://bun.sh/install | bash -s "bun-v1.4.2" >/dev/null
export PATH="$HOME/.bun/bin:$PATH"
bun --version
