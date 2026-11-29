#!/usr/bin/env bash
# Deprecated: a second clean-specific provisioning path is no longer supported.
set -euo pipefail
echo "Deprecated; use setup-unified-deployment.sh and CICD_UNIFIED_DEPLOYMENT_GUIDE.md" >&2
exec bash "$(dirname "$0")/setup-unified-deployment.sh" "${1:-check}"
