#!/usr/bin/env bash
# Read-only by default. SQL installation is a separate, temporary administrator action.
set -euo pipefail
mode="${1:-check}"
: "${DEPLOYMENT_CONFIG:?JSON manifest or local path}"
case "$mode" in
  validate)
    python3 - <<'PY'
import os, json
from scripts.ci.deployment_config import load
from scripts.ci.clean_bootstrap import manifest_digest
config=load(dict(os.environ))
print(json.dumps({'status':'VALID','config_hash':manifest_digest(config),'target':config['target']}))
PY
    ;;
  broker-policy)
    : "${GCP_DEPLOY_SERVICE_ACCOUNT:?}"
    python3 - <<'PYTHON'
import os, json
from scripts.ci.deployment_config import load, broker_policy
print(json.dumps(broker_policy(load(dict(os.environ)), os.environ['GCP_DEPLOY_SERVICE_ACCOUNT']), sort_keys=True, indent=2))
PYTHON
    ;;
  check) python3 -m scripts.ci.deployment_check ;;
  *) echo 'Usage: setup-unified-deployment.sh validate|broker-policy|check' >&2; exit 2 ;;
esac
