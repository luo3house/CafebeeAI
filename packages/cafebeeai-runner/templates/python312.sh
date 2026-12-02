#!/bin/sh
# Template prescript for python312 (see node20.sh for the contract).
set -eu

echo "python: $(python3 --version 2>/dev/null || echo 'not installed')"

if ! command -v python3 >/dev/null 2>&1; then
  echo "python3 is required for the python312 template but was not found on PATH" >&2
  exit 1
fi

echo "prescript: python312 environment ready"