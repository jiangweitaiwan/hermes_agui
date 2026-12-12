#!/usr/bin/env bash
# Compatibility entry point; no deployment artifacts or cloud credentials.
set -euo pipefail
exec bash "$(dirname "$0")/../acceptance.sh" "$@"
