#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
export CI_EVIDENCE_DIR="${CI_EVIDENCE_DIR:-$PWD/work/acceptance-evidence}"
bash scripts/test.sh
cd examples/copilotkit
./node_modules/.bin/playwright test --config playwright.llm-control.config.ts
./node_modules/.bin/playwright test tests/browser/chat.spec.ts tests/browser/graph-routing.spec.ts
GRAPH_MEMORY_TEST=1 ./node_modules/.bin/playwright test tests/browser/memory-explorer.spec.ts
./node_modules/.bin/playwright test --config playwright.graph-v2.config.ts
./node_modules/.bin/playwright test --config playwright.ingest-inspector.config.ts
# Run both audits even if one reports advisories; preserve their actual exit status.
status=0
npm audit --audit-level=high --json > "$CI_EVIDENCE_DIR/npm-audit.json" || status=1
cd ../..
XDG_CACHE_HOME="$CI_EVIDENCE_DIR/audit-cache" "$HERMES_PYTHON" -m scripts.ci.python_audit > "$CI_EVIDENCE_DIR/python-audit.txt" 2>&1 || status=1
exit "$status"
