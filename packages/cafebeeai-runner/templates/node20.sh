#!/bin/sh
# Template prescript: runs ONCE when an environment is created, in that environment's empty workspace.
#
# Rules:
# - Non-zero exit = environment creation FAILS with `prescript_failed` (plus this output's tail). There is no
#   "warn and continue": a half-prepared environment produces confusing tool failures later.
# - Keep it idempotent and fast. It runs on EVERY new environment, and environments are destroyed by the idle TTL,
#   so a slow prescript is paid again after every idle window.
# - It runs with the runner's own privileges (a bare non-root user). Anything it can do, a model command can do too.
#
# This example only proves the toolchain exists; add `npm install`, `poetry install`, ... as your workflow needs.
set -eu

echo "node: $(node --version 2>/dev/null || echo 'not installed')"
echo "npm:  $(npm --version 2>/dev/null || echo 'not installed')"

if ! command -v node >/dev/null 2>&1; then
  echo "node is required for the node20 template but was not found on PATH" >&2
  exit 1
fi

mkdir -p src
echo "prescript: node20 environment ready"