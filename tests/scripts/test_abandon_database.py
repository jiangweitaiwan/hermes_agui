"""Containment contracts; optional local PostgreSQL exercises the actual catalog SQL."""
from contextlib import contextmanager
from pathlib import Path
import shutil
import subprocess
from unittest.mock import Mock

import pytest

from scripts.ci import abandon_checks as checks, abandon_database as db
from scripts.ci.deployment_config import ROLES, SCHEMAS
from scripts.ci.llm_rollout import Blocked
from tests.scripts.test_unified_deployment import config
from tests.scripts.test_abandon_operation import OBJECT, GLOBAL, apply, handoff_rollout
from scripts.ci import abandon_operation as operation
from scripts.ci.maintenance_handoff import prepare

REAL_DATABASE_CONTAINMENT = checks.database_containment

OP = '46551794400'


@pytest.mark.parametrize('failure', [ConnectionError('secret-dsn'), PermissionError('secret-password'), RuntimeError('query payload')])
def test_connection_and_query_failures_are_redacted(monkeypatch, failure):
    monkeypatch.setattr(db, 'observe', Mock(side_effect=failure))
    result = checks.database_containment(config(), {})
    assert result['verified'] is False
    assert result['blockers'] == [checks.DB_BLOCKER]
    assert result['reason_code'] == 'EXTERNAL_ERROR'
    assert result['exception_type'] == type(failure).__name__
    assert result['stage'] == 'database_validation'
    assert 'secret' not in str(result) and 'payload' not in str(result)


def test_owner_dsn_requires_pinned_target():
    c = config()
    url = 'postgresql://owner:p%40ss@localhost/hermes?host=/cloudsql/' + c['target']['instance']
    assert db.credential(url, c['target']) == {'user': 'owner', 'password': 'p@ss', 'dbname': 'hermes'}
    for invalid in (url + '&dbname=other', url + '&host=other', url.replace('/hermes?', '/other?'), url.replace('asia-east1', 'us-east1')):
        with pytest.raises(Blocked):
            db.credential(invalid, c['target'])


@pytest.fixture
def abandon_setup(monkeypatch):
    from tests.scripts.test_abandon_operation import setup
    return setup.__wrapped__(monkeypatch)


@pytest.fixture(scope='module')
def cluster(tmp_path_factory):
    psycopg = pytest.importorskip('psycopg')
    initdb, pg_ctl = shutil.which('initdb'), shutil.which('pg_ctl')
    if not initdb:
        installations = sorted(Path('/usr/lib/postgresql').glob('*/bin/initdb'))
        if installations:
            initdb = str(installations[-1])
            pg_ctl = str(installations[-1].with_name('pg_ctl'))
    if not initdb or not pg_ctl:
        pytest.skip('Local PostgreSQL binaries required for catalog integration tests')
    root = tmp_path_factory.mktemp('containment-pg')
    # PostgreSQL's Unix socket path must fit sockaddr_un even under pytest roots.
    import tempfile
    with tempfile.TemporaryDirectory(prefix='hcpg-') as socket:
        data = root / 'data'
        subprocess.run([initdb, '-D', str(data), '-A', 'trust', '-U', 'postgres', '--no-locale', '-E', 'UTF8'], check=True, capture_output=True)
        subprocess.run([pg_ctl, '-D', str(data), '-l', str(root / 'server.log'), '-o',
                        f"-k {socket} -h '' -p 5432 -c max_prepared_transactions=10", '-w', 'start'], check=True, capture_output=True)
        try:
            yield psycopg, socket
        finally:
            subprocess.run([pg_ctl, '-D', str(data), '-m', 'immediate', '-w', 'stop'], check=True, capture_output=True)


@pytest.fixture
def database(cluster, monkeypatch):
    psycopg, socket = cluster
    c = config()
    with psycopg.connect(host=socket, user='postgres', dbname='postgres', autocommit=True) as admin:
        admin.execute('DROP DATABASE IF EXISTS hermes WITH (FORCE)')
        admin.execute('CREATE DATABASE hermes')
    admin = psycopg.connect(host=socket, user='postgres', dbname='hermes', autocommit=True)
    # Roles are shared across databases; reset them after each test's database drop.
    for name, login in [('host_owner', True), ('runtime_owner', True), ('outsider', True), ('bridge', False), ('cloudsqlagent', False), ('cloudsqlimportexport', False), ('cloudsqlsuperuser', False), ('cloudsqlimpostor', False)]:
        admin.execute(f'DROP ROLE IF EXISTS {name}')
        admin.execute(f'CREATE ROLE {name} {"LOGIN" if login else "NOLOGIN"}')
    old = set(ROLES) | {r + '_clean' for r in ROLES} | {'hg_' + r[7:] + '_' + OP for r in ROLES}
    old.update(b['adoptedLogin'] for b in c['roles'].values())
    for name in old:
        admin.execute(f'DROP ROLE IF EXISTS {name}')
        admin.execute(f'CREATE ROLE {name} NOLOGIN')
    for i, schema in enumerate(SCHEMAS):
        owner = 'host_owner' if i < 2 else 'runtime_owner'
        admin.execute(f'CREATE SCHEMA {schema} AUTHORIZATION {owner}')
    admin.execute('CREATE SCHEMA hermes_deployment')
    admin.execute('CREATE TABLE hermes_agui_host.items(id integer)')
    for owner in ('host_owner', 'runtime_owner'):
        admin.execute(f'GRANT CREATE ON DATABASE hermes TO {owner}')
        admin.execute(f'GRANT pg_read_all_stats TO {owner}')
    record = {'intent': {'operation': OP}, 'old_credential_inventory': [{'role': r} for r in ROLES]}
    monkeypatch.setattr(db, 'owner_credentials', lambda _: [{'user': owner, 'dbname': 'hermes'} for owner in ('host_owner', 'runtime_owner')])
    @contextmanager
    def local_proxy(instance):
        assert instance == c['target']['instance']
        yield socket
    monkeypatch.setattr(db, 'proxy', local_proxy)
    try:
        yield c, record, admin, socket
    finally:
        admin.close()


def test_fully_isolated_live_database_passes(database):
    c, record, admin, _ = database
    assert db.observe(c, record) == {'verified': True, 'blockers': []}
    assert checks.database_containment(c, record) == {'verified': True, 'blockers': []}
    # Verification performs no role mutation.
    assert not admin.execute('SELECT 1 FROM pg_roles WHERE rolname LIKE %s AND rolcanlogin', ('hg_%',)).fetchall()


@pytest.mark.parametrize('unsafe', [
    f'ALTER ROLE hg_host_{OP} LOGIN',
    'GRANT INSERT ON hermes_agui_host.items TO outsider',
    'GRANT UPDATE(id) ON hermes_agui_host.items TO outsider',
    'CREATE SEQUENCE hermes_agui_host.seq; GRANT USAGE ON SEQUENCE hermes_agui_host.seq TO outsider',
    "CREATE FUNCTION public.writer() RETURNS void LANGUAGE sql SECURITY DEFINER AS 'INSERT INTO hermes_agui_host.items VALUES(1)'",
    'ALTER ROLE outsider NOINHERIT; GRANT hermes_host TO bridge; GRANT bridge TO outsider',
    'ALTER ROLE cloudsqlagent LOGIN; GRANT INSERT ON hermes_agui_host.items TO cloudsqlagent',
    'GRANT CREATE ON SCHEMA hermes_agui_host TO outsider',
    'GRANT hermes_host TO bridge; GRANT bridge TO outsider',
    'GRANT host_owner TO bridge; GRANT bridge TO outsider',
    'ALTER ROLE outsider SUPERUSER',
    'ALTER ROLE outsider CREATEROLE CREATEDB',
    'ALTER ROLE cloudsqlimpostor LOGIN CREATEROLE CREATEDB',
    'ALTER ROLE cloudsqlagent LOGIN CREATEROLE CREATEDB; GRANT cloudsqlagent TO bridge; GRANT bridge TO outsider',
    'ALTER ROLE cloudsqlagent LOGIN CREATEROLE CREATEDB BYPASSRLS',
    'GRANT INSERT ON hermes_agui_host.items TO PUBLIC',
    'CREATE TABLE hermes_agui_host_migrations.clean_reset(singleton boolean)',
    "CREATE TABLE hermes_agui_host.deployment_epoch(singleton boolean,epoch uuid,operation text); INSERT INTO hermes_agui_host.deployment_epoch VALUES(true,NULL,'bad')",
    'REVOKE pg_read_all_stats FROM runtime_owner',
])
def test_live_unsafe_roles_privileges_and_markers_refuse(database, unsafe):
    c, record, admin, _ = database
    admin.execute(unsafe)
    assert checks.database_containment(c, record)['verified'] is False


@pytest.mark.parametrize('kind', ['session', 'lock', 'transaction', 'prepared', 'old_other_database', 'prepared_other_database'])
def test_live_sessions_locks_transactions_refuse(database, cluster, kind):
    c, record, admin, socket = database
    psycopg, _ = cluster
    user = 'outsider' if kind == 'session' else 'host_owner'
    if kind == 'old_other_database':
        user = 'hg_host_' + OP
        admin.execute('ALTER ROLE ' + user + ' LOGIN')
    database_name = 'postgres' if kind.endswith('other_database') else 'hermes'
    with psycopg.connect(host=socket, user=user, dbname=database_name, autocommit=True) as other:
        if kind == 'old_other_database':
            admin.execute('ALTER ROLE ' + user + ' NOLOGIN')
        if kind == 'lock':
            other.execute('SELECT pg_advisory_lock(92017099)')
        elif kind in {'transaction', 'prepared', 'prepared_other_database'}:
            other.execute('BEGIN')
            if kind in {'prepared', 'prepared_other_database'}:
                other.execute("PREPARE TRANSACTION 'abandon-test'")
        try:
            assert checks.database_containment(c, record)['verified'] is False
        finally:
            if kind in {'prepared', 'prepared_other_database'}:
                other.execute("ROLLBACK PREPARED 'abandon-test'")


def test_read_only_connection_rejects_accidental_mutation(database, monkeypatch):
    c, record, _, _ = database
    def mutate(client, *args):
        client.execute('CREATE TABLE public.accidental_write(id integer)')
    monkeypatch.setattr(db, 'verify', mutate)
    assert checks.database_containment(c, record)['verified'] is False


def test_apply_rechecks_live_database_after_successful_dry_run(database, abandon_setup, monkeypatch):
    _, record, admin, _ = database
    native_cloudsql_roles(admin)
    c, store = abandon_setup
    store.objects[OBJECT]['old_credential_inventory'] = record['old_credential_inventory']
    monkeypatch.setattr(checks, 'database_containment', REAL_DATABASE_CONTAINMENT)
    assert operation.execute(c, OP)['eligible']
    admin.execute('ALTER ROLE hg_host_' + OP + ' LOGIN')
    result = apply(c)
    assert not result['eligible']
    assert store.objects[OBJECT]['result'] == 'RECOVERY_REQUIRED'
    assert store.objects[GLOBAL]['pending']['operation'] == OP


def test_handoff_rechecks_live_database_after_abandon(database, abandon_setup, monkeypatch):
    _, record, admin, _ = database
    native_cloudsql_roles(admin)
    c, store = abandon_setup
    store.objects[OBJECT]['old_credential_inventory'] = record['old_credential_inventory']
    monkeypatch.setattr(checks, 'database_containment', REAL_DATABASE_CONTAINMENT)
    assert apply(c)['applied']
    admin.execute('SELECT pg_advisory_lock(92017099)')
    with pytest.raises(Blocked, match='database containment'):
        prepare(handoff_rollout(c))
    assert store.objects[GLOBAL]['pending'] is None
    admin.execute('SELECT pg_advisory_unlock_all()')
    rollout = handoff_rollout(c)
    prepare(rollout)
    assert rollout.maintenance_handoff
    assert 'credential_receipt' not in rollout.result
    assert store.objects[GLOBAL]['pending']['operation'] == '123'


def native_cloudsql_roles(admin):
    for role in ('cloudsqlagent', 'cloudsqlimportexport', 'cloudsqlsuperuser'):
        admin.execute('ALTER ROLE ' + role + ' LOGIN NOSUPERUSER CREATEROLE CREATEDB NOBYPASSRLS NOREPLICATION')


def test_cloudsql_native_catalog_roles_pass(database):
    c, record, admin, _ = database
    native_cloudsql_roles(admin)
    assert checks.database_containment(c, record) == {'verified': True, 'blockers': []}


def test_report_collects_independent_failures(database):
    c, record, admin, _ = database
    admin.execute('ALTER ROLE outsider CREATEROLE')
    admin.execute('CREATE TABLE hermes_agui_host.clean_reset(singleton boolean)')
    result = checks.database_containment(c, record)
    assert result['verified'] is False
    failures = result['failures']
    writer = next(f for f in failures if f['reason_code'] == 'UNCONTROLLED_WRITER')
    assert writer['stage'] == 'writer_validation'
    assert writer['uncontrolled_writers'] == ['outsider']
    assert any(f['reason_code'] == 'RESET_MARKER' for f in failures)


def test_http_and_sqlstate_metadata_are_safe(monkeypatch):
    from urllib.error import HTTPError
    failure = HTTPError('https://secret:password@host', 403, 'token payload', {}, None)
    monkeypatch.setattr(db, 'owner_credentials', Mock(side_effect=failure))
    result = checks.database_containment(config(), {})
    assert result['http_status'] == 403
    assert result['stage'] == 'owner_secret_validation'
    assert 'password' not in str(result) and 'payload' not in str(result)
    failure = RuntimeError('postgresql://owner:password@host token payload')
    failure.sqlstate = '42501'
    monkeypatch.setattr(db, 'owner_credentials', Mock(side_effect=failure))
    result = checks.database_containment(config(), {})
    assert result['sqlstate'] == '42501'
    assert 'password' not in str(result) and 'payload' not in str(result)


def test_internal_validation_has_fixed_reason(monkeypatch):
    monkeypatch.setattr(db, 'owner_credentials', lambda c: db.credential('invalid', c['target']))
    result = checks.database_containment(config(), {})
    assert result['reason_code'] == 'OWNER_CREDENTIAL_INVALID'
    assert result['stage'] == 'owner_secret_validation'
    assert result['blockers'] == ['Ambiguous Owner credential']


def test_driver_failure_preserves_other_owner_diagnostics(database, monkeypatch):
    import psycopg
    c, record, admin, _ = database
    admin.execute('CREATE TABLE hermes_agui_runtime.clean_reset(singleton boolean)')
    original = db.verify
    visited = []

    def fail_first(client, config, source, owners, index, pids, failures):
        visited.append(index)
        if index == 0:
            db.STAGE.set('writer_validation')
            raise psycopg.errors.InsufficientPrivilege('password token postgresql://secret payload')
        return original(client, config, source, owners, index, pids, failures)

    monkeypatch.setattr(db, 'verify', fail_first)
    result = checks.database_containment(c, record)
    assert visited == [0, 1]
    assert result['verified'] is False
    external = next(f for f in result['failures'] if f['reason_code'] == 'EXTERNAL_ERROR')
    assert external['sqlstate'] == '42501'
    assert external['stage'] == 'writer_validation'
    assert any(f['reason_code'] == 'RESET_MARKER' for f in result['failures'])
    assert all(secret not in str(result) for secret in ('password', 'token', 'postgresql://', 'payload'))
