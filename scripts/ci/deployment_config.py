"""One desired configuration; effective numeric bindings are committed separately."""
import json
import re
from pathlib import Path
from scripts.ci.llm_rollout import require, SERVICES, JOBS, task
from scripts.ci.clean_bootstrap import manifest_digest

ROLES = ('hermes_host', 'hermes_runtime', 'hermes_llm_admin', 'hermes_llm_runtime', 'hermes_llm_reader', 'hermes_llm_host_reader')
SCHEMAS = ('hermes_agui_host', 'hermes_agui_host_migrations', 'hermes_agui_runtime', 'hermes_agui_runtime_migrations')


def parse(value):
    require(isinstance(value, dict), 'Deployment configuration required')
    keys = {'schemaVersion', 'target', 'applications', 'preparation', 'roles', 'journal', 'queues', 'schedulers', 'producers', 'identity', 'resetAllowlist', 'storageEpochPolicy', 'rotationPolicy'}
    require(set(value) == keys and value['schemaVersion'] == 1, 'Unknown deployment configuration contract')
    target = value['target']
    require(set(target) == {'project', 'region', 'instance', 'database'} and target['project'] == 'copilotkit-agui' and target['region'] == 'asia-east1' and target['database'] == 'hermes', 'Deployment target mismatch')
    require(re.fullmatch(r'copilotkit-agui:asia-east1:[a-z][a-z0-9-]+', target['instance']), 'Invalid SQL instance')
    require(set(value['applications']) == set(SERVICES) | set(JOBS), 'Full application inventory required')
    require(set(value['roles']) == set(ROLES), 'Six logical capabilities required')
    for role, binding in value['roles'].items():
        require(set(binding) == {'adoptedLogin', 'secret'} and re.fullmatch(r'[a-z][a-z0-9_]{0,62}', binding['adoptedLogin']) and re.fullmatch(r'[a-zA-Z0-9_-]{1,120}', binding['secret']), 'Invalid role reference')
    require(len({b['secret'] for b in value['roles'].values()}) == 6, 'Distinct logical credential Secret names required')
    used_roles = set()
    for app in value['applications'].values():
        used_roles.update(app['database'].values())
        require(set(app) == {'database', 'secrets'}, 'Invalid application config')
        require(app['database'] and set(app['database'].values()).issubset(ROLES), 'Invalid logical DB binding')
        require(all(k.endswith('_DATABASE_URL') for k in app['database']), 'Invalid DB environment name')
        for binding in app['secrets'].values():
            pinned(binding)
    require(used_roles == set(ROLES), 'Every logical DB role must appear in application inventory')
    prep = value['preparation']
    require(set(prep) == {'databaseJob', 'hostJob', 'account', 'ownerSecrets'}, 'Preparation configuration required')
    require(prep['databaseJob'] != prep['hostJob'] and set(prep['ownerSecrets']) == {'AGUI_HOST_DATABASE_URL', 'AGUI_RUNTIME_DATABASE_URL'}, 'Separate preparation jobs/owner references required')
    for ref in prep['ownerSecrets'].values():
        pinned(ref)
    require(set(value['journal']) == {'bucket', 'prefix'} and value['journal']['prefix'] == 'deployment-journal', 'Fixed deployment journal prefix required')
    require(re.fullmatch(r'[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]', value['journal']['bucket']), 'Invalid journal bucket')
    require(value['resetAllowlist'] == list(SCHEMAS), 'Reset allowlist cannot expand')
    require(value['rotationPolicy'] == 'generation-logins' and value['storageEpochPolicy'] == 'database-epoch-fenced', 'Unsupported isolation/epoch policy')
    identity = value['identity']
    require(set(identity) == {'prefix', 'grants', 'brokerService', 'brokerUrl', 'brokerAccount'} and re.fullmatch(r'[a-z][a-z0-9-]{3,10}', identity['prefix']), 'Generation identity policy required')
    require(re.fullmatch(r'[a-z][a-z0-9-]+', identity['brokerService']) and re.fullmatch(r'https://[a-zA-Z0-9.-]+\.run\.app', identity['brokerUrl']) and identity['brokerAccount'].endswith('@copilotkit-agui.iam.gserviceaccount.com'), 'Independent identity broker required')
    require(isinstance(identity['grants'], list), 'Explicit scoped identity grants required')
    allowed = {'run.services': {'roles/run.invoker'}, 'storage.buckets': {'roles/storage.objectUser'}, 'secrets': {'roles/secretmanager.secretAccessor'}, 'iam.serviceAccounts': {'roles/iam.serviceAccountUser'}}
    for grant in identity['grants']:
        require(set(grant) == {'kind', 'resource', 'role'} and grant['role'] in allowed.get(grant['kind'], set()), 'Unapproved identity grant')
        pattern = r'[a-zA-Z0-9._-]+@copilotkit-agui\.iam\.gserviceaccount\.com' if grant['kind'] == 'iam.serviceAccounts' else r'[a-zA-Z0-9._-]+'
        require(re.fullmatch(pattern, grant['resource']), 'Invalid IAM resource')
        if grant['kind'] == 'iam.serviceAccounts':
            require(grant['resource'] not in {prep['account'], identity['brokerAccount']}, 'Task identity cannot be a preparation/broker identity')
    require(all(re.fullmatch(r'[a-zA-Z0-9_-]{1,100}', n) for n in value['queues'] + value['schedulers']), 'Invalid queue/scheduler name')
    require(prep['account'].endswith('@copilotkit-agui.iam.gserviceaccount.com'), 'Preparation account target mismatch')
    require(len(set(value['queues'])) == 2 and len(set(value['schedulers'])) == 3, 'Complete queue/scheduler inventory required')
    owner_secrets = {b['name'] for b in prep['ownerSecrets'].values()}
    app_secrets = {b['name'] for a in value['applications'].values() for b in a['secrets'].values()}
    grant_secrets = {g['resource'] for g in identity['grants'] if g['kind'] == 'secrets'}
    require(not owner_secrets & (app_secrets | grant_secrets | {b['secret'] for b in value['roles'].values()}), 'Owner Secret cannot be an application credential')
    require(value['producers'] == sorted(value['applications']), 'Every managed producer must be enumerated')
    return value


def pinned(binding):
    require(isinstance(binding, dict) and set(binding) == {'name', 'version'}, 'Secret reference required')
    require(re.fullmatch(r'[a-zA-Z0-9_-]+', binding['name']) and re.fullmatch(r'[1-9][0-9]*', str(binding['version'])), 'Numeric Secret version required')


def load(env):
    raw = env.get('DEPLOYMENT_CONFIG')
    require(raw, 'DEPLOYMENT_CONFIG is required; see unified deployment guide')
    value = parse(json.loads(raw) if raw.lstrip().startswith('{') else json.loads(Path(raw).read_text(encoding="utf-8-sig")))
    # No silent precedence over an old manually maintained deployment source.
    for old in ('CLEAN_APPLICATION_BINDINGS', 'CLEAN_SQL_INSTANCE', 'CLEAN_BOOTSTRAP_CONFIG'):
        require(not env.get(old), 'Remove obsolete deployment input: ' + old)
    expected = {'GCP_PROJECT_ID': value['target']['project'], 'GCP_BUILD_REGION': value['target']['region'],
                'GCP_DATABASE_JOB': value['preparation']['databaseJob'], 'GCP_HOST_MIGRATION_JOB': value['preparation']['hostJob'],
                'CLEAN_JOURNAL_BUCKET': value['journal']['bucket']}
    for key, desired in expected.items():
        require(not env.get(key) or env[key] == desired, 'Conflicting configuration: ' + key)
        env[key] = desired
    for key, desired in (('GCP_SCHEDULER_JOBS', value['schedulers']), ('GCP_CLOUD_TASK_QUEUES', value['queues'])):
        require(not env.get(key) or json.loads(env[key]) == desired, 'Conflicting configuration: ' + key)
        env[key] = json.dumps(desired)
    # Internal compatibility adapter; not an operator-maintained second source.
    env['CLEAN_SQL_INSTANCE'] = value['target']['instance']
    return value


def verify_templates(config, resources, active=None):
    """Adoption is read-only and validates every pinned DB/non-DB reference."""
    for name, desired in config['applications'].items():
        spec = task(resources[name], name in JOBS)
        entries = {e['name']: e for e in spec['containers'][0].get('env', [])}
        require({k for k in entries if k.endswith('_DATABASE_URL')} == set(desired['database']), 'Database inventory drift: ' + name)
        for key in desired['database']:
            ref = entries[key].get('valueFrom', {}).get('secretKeyRef', {})
            pinned({'name': ref.get('name', ''), 'version': str(ref.get('key', ''))})
            if active:
                require(active['bindings'][name]['secrets'][key] == {'name': ref['name'], 'version': str(ref['key'])}, 'Active credential drift: ' + name)
        for key, ref in desired['secrets'].items():
            actual = entries.get(key, {}).get('valueFrom', {}).get('secretKeyRef', {})
            require(actual == {'name': ref['name'], 'key': str(ref['version'])}, 'Non-DB Secret drift: ' + name)
        actual_secrets = {k for k, e in entries.items() if 'secretKeyRef' in e.get('valueFrom', {})}
        require(actual_secrets == set(desired['database']) | set(desired['secrets']), 'Incomplete sensitive Secret inventory: ' + name)
        if active:
            require(spec['serviceAccountName'] == active['bindings'][name]['service_account'], 'Active identity drift: ' + name)
    prep = config['preparation']
    for name in (prep['databaseJob'], prep['hostJob']):
        spec = task(resources[name], True)
        require(spec['serviceAccountName'] == prep['account'], 'Preparation identity drift')
        env = {e['name']: e for e in spec['containers'][0].get('env', [])}
        for key, ref in prep['ownerSecrets'].items():
            if name == prep['hostJob'] and key != 'AGUI_HOST_DATABASE_URL':
                continue
            require(env.get(key, {}).get('valueFrom', {}).get('secretKeyRef') == {'name': ref['name'], 'key': str(ref['version'])}, 'Owner Secret drift')


def effective(config, generation, versions):
    account = f"{config['identity']['prefix']}-{generation}@{config['target']['project']}.iam.gserviceaccount.com"
    return {name: {'service_account': account, 'secrets': {key: versions[role] for key, role in app['database'].items()}}
            for name, app in config['applications'].items()}


def broker_policy(config, caller):
    return {'project': config['target']['project'], 'region': config['target']['region'],
            'instance': config['target']['instance'].split(':')[-1], 'queues': config['queues'],
            'prefix': config['identity']['prefix'], 'audience': config['identity']['brokerUrl'], 'caller': caller}
