"""Live read-only containment over the pinned Owner credentials and SQL proxy."""
from contextlib import contextmanager, ExitStack
from contextvars import ContextVar
import base64
from pathlib import Path
import re
import subprocess
import tempfile
import time
from urllib.parse import urlsplit, parse_qsl, unquote

from scripts.ci.clean_bootstrap import access_token
from scripts.ci.llm_rollout import Blocked


STAGE = ContextVar("abandon_database_stage", default="database_validation")
REASONS = {
    'Ambiguous Owner credential': 'OWNER_CREDENTIAL_INVALID',
    'Owner database target mismatch': 'OWNER_TARGET_MISMATCH',
    'Owner authentication missing': 'OWNER_AUTH_MISSING',
    'Distinct database owners required': 'OWNER_IDENTITY_DUPLICATE',
    'SQL proxy unavailable': 'PROXY_UNAVAILABLE',
    'Live database identity mismatch': 'DATABASE_IDENTITY_MISMATCH',
    'Schema owner mismatch': 'SCHEMA_OWNER_MISMATCH',
    'Owner CREATE privilege missing': 'OWNER_CREATE_MISSING',
    'Complete session visibility required': 'SESSION_VISIBILITY_REQUIRED',
    'Invalid source generation': 'SOURCE_GENERATION_INVALID',
    'Source generation receipt mismatch': 'GENERATION_RECEIPT_MISMATCH',
    'Old application roles not isolated': 'OLD_ROLE_NOT_ISOLATED',
    'Owner/application identity overlap': 'OWNER_ROLE_OVERLAP',
    'Uncontrolled database writer or role membership': 'UNCONTROLLED_WRITER',
    'Application session or unfinished transaction': 'ACTIVE_SESSION',
    'Prepared transaction exists': 'PREPARED_TRANSACTION',
    'Preparation or application advisory lock exists': 'ADVISORY_LOCK',
    'Reset marker exists': 'RESET_MARKER',
    'Incompatible deployment epoch': 'DEPLOYMENT_EPOCH',
    'Unexpected database connection route': 'CONNECTION_ROUTE_MISMATCH',
    'Owner database OID mismatch': 'DATABASE_OID_MISMATCH',
}


class ValidationFailure(Blocked):
    """Only reviewed, fixed validation reasons may enter the report."""

    def __init__(self, reason):
        self.diagnostic = {"stage": STAGE.get(), "reason_code": REASONS[reason], "blockers": [reason]}
        super().__init__(reason)


def require(condition, reason):
    if not condition:
        raise ValidationFailure(reason)


# Membership closure deliberately ignores INHERIT/SET options: either path is
# sufficient to make an alias unsafe, including privileges reachable via SET ROLE.
WRITERS = """
WITH RECURSIVE reach(login, role) AS (
 SELECT oid, oid FROM pg_roles WHERE rolcanlogin
 UNION SELECT r.login, m.roleid FROM reach r JOIN pg_auth_members m ON m.member=r.role
)
SELECT DISTINCT p.rolname FROM reach r
JOIN pg_roles p ON p.oid=r.login JOIN pg_roles c ON c.oid=r.role
WHERE NOT (p.rolname=ANY(%s)) AND (
 c.rolsuper OR c.rolcreaterole OR c.rolcreatedb OR c.rolbypassrls
 OR c.rolname=ANY(%s)
 OR has_database_privilege(c.oid,current_database(),'CREATE')
 OR EXISTS (SELECT 1 FROM pg_namespace n WHERE n.nspname=ANY(%s) AND
   (n.nspowner=c.oid OR has_schema_privilege(c.oid,n.oid,'CREATE')))
 OR EXISTS (SELECT 1 FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
   WHERE n.nspname=ANY(%s) AND CASE WHEN t.relkind IN ('r','p','v','m','f') THEN
   (t.relowner=c.oid OR has_table_privilege(c.oid,t.oid,'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER')
    OR has_any_column_privilege(c.oid,t.oid,'INSERT,UPDATE,REFERENCES')) ELSE false END)
 OR EXISTS (SELECT 1 FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
   WHERE n.nspname=ANY(%s) AND CASE WHEN t.relkind='S' THEN
   (t.relowner=c.oid OR has_sequence_privilege(c.oid,t.oid,'USAGE,UPDATE')) ELSE false END)
 OR EXISTS (SELECT 1 FROM pg_proc f JOIN pg_namespace n ON n.oid=f.pronamespace
   WHERE n.nspname !~ '^pg_' AND n.nspname<>'information_schema' AND f.prosecdef AND has_function_privilege(c.oid,f.oid,'EXECUTE'))
)
"""


def credential(value, target):
    url = urlsplit(value.replace('@/', '@localhost/'))
    pairs = parse_qsl(url.query, keep_blank_values=True)
    options = dict(pairs)
    allowed = {'host', 'port', 'sslmode', 'sslrootcert', 'sslcert', 'sslkey',
               'connect_timeout', 'application_name', 'options', 'client_encoding'}
    require(url.scheme in {'postgres', 'postgresql'} and len(options) == len(pairs)
            and set(options) <= allowed, 'Ambiguous Owner credential')
    require(options.get('host') == '/cloudsql/' + target['instance']
            and unquote(url.path[1:]) == target['database'], 'Owner database target mismatch')
    require(url.username and url.password, 'Owner authentication missing')
    return {'user': unquote(url.username), 'password': unquote(url.password),
            'dbname': target['database']}


def owner_credentials(config):
    import json
    from urllib.request import Request, urlopen
    result = []
    for key in ('AGUI_HOST_DATABASE_URL', 'AGUI_RUNTIME_DATABASE_URL'):
        ref = config['preparation']['ownerSecrets'][key]
        resource = ('https://secretmanager.googleapis.com/v1/projects/' + config['target']['project']
                    + '/secrets/' + ref['name'] + '/versions/' + str(ref['version']) + ':access')
        with urlopen(Request(resource, headers={'Authorization': 'Bearer ' + access_token()}), timeout=30) as response:
            value = base64.b64decode(json.load(response)['payload']['data'], validate=True).decode()
        result.append(credential(value, config['target']))
    require(result[0]['user'] != result[1]['user'], 'Distinct database owners required')
    return result


@contextmanager
def proxy(instance):
    # A private short socket path prevents using an unrelated operator proxy.
    with tempfile.TemporaryDirectory(prefix='hdb-') as directory:
        process = subprocess.Popen(['cloud-sql-proxy', '--gcloud-auth', '--quiet',
            '--unix-socket=' + directory, instance], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        try:
            socket = Path(directory) / instance / '.s.PGSQL.5432'
            deadline = time.monotonic() + 30
            while not socket.exists():
                require(process.poll() is None and time.monotonic() < deadline, 'SQL proxy unavailable')
                time.sleep(.1)
            yield str(socket.parent)
        finally:
            process.terminate()
            try:
                process.wait(timeout=5)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=5)


def verify(client, config, record, owners, index, observer_pids, failures):
    def check(condition, reason):
        if not condition:
            failures.append(ValidationFailure(reason).diagnostic)

    STAGE.set("identity_validation")
    from scripts.ci.deployment_config import ROLES, SCHEMAS
    target = config['target']
    row = client.execute("SELECT current_database(),current_user,(SELECT oid FROM pg_database WHERE datname=current_database())").fetchone()
    require(row[0] == target['database'] and row[1] == owners[index], 'Live database identity mismatch')
    schemas = list(SCHEMAS) + ['hermes_deployment']
    STAGE.set("owner_validation")
    owned = client.execute('SELECT nspname FROM pg_namespace WHERE nspname=ANY(%s) AND nspowner<>(SELECT oid FROM pg_roles WHERE rolname=current_user)',
                           (list(SCHEMAS[index * 2:index * 2 + 2]),)).fetchall()
    require(not owned, 'Schema owner mismatch')
    require(client.execute("SELECT has_database_privilege(current_user,current_database(),'CREATE')").fetchone()[0], 'Owner CREATE privilege missing')
    require(client.execute("SELECT pg_has_role(current_user,'pg_read_all_stats','USAGE') OR (SELECT rolsuper FROM pg_roles WHERE rolname=current_user)").fetchone()[0], 'Complete session visibility required')
    STAGE.set("generation_validation")
    operation = record['intent']['operation']
    require(re.fullmatch(r'[0-9]{1,20}', operation), 'Invalid source generation')
    old = set(ROLES) | {b['adoptedLogin'] for b in config['roles'].values()}
    old.update(i['role'] for i in record['old_credential_inventory'])
    generation = {r: 'hg_' + r[7:] + '_' + operation for r in ROLES}
    receipt = record.get('credential_receipt')
    require(not receipt or receipt.get('roles') == generation, 'Source generation receipt mismatch')
    old.update(generation.values())
    # Existing historical clean roles are also retired, even if omitted by a receipt.
    old.update(r[0] for r in client.execute('SELECT rolname FROM pg_roles WHERE rolname=ANY(%s)', ([r + '_clean' for r in ROLES],)).fetchall())
    rows = client.execute('SELECT rolname,rolcanlogin,rolsuper,rolcreaterole,rolcreatedb,rolbypassrls FROM pg_roles WHERE rolname=ANY(%s)', (sorted(old),)).fetchall()
    check(len(rows) == len(old) and all(not any(r[1:]) for r in rows), 'Old application roles not isolated')
    STAGE.set("system_role_validation")
    # Only exact built-in Cloud SQL identities and the two pinned, authenticated
    # schema owners are trusted. Never exempt arbitrary superusers or members.
    system = client.execute("""SELECT p.rolname FROM pg_roles p
        WHERE p.rolname=ANY(%s) AND ((p.rolname IN ('postgres','cloudsqladmin','cloudsqlreplica') AND p.rolsuper) OR
          (p.rolname='postgres' AND EXISTS(SELECT 1 FROM pg_roles a
            WHERE a.rolname='cloudsqlsuperuser' AND pg_has_role(p.oid,a.oid,'MEMBER'))) OR
          (p.rolname='cloudsqlreplica' AND p.rolreplication) OR
          (p.rolname IN ('cloudsqlagent','cloudsqlimportexport','cloudsqlsuperuser')
            AND p.rolcanlogin AND NOT p.rolsuper AND p.rolcreaterole
            AND p.rolcreatedb AND NOT p.rolbypassrls))""",
        (['postgres', 'cloudsqladmin', 'cloudsqlagent', 'cloudsqlreplica',
          'cloudsqlimportexport', 'cloudsqlsuperuser'],)).fetchall()
    trusted = owners + [r[0] for r in system]
    require(not set(owners) & old, 'Owner/application identity overlap')
    STAGE.set('writer_validation')
    writers = client.execute(WRITERS, (trusted, sorted(old), schemas, schemas, schemas)).fetchall()
    check(not writers, 'Uncontrolled database writer or role membership')
    if writers:
        failures[-1]['uncontrolled_writers'] = sorted(r[0] for r in writers)
    STAGE.set("session_validation")
    check(not client.execute("SELECT 1 FROM pg_stat_activity WHERE NOT(pid=ANY(%s)) AND backend_type='client backend' AND (usename=ANY(%s) OR (datname=current_database() AND NOT(usename=ANY(%s))) OR (usename=ANY(%s) AND xact_start IS NOT NULL))", (observer_pids, sorted(old), trusted, trusted)).fetchall(), 'Application session or unfinished transaction')
    STAGE.set('prepared_transaction_validation')
    check(not client.execute('SELECT 1 FROM pg_prepared_xacts').fetchall(), 'Prepared transaction exists')
    STAGE.set("lock_validation")
    check(not client.execute("SELECT 1 FROM pg_locks WHERE locktype='advisory' AND database=(SELECT oid FROM pg_database WHERE datname=current_database())").fetchall(), 'Preparation or application advisory lock exists')
    STAGE.set("marker_validation")
    # No destructive attempt is compatible with this pre-reset abandonment.
    for schema in SCHEMAS[index * 2:index * 2 + 2]:
        for table in ('clean_reset', 'deployment_epoch'):
            name = schema + '.' + table
            if client.execute('SELECT to_regclass(%s)', (name,)).fetchone()[0]:
                if table == 'clean_reset':
                    check(False, 'Reset marker exists')
                    continue
                from psycopg import sql
                rows = client.execute(sql.SQL('SELECT epoch,operation FROM {}.deployment_epoch WHERE singleton').format(sql.Identifier(schema))).fetchall()
                check(len(rows) == 1 and rows[0] == (None, None), 'Incompatible deployment epoch')
    return row[2]


def observe(config, record):
    import psycopg
    STAGE.set("owner_secret_validation")
    credentials = owner_credentials(config)
    owners = [c['user'] for c in credentials]
    STAGE.set('proxy_connection')
    with proxy(config['target']['instance']) as host, ExitStack() as stack:
        # Both authenticated owner connections remain in read-only transactions.
        STAGE.set("database_connection")
        clients = [stack.enter_context(psycopg.connect(**c, host=host, port=5432,
                   connect_timeout=10, options='-c default_transaction_read_only=on -c statement_timeout=15000 -c lock_timeout=3000')) for c in credentials]
        require(all(c.info.host == host and not c.info.hostaddr for c in clients), 'Unexpected database connection route')
        pids = [c.execute("SELECT pg_backend_pid()").fetchone()[0] for c in clients]
        failures, identities = [], []
        for i, c in enumerate(clients):
            try:
                identities.append(verify(c, config, record, owners, i, pids, failures))
            except ValidationFailure as exc:
                failures.append(exc.diagnostic)
            except Exception as exc:  # health: allow BLE001 -- redact external driver failures
                from scripts.ci.abandon_checks import database_error
                failures.append(database_error(exc, STAGE.get()))
        STAGE.set('database_identity_comparison')
        if len(identities) == 2 and identities[0] != identities[1]:
            failures.append(ValidationFailure('Owner database OID mismatch').diagnostic)
        if failures:
            return {'verified': False, 'failures': failures,
                    'blockers': list(dict.fromkeys(b for f in failures for b in f['blockers']))}
        STAGE.set('connection_cleanup')
    return {'verified': True, 'blockers': []}
