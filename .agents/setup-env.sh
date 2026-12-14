#!/usr/bin/env bash
set -euo pipefail

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$REPO_ROOT"

# Allow non-interactive bash shells (sourced via BASH_ENV) to pick up ~/.bashrc exports.
sed -i '/case \$- in/,/esac/d' "$HOME/.bashrc" 2>/dev/null || true

# Install PostgreSQL 16 + pgvector for disposable local DB tests.
if [ ! -x /usr/lib/postgresql/16/bin/initdb ] || [ ! -f /usr/share/postgresql/16/extension/vector.control ]; then
  sudo apt-get update -qq
  sudo DEBIAN_FRONTEND=noninteractive apt-get install -y -qq postgresql postgresql-16-pgvector
fi

# Initialize and start a user-owned disposable PostgreSQL 16 cluster.
PG_BIN="/usr/lib/postgresql/16/bin"
PG_ROOT="$HOME/.hermes-agui-pg"
PG_DATA="$PG_ROOT/data"
PG_RUN="/tmp/hermes-agui-pg-run"
PG_LOG="$PG_ROOT/postgres.log"
mkdir -p "$PG_ROOT" "$PG_RUN"
chmod 700 "$PG_RUN"
if [ ! -f "$PG_DATA/PG_VERSION" ]; then
  "$PG_BIN/initdb" -D "$PG_DATA" -U hermes --auth=trust --encoding=UTF8 --locale=C.UTF-8 --no-instructions
fi
if ! "$PG_BIN/pg_isready" -h "$PG_RUN" -p 5432 -U hermes >/dev/null 2>&1; then
  "$PG_BIN/pg_ctl" -D "$PG_DATA" -l "$PG_LOG" -o "-k $PG_RUN -h 127.0.0.1 -p 5432" start
fi

# Provision pinned Python and Node toolchains via pm under isolated directories.
export HERMES_HOME="$HOME/.hermes-agui-home"
export HERMES_RUNTIME_DIR="$HOME/.hermes-agui-tools"
mkdir -p "$HERMES_HOME" "$HERMES_RUNTIME_DIR"
python3 - <<'PY'
from pm import ensure
for name in ('python', 'node'):
    ensure(name, explicit=True)
PY
NODE_BIN_DIR="$(python3 -c "from pm import installed_package; print(installed_package('node').binary.parent)")"
PYTHON_BIN_DIR="$(python3 -c "from pm import installed_package; print(installed_package('python').binary.parent)")"
ln -sfn "$NODE_BIN_DIR" "$HERMES_RUNTIME_DIR/current-node-bin"
ln -sfn "$PYTHON_BIN_DIR" "$HERMES_RUNTIME_DIR/current-python-bin"

# Build the lockfile-pinned Python test environment (rebuild if lock inputs changed).
VENV_DIR="$HOME/.hermes-agui-venv"
LOCK_HASH="$(sha256sum "$REPO_ROOT/pyproject.toml" "$REPO_ROOT/uv.lock" | sha256sum | awk '{print $1}')"
if [ ! -x "$VENV_DIR/bin/python" ] \
  || [ "$(cat "$VENV_DIR/.setup-stamp" 2>/dev/null || true)" != "$LOCK_HASH" ] \
  || ! "$VENV_DIR/bin/python" -c "import ag_ui, psycopg, psycopg_pool, pytest" >/dev/null 2>&1; then
  VENV_TMP="${VENV_DIR}.tmp.$$"
  rm -rf "$VENV_TMP"
  python3 -m pm.build_env --source "$REPO_ROOT" --out "$VENV_TMP" \
    --extra agui --extra agui-cloud --group dev --group test
  printf '%s\n' "$LOCK_HASH" > "$VENV_TMP/.setup-stamp"
  rm -rf "$VENV_DIR"
  mv "$VENV_TMP" "$VENV_DIR"
fi

# Install locked Node dependencies for examples/copilotkit.
(
  export PATH="$HERMES_RUNTIME_DIR/current-node-bin:$PATH"
  cd "$REPO_ROOT/examples/copilotkit"
  npm ci --ignore-scripts --no-audit --no-fund
)

# Persist environment variables and PATH idempotently for future shells.
for line in \
  'export HERMES_HOME="$HOME/.hermes-agui-home"' \
  'export HERMES_RUNTIME_DIR="$HOME/.hermes-agui-tools"' \
  'export HERMES_PYTHON="$HOME/.hermes-agui-venv/bin/python"' \
  'export AGUI_LLM_TEST_HOST_PYTHON="$HOME/.hermes-agui-venv/bin/python"' \
  'export AGUI_LLM_TEST_ADMIN_URL="postgres://hermes@127.0.0.1:5432/postgres"' \
  'export HERMES_AGUI_TEST_DB_SOCKET="/tmp/hermes-agui-pg-run"' \
  'export PATH="$HOME/.hermes-agui-tools/current-node-bin:$HOME/.hermes-agui-tools/current-python-bin:/usr/lib/postgresql/16/bin:$PATH"'
do
  grep -qxF "$line" "$HOME/.bashrc" || echo "$line" >> "$HOME/.bashrc"
done
