#!/usr/bin/env bash
# Shared local/GitHub application gate. Requires a PM-built interpreter and local PG.
set -euo pipefail
cd "$(dirname "$0")/.."
: "${HERMES_PYTHON:?PM-built interpreter required}" "${AGUI_LLM_TEST_ADMIN_URL:?Disposable local PG required}" "${HERMES_AGUI_TEST_DB_SOCKET:?}"
export CI_EVIDENCE_DIR="${CI_EVIDENCE_DIR:-$PWD/work/test-evidence}"
mkdir -p "$CI_EVIDENCE_DIR"
export AGUI_LLM_TEST_HOST_PYTHON="$HERMES_PYTHON"
export HERMES_TEST_FILE_RETRIES=0 COPILOTKIT_TELEMETRY_DISABLED=true DO_NOT_TRACK=1
"$HERMES_PYTHON" - <<'PY'
import os
from pathlib import Path
from urllib.parse import urlsplit
value=urlsplit(os.environ['AGUI_LLM_TEST_ADMIN_URL'])
socket=Path(os.environ['HERMES_AGUI_TEST_DB_SOCKET'])
if value.scheme not in ('postgres','postgresql') or value.hostname not in ('localhost','127.0.0.1') or value.username!='hermes' or value.path!='/postgres' or value.query or value.fragment:
    raise SystemExit('Disposable local PostgreSQL only')
if not socket.is_absolute() or not socket.is_dir():
    raise SystemExit('Disposable PostgreSQL Unix socket required')
import ag_ui, psycopg, psycopg_pool, pytest
PY
"$HERMES_PYTHON" -m scripts.ci.migration_gate > "$CI_EVIDENCE_DIR/migrations.json"
# The same explicit current/previous contract is packaged by Dockerfile.agui.
(cd examples/copilotkit && node --import tsx --input-type=module - <<'JS'
import {deepStrictEqual} from 'node:assert';
import {readFileSync} from 'node:fs';
import {deployedTaskContract} from './server/llm/control-contract.ts';
deepStrictEqual(JSON.parse(readFileSync('../../hermes_agui/core/llm_task_contract.json','utf8')),deployedTaskContract());
JS
)
AGUI_HOST_DATABASE_URL="$AGUI_LLM_TEST_ADMIN_URL" "$HERMES_PYTHON" -m hermes_agui.storage.migrate
(cd examples/copilotkit && AGUI_RUNTIME_DATABASE_URL="$AGUI_LLM_TEST_ADMIN_URL" node --import tsx server/storage/migrate-cli.ts)
scripts/run_tests.sh tests/hermes_agui tests/scripts/test_cicd_integrity.py -m 'not integration' -j 2
# Node reconciliation scans globally: isolate each invocation from previous runs.
HERMES_AGUI_TEST_RUNTIME_DATABASE_URL=$("$HERMES_PYTHON" - <<'DB'
import os, uuid, psycopg
from urllib.parse import urlsplit
from psycopg import sql
name="agui_test_"+uuid.uuid4().hex
with psycopg.connect(os.environ['AGUI_LLM_TEST_ADMIN_URL'],autocommit=True) as db:
    db.execute(sql.SQL("CREATE DATABASE {} TEMPLATE template0 ENCODING 'UTF8'").format(sql.Identifier(name)))
print(urlsplit(os.environ['AGUI_LLM_TEST_ADMIN_URL'])._replace(path='/'+name).geturl())
DB
)
export HERMES_AGUI_TEST_RUNTIME_DATABASE_URL
cleanup_database() {
  "$HERMES_PYTHON" - <<'DB'
import os, re, psycopg
from urllib.parse import urlsplit
from psycopg import sql
admin=urlsplit(os.environ['AGUI_LLM_TEST_ADMIN_URL'])
target=urlsplit(os.environ['HERMES_AGUI_TEST_RUNTIME_DATABASE_URL'])
name=target.path.removeprefix('/')
assert target.netloc==admin.netloc and re.fullmatch(r'agui_test_[0-9a-f]{32}',name)
with psycopg.connect(os.environ['AGUI_LLM_TEST_ADMIN_URL'],autocommit=True) as db:
    db.execute(sql.SQL("DROP DATABASE {} WITH (FORCE)").format(sql.Identifier(name)))
DB
}
trap cleanup_database EXIT
AGUI_HOST_DATABASE_URL="$HERMES_AGUI_TEST_RUNTIME_DATABASE_URL" "$HERMES_PYTHON" -m hermes_agui.storage.migrate
(cd examples/copilotkit && AGUI_RUNTIME_DATABASE_URL="$HERMES_AGUI_TEST_RUNTIME_DATABASE_URL" node --import tsx server/storage/migrate-cli.ts)
cd examples/copilotkit
npm run build
# Shared disposable DB fence tests must not race another file toggling that fence.
npm test -- --maxWorkers=1 --testTimeout=15000
npm test -- --config vitest.llm-control.config.ts --reporter=dot
