"""Read-only observations for maintenance handoff; never run a preparation Job."""
import json
import subprocess
from urllib.parse import urlencode
from urllib.request import Request, urlopen
from scripts.ci.clean_bootstrap import access_token, cloudsql_bindings
from scripts.ci.generation_credentials import gcloud
from scripts.ci.llm_rollout import Cloud, SERVICES, JOBS, require
from scripts.ci.event_queues import QueueControl

DB_BLOCKER = 'Database containment UNKNOWN or unsafe: live read-only validation failed'


def database_error(exc, stage):
    """Project external exceptions to bounded metadata, never their message."""
    import re
    diagnostic = {'stage': stage, 'reason_code': 'EXTERNAL_ERROR',
                  'exception_type': type(exc).__name__, 'blockers': [DB_BLOCKER]}
    status = getattr(exc, 'code', None)
    if type(status) is int and 100 <= status <= 599:
        diagnostic['http_status'] = status
    sqlstate = getattr(exc, 'sqlstate', None)
    if isinstance(sqlstate, str) and re.fullmatch(r'[0-9A-Z]{5}', sqlstate):
        diagnostic['sqlstate'] = sqlstate
    return diagnostic


def database_containment(config, record):
    from scripts.ci.abandon_database import observe, STAGE, ValidationFailure
    token = STAGE.set('database_validation')
    try:
        return observe(config, record)
    except ValidationFailure as exc:
        return {'verified': False, **exc.diagnostic}
    except Exception as exc:  # health: allow BLE001 -- external errors may contain credentials
        return {'verified': False, **database_error(exc, STAGE.get())}
    finally:
        STAGE.reset(token)


def unfinished_updates(config):
    target = config['target']
    endpoint = ('https://run.googleapis.com/v2/projects/' + target['project'] +
                '/locations/' + target['region'] + '/operations')
    pending, token = [], None
    while True:
        url = endpoint + ('?' + urlencode({'pageToken': token}) if token else '')
        with urlopen(Request(url, headers={'Authorization': 'Bearer ' + access_token()}), timeout=30) as response:
            page = json.load(response)
        require(isinstance(page, dict), 'Cloud Run operations inventory unknown')
        pending.extend(item['name'] for item in page.get('operations', []) if item.get('done') is not True)
        token = page.get('nextPageToken')
        if not token:
            return pending


def github_deployments():
    # Conservatively block every nonterminal repository run, including waiting,
    # queued and pending approvals. --paginate covers more than the first 100.
    result = subprocess.run(['gh', 'api', '--paginate', '--slurp',
        'repos/jiangweitaiwan/hermes_agui/actions/runs?per_page=100'],
        capture_output=True, text=True, timeout=120, check=False)
    require(result.returncode == 0, 'GitHub Actions inventory unavailable')
    pages = json.loads(result.stdout)
    require(isinstance(pages, list) and pages, 'GitHub Actions inventory unknown')
    return [str(run['id']) for page in pages for run in page['workflow_runs'] if run['status'] != 'completed']


def cloud_containment(config):
    """Project all live resources to safe metadata before returning diagnostics."""
    target, prep = config['target'], config['preparation']
    cloud = Cloud(target['project'], target['region'], None)
    known_jobs = set(JOBS) | {prep['databaseJob'], prep['hostJob']}
    services, executions, blockers = {}, {}, []
    for kind, known in (('services', set(SERVICES)), ('jobs', known_jobs)):
        resources = cloud.call(kind, 'list')
        require(isinstance(resources, list), 'Cloud Run resource inventory unknown')
        found = {r['metadata']['name']: r for r in resources}
        require(known.issubset(found), 'Required Cloud Run resource missing')
        for name, resource in found.items():
            if target['instance'] in cloudsql_bindings(resource) and name not in known:
                blockers.append('Unknown Cloud SQL consumer: ' + name)
        for name in sorted(known):
            # Describe, rather than list summary, for generation and scaling state.
            current = cloud.call(kind, 'describe', name)
            metadata, status = current.get('metadata', {}), current.get('status', {})
            if str(status.get('observedGeneration')) != str(metadata.get('generation')) or metadata.get('generation') is None:
                blockers.append('Cloud Run update generation unconfirmed: ' + name)
            if kind == 'services':
                annotations = metadata.get('annotations', {})
                stopped = (annotations.get('run.googleapis.com/scalingMode') == 'manual' and
                           str(annotations.get('run.googleapis.com/manualInstanceCount')) == '0')
                services[name] = {'stopped': stopped}
                if not stopped:
                    blockers.append('Application service not stopped: ' + name)
            else:
                runs = cloud.call('jobs', 'executions', 'list', '--job=' + name)
                require(isinstance(runs, list), 'Cloud Run executions inventory unknown')
                pending = [r['metadata']['name'] for r in runs if not any(
                    c.get('type') == 'Completed' and c.get('status') in ('True', 'False')
                    for c in r.get('status', {}).get('conditions', []))]
                executions[name] = {'unfinished': pending}
                if pending:
                    blockers.append('Job running or cancellation incomplete: ' + name)
    queues = QueueControl(target['project'], target['region'], config['queues'], [])
    queue_states = {n: queues.call('describe', n).get('state') for n in config['queues']}
    scheduler_states = {n: gcloud('scheduler', 'jobs', 'describe', n,
        '--location=' + target['region']).get('state') for n in config['schedulers']}
    if any(s != 'PAUSED' for s in queue_states.values()):
        blockers.append('Queue containment unconfirmed')
    if any(s != 'PAUSED' for s in scheduler_states.values()):
        blockers.append('Scheduler containment unconfirmed')
    updates = unfinished_updates(config)
    if updates:
        blockers.append('Cloud Run regional update operations unfinished')
    return {'services': services, 'jobs': executions, 'queues': queue_states,
            'schedulers': scheduler_states, 'unfinished_updates': updates, 'blockers': blockers}


def resource_inventory(config, record):
    operation = record['intent']['operation']
    from scripts.ci.deployment_config import ROLES
    account = config['identity']['prefix'] + '-' + operation + '@' + config['target']['project'] + '.iam.gserviceaccount.com'
    accounts = gcloud('iam', 'service-accounts', 'list', '--filter=email=' + account)
    secrets = gcloud('secrets', 'list', '--filter=labels.hermes-generation=' + operation)
    return {'generation_accounts': [a['email'] for a in accounts],
            'generation_secrets': [s['name'] for s in secrets],
            'generation_roles_expected': ['hg_' + r[7:] + '_' + operation for r in ROLES],
            'generation_roles_recorded': record.get('credential_receipt', {}).get('roles', {}),
            'old_accounts': record.get('old_application_accounts', []),
            'old_credentials': [{k: i[k] for k in ('name', 'version', 'role')} for i in record.get('old_credential_inventory', [])],
            'database_roles_verified': False}
