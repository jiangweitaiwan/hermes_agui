"""Non-secret generation orchestration. Secret payloads remain in Preparation Jobs."""
from copy import deepcopy
from datetime import datetime, UTC
from urllib.error import HTTPError
import json
import os
import re
import subprocess
from scripts.ci.clean_bootstrap import Journal, access_token, manifest_digest
from scripts.ci.deployment_config import ROLES, effective, broker_policy
from scripts.ci.llm_rollout import require, task, JOBS, config_hash, config_value
from scripts.ci.llm_rollout import Blocked


def require_correction_history_safe(record, label):
    prefix = 'Old credential correction: ' + label + ': '
    safe = {'GENERATION_INTENT', 'INTENT', 'RECOVERY_INTENT', 'MAINTENANCE_INTENT',
            'CREDENTIAL_RESOURCES_INTENT', 'CREDENTIAL_RESOURCES_READY',
            'RECOVERY_REQUIRED', 'FAILED_SAFE'}
    history = record.get('phase_history')
    require(isinstance(history, list) and history, prefix + 'phase_history missing or empty')
    require(record.get('phase') in safe, prefix + 'unsafe current phase: ' + str(record.get('phase')))
    ready = False
    intents = []
    for entry in history:
        phase = entry.get('phase')
        if phase in {'isolate-intent', 'seal-intent'}:
            # Legacy containment recorded intent before accessing credential_envs.
            # Those envs come from bindings(), after CREDENTIALS_PREPARED. Restrict
            # the exception to intents preceding even the first resources-ready.
            require(not ready, prefix + 'containment intent after credential resources ready: ' + phase)
            intents.append(phase.removesuffix('-intent'))
        else:
            require(phase in safe, prefix + 'unsafe historical phase: ' + str(phase))
        ready = ready or phase == 'CREDENTIAL_RESOURCES_READY'
    require(ready, prefix + 'CREDENTIAL_RESOURCES_READY history missing')
    operations = record.get('database_operations')
    require(isinstance(operations, list), prefix + 'database_operations missing or invalid')
    for op in operations:
        require(op.get('operation') in {'isolate', 'seal'} and op.get('status') == 'STARTED',
                prefix + 'completed, destructive or unknown database operation: '
                + str(op.get('operation')) + ' status=' + str(op.get('status')))
    require([op['operation'] for op in operations] == intents,
            prefix + 'database operations do not match early containment intents')
    for field in ('credential_receipt', 'credential_binding_inventory', 'old_credential_bindings'):
        require(field not in record, prefix + field + ' already recorded')
    for field in ('reset_commits', 'attempted_candidates', 'execution_cancel_unconfirmed'):
        require(not record.get(field), prefix + field + ' already recorded')


def gcloud(*args):
    result = subprocess.run(
        [
            'gcloud', *args,
            '--project=copilotkit-agui',
            '--quiet',
            '--format=json'
        ],
        capture_output=True,
        text=True,
        timeout=120,
        check=False
    )

    if result.returncode != 0:
        stderr = result.stderr or ''

        if 'PERMISSION_DENIED' in stderr or '403' in stderr:
            category = 'IAM_PERMISSION_DENIED'
        elif 'NOT_FOUND' in stderr or '404' in stderr:
            category = 'RESOURCE_NOT_FOUND'
        elif 'INVALID_ARGUMENT' in stderr or '400' in stderr:
            category = 'INVALID_ARGUMENT'
        elif 'FAILED_PRECONDITION' in stderr:
            category = 'FAILED_PRECONDITION'
        else:
            category = 'GCLOUD_COMMAND_FAILED'

        raise Blocked(
            f"Generation resource operation failed: "
            f"{' '.join(args[:3])}; "
            f"category={category}; "
            f"exit_code={result.returncode}"
        )

    return json.loads(result.stdout or '{}')

import time

def wait_for_generation_account(account, attempts=6, delay=3):
    for attempt in range(attempts):
        result = subprocess.run(
            [
                'gcloud', 'iam', 'service-accounts',
                'describe', account,
                '--project=copilotkit-agui',
                '--format=json',
                '--quiet'
            ],
            capture_output=True,
            text=True,
            timeout=30,
            check=False
        )

        if result.returncode == 0:
            resource = json.loads(result.stdout)
            require(
                resource.get('email') == account,
                'Generation identity read-back mismatch'
            )
            return resource

        stderr = result.stderr.lower()

        if 'permission_denied' in stderr or 'permission denied' in stderr:
            require(False, 'Generation identity read permission denied')

        if 'not_found' not in stderr and 'not found' not in stderr:
            require(False, 'Generation identity describe failed')

        if attempt < attempts - 1:
            time.sleep(delay)

    require(False, 'Generation identity not visible after retries')


def preparation_hash(resource):
    return config_hash(resource, True)


def runtime_config_path(resource, job=True):
    if job:
        return '/etc/hermes/runtime.json'
    env = {e['name']: e for e in task(resource)['containers'][0].get('env', [])}
    path = env.get('AGUI_BOTS_CONFIG', {}).get('value', '/etc/hermes/runtime.json')
    require(isinstance(path, str) and path.startswith('/'), 'Runtime Config file path must be absolute')
    return path


def runtime_volume(resource, job=True):
    """Find the file through its mount, ignoring unattached Secret volumes."""
    spec = task(resource, job)
    matches = []
    for mount in spec['containers'][0].get('volumeMounts', []):
        for volume in spec.get('volumes', []):
            if volume['name'] != mount['name']:
                continue
            for item in volume.get('secret', {}).get('items', []):
                if mount['mountPath'].rstrip('/') + '/' + item['path'] == runtime_config_path(resource, job):
                    matches.append((volume['secret'], item))
    require(len(matches) == 1, 'Runtime Config requires one unambiguous mounted Secret source')
    return matches[0]


def runtime_delta(resource, ref, job=True):
    expected = deepcopy(resource)
    secret, item = runtime_volume(expected, job)
    require(secret['secretName'] == ref['name'], 'Runtime Config Secret source mismatch')
    require(re.fullmatch(r'[1-9][0-9]*', str(ref['version'])), 'Pinned Runtime Config version required')
    item['key'] = str(ref['version'])
    return expected


def select_runtime_config(r):
    secret, item = runtime_volume(r.old[r.database_job])
    ref = r.result.get('runtime_config')
    if ref is None:
        recovering = getattr(r, 'recovering', False) is True
        require(not recovering or r.intent['operation'] == '46551794400',
                'Legacy Recovery requires explicit Runtime Config version authorization')
        requested = '8' if recovering else 'latest'
        if recovering:
            require(str(item['key']) == '1', 'Authorized Runtime Config correction requires version 1')
        version = gcloud('secrets', 'versions', 'describe', requested, '--secret=' + secret['secretName'])
        prefix = '/secrets/' + secret['secretName'] + '/versions/'
        name = version.get('name', '')
        require(version.get('state') == 'ENABLED' and prefix in name, 'Runtime Config version unavailable')
        number = name.split(prefix)[-1]
        require(re.fullmatch(r'[1-9][0-9]*', number) and (not recovering or number == '8'),
                'Runtime Config numeric version mismatch')
        ref = {'name': secret['secretName'], 'version': number}
        r.result['runtime_config'] = ref
        if recovering:
            r.result['runtime_config_correction'] = {'operation': '46551794400', 'oldVersion': '1', 'newVersion': '8',
                'reason': 'Explicitly authorized schema-compatible Runtime Config correction'}
        r.save()
    require(isinstance(ref, dict) and set(ref) == {'name', 'version'}, 'Invalid Runtime Config Journal pin')
    runtime_delta(r.old[r.database_job], ref)
    return ref


def sync_runtime_config(r):
    ref = select_runtime_config(r)
    Generation(r).update_preparation(['--update-secrets=/etc/hermes/runtime.json=' + ref['name'] + ':' + ref['version']])
    if r.recovering:
        # The successor was derived from an authenticated baseline and CAS saved.
        r.recovery_record = deepcopy(r.result)


def preparation_delta(resource, options):
    config_value(resource, True)
    expected = deepcopy(resource)
    container = task(expected, True)['containers'][0]
    env = {e['name']: e for e in container.get('env', [])}
    for option in options:
        if option.startswith('--update-secrets='):
            for item in option.split('=', 1)[1].split(','):
                key, ref = item.split('=', 1)
                secret, version = ref.split(':')
                if key == '/etc/hermes/runtime.json':
                    expected = runtime_delta(expected, {'name': secret, 'version': version})
                    container = task(expected, True)['containers'][0]
                else:
                    env[key] = {'name': key, 'valueFrom': {'secretKeyRef': {'name': secret, 'key': version}}}
        elif option.startswith('--remove-secrets='):
            for key in option.split('=', 1)[1].split(','):
                env.pop(key, None)
        elif option.startswith('--update-env-vars=^|^'):
            for item in option.split('^|^', 1)[1].split('|'):
                key, value = item.split('=', 1)
                env[key] = {'name': key, 'value': value}
        else:
            require(False, 'Unreviewed preparation template delta')
    container['env'] = list(env.values())
    return expected


def preparation_differences(expected, current, path='spec'):
    """Report structural paths and categories only, never API values or map keys."""
    fields = {'template', 'spec', 'metadata', 'labels', 'annotations', 'containers',
              'env', 'name', 'value', 'valueFrom', 'secretKeyRef', 'key', 'image',
              'command', 'args', 'resources', 'limits', 'cpu', 'memory',
              'serviceAccountName', 'timeoutSeconds', 'maxRetries', 'taskCount',
              'parallelism', 'volumes', 'volumeMounts', 'cloudSqlInstance',
              'vpcAccess', 'networkInterfaces', 'network', 'subnetwork', 'egress',
              'executionEnvironment'}
    if type(expected) is not type(current):
        return [{'path': path, 'type': 'type_changed'}]
    if isinstance(expected, dict):
        differences = []
        for index, key in enumerate(sorted(expected.keys() | current.keys())):
            child = path + '.' + (key if key in fields else '<field-' + str(index) + '>')
            if key not in expected or key not in current:
                differences.append({'path': child, 'type': 'added' if key in current else 'removed'})
            else:
                differences.extend(preparation_differences(expected[key], current[key], child))
        return differences
    if isinstance(expected, list):
        differences = []
        if len(expected) != len(current):
            differences.append({'path': path, 'type': 'length_changed'})
        for index, (left, right) in enumerate(zip(expected, current)):
            differences.extend(preparation_differences(left, right, path + '[' + str(index) + ']'))
        return differences
    return [] if expected == current else [{'path': path, 'type': 'value_changed'}]


def preparation_resource_differences(expected, current):
    return preparation_differences(config_value(expected, True, include_image=True),
                                   config_value(current, True, include_image=True))


class Generation:
    def __init__(self, rollout):
        self.rollout = rollout
        self.config = rollout.deployment_config
        self.operation = rollout.intent['operation']
        require(re.fullmatch(r'[0-9]{1,20}', self.operation), 'Generation run ID invalid')
        self.generation = self.operation
        self.versions = {r: {'name': self.config['roles'][r]['secret'] + '-g' + self.generation} for r in ROLES}
        self.account = effective(self.config, self.generation, self.versions)['hermes-host']['service_account']
        require(len(self.account.split('@')[0]) <= 30, 'Generation service account ID exceeds GCP limit')
        self.receipt = Journal(self.config['journal']['bucket'], self.operation, access_token)
        self.receipt.name = 'deployment-journal/credentials/' + self.operation + '.json'

    def prepare(self):
        r = self.rollout
        config = self.config
        if r.recovering is True and self.resume_credentials():
            return
        from scripts.ci.legacy_host_grant import effective_grants, HOST
        grants = effective_grants(r)
        require(not any(g['kind'] == 'iam.serviceAccounts' and g['resource'] == HOST for g in grants),
                'Legacy Application SA cannot be a Task Identity')
        self.correct_old_version()
        self.verify_broker()
        r.phase('CREDENTIAL_RESOURCES_INTENT')
        # A deterministic generation is create-only. Recovery may adopt only a journaled generation.
        accounts = gcloud('iam', 'service-accounts', 'list', '--filter=email=' + self.account)
        if not accounts:
            gcloud('iam', 'service-accounts', 'create', self.account.split('@')[0], '--display-name=Hermes generation ' + self.operation)
        else:
            require(r.recovering and len(accounts) == 1 and accounts[0].get('displayName') == 'Hermes generation ' + self.operation, 'Generation identity collision')
        wait_for_generation_account(self.account)
        for member, role in ((os.environ['GCP_DEPLOY_SERVICE_ACCOUNT'], 'roles/iam.serviceAccountUser'),
                             (os.environ['GCP_DEPLOY_SERVICE_ACCOUNT'], 'roles/iam.serviceAccountTokenCreator')):
            gcloud('iam', 'service-accounts', 'add-iam-policy-binding', self.account, '--member=serviceAccount:' + member, '--role=' + role)
        for binding in self.versions.values():
            found = gcloud('secrets', 'list', '--filter=name:/' + binding['name'])
            exact = [v for v in found if v.get('name', '').split('/')[-1] == binding['name']]
            if not exact:
                gcloud('secrets', 'create', binding['name'], '--replication-policy=automatic', '--labels=hermes-generation=' + self.operation)
            else:
                require(r.recovering and len(exact) == 1 and exact[0].get('labels', {}).get('hermes-generation') == self.operation, 'Generation Secret collision')
            gcloud('secrets', 'describe', binding['name'])
            for account, role in ((config['preparation']['account'], 'roles/secretmanager.secretAccessor'),
                                  (config['preparation']['account'], 'roles/secretmanager.secretVersionAdder'),
                                  (self.account, 'roles/secretmanager.secretAccessor')):
                gcloud('secrets', 'add-iam-policy-binding', binding['name'], '--member=serviceAccount:' + account, '--role=' + role)
            # Test actual access, including inherited IAM; impersonation failure never passes.
            for old in r.result['old_application_accounts']:
                r.secret_denied(old, {'name': binding['name'], 'version': 'latest'})
        non_db = {b['name'] for app in config['applications'].values() for b in app['secrets'].values()}
        grants.extend({'kind': 'secrets', 'resource': name, 'role': 'roles/secretmanager.secretAccessor'} for name in sorted(non_db))
        for grant in grants:
            commands = {
                'run.services': ('run', 'services'),
                'storage.buckets': ('storage', 'buckets'),
                'secrets': ('secrets',),
                'iam.serviceAccounts': ('iam', 'service-accounts')
            }

            resource = (
                'gs://' if grant['kind'] == 'storage.buckets' else ''
            ) + grant['resource']

            extra = []

            if grant['kind'] == 'run.services':
                extra.append(
                    '--region=' + config['target']['region']
                )

            if grant['kind'] == 'storage.buckets':
                extra.append('--condition=None')

            gcloud(
                *commands[grant['kind']],
                'add-iam-policy-binding',
                resource,
                '--member=serviceAccount:' + self.account,
                '--role=' + grant['role'],
                *extra
            )
        self.broker_grant()
        r.phase('CREDENTIAL_RESOURCES_READY')
        self.mount_old()
        settings = {'operation': self.operation, 'project': config['target']['project'], 'instance': config['target']['instance'],
                    'bucket': self.receipt.bucket, 'object': self.receipt.name, 'secrets': {role: b['name'] for role, b in self.versions.items()},
                    'old': r.result['old_credential_inventory'], 'configHash': manifest_digest(config)}
        r.execute(r.database_job, '--args=--import,tsx,server/storage/deployment-credentials.ts',
                  '--update-env-vars=^|^DEPLOYMENT_CREDENTIAL_REQUEST=' + json.dumps(settings, separators=(',', ':')))
        receipt = self.receipt.read()
        require(receipt['operation'] == self.operation and receipt['configHash'] == manifest_digest(config), 'Credential receipt intent mismatch')
        require(set(receipt['versions']) == set(ROLES), 'Incomplete credential receipt')
        for role in ROLES:
            ref = receipt['versions'][role]
            require(ref['name'] == self.versions[role]['name'] and re.fullmatch(r'[1-9][0-9]*', str(ref['version'])), 'Credential receipt binding mismatch')
        self.versions = receipt['versions']
        r.result['credential_receipt'] = receipt
        bindings = effective(config, self.generation, self.versions)
        os.environ['CLEAN_APPLICATION_BINDINGS'] = json.dumps(bindings)
        self.mount_new(receipt, bindings)
        r.phase('CREDENTIALS_PREPARED')

    def resume_credentials(self):
        r = self.rollout
        try:
            receipt = self.receipt.read()
        except HTTPError as error:
            require(error.code == 404 and not r.result.get('credential_receipt'),
                    'Recovery credential receipt unavailable')
            return False
        # A partial receipt remains owned by deployment-credentials.ts, whose
        # per-role intents reconcile an interrupted Secret version creation.
        if set(receipt.get('versions', {})) != set(ROLES) or set(receipt.get('roles', {})) != set(ROLES):
            require(not r.result.get('credential_receipt'), 'Recovery committed receipt incomplete')
            return False
        self.correct_old_version()  # Existing receipts close the override window.
        self.verify_broker()
        receipt = verified_receipt(self)
        from scripts.ci.legacy_host_grant import effective_grants, verify_host_binding_absent
        # Authenticate the external receipt before deriving the subtractive grant view.
        r.result['credential_receipt'] = receipt
        effective_grants(r)
        verify_host_binding_absent(self, gcloud)
        inventory = r.result.get('old_credential_inventory')
        require(isinstance(inventory, list) and inventory, 'Recovery old credential inventory missing')
        r.save()
        self.update_preparation(['--update-secrets=' + ','.join(i['env'] + '=' + i['name'] + ':' + str(i['version']) for i in inventory)])
        bindings = effective(self.config, self.generation, self.versions)
        os.environ['CLEAN_APPLICATION_BINDINGS'] = json.dumps(bindings)
        self.mount_new(receipt, bindings)
        r.phase('CREDENTIALS_PREPARED')
        return True

    def verify_broker(self):
        r = self.rollout
        identity = self.config['identity']

        service = (
            '//run.googleapis.com/projects/copilotkit-agui/'
            'locations/asia-east1/services/'
            + identity['brokerService']
        )

        account = (
            '//iam.googleapis.com/projects/copilotkit-agui/'
            'serviceAccounts/'
            + identity['brokerAccount']
        )

        deploy = os.environ['GCP_DEPLOY_SERVICE_ACCOUNT']

        r.require_iam_denied(
            deploy,
            '//cloudresourcemanager.googleapis.com/projects/copilotkit-agui',
            'resourcemanager.projects.setIamPolicy'
        )

        for principal in [deploy, *r.result['old_application_accounts']]:
            for permission in (
                'run.services.update',
                'run.services.setIamPolicy'
            ):
                r.require_iam_denied(principal, service, permission)

            for permission in (
                'iam.serviceAccounts.actAs',
                'iam.serviceAccounts.getAccessToken',
                'iam.serviceAccounts.setIamPolicy'
            ):
                r.require_iam_denied(principal, account, permission)

        require(
            identity['brokerAccount'] not in {
                *r.result['old_application_accounts'],
                self.account,
                self.config['preparation']['account'],
                deploy
            },
            'Independent broker identity required'
        )

        broker = r.cloud.call(
            'services',
            'describe',
            identity['brokerService']
        )

        # Accept URLs advertised by the same Cloud Run service.
        actual_url = broker['status']['url']

        annotations = broker.get('metadata', {}).get(
            'annotations', {}
        )

        try:
            reported_urls = json.loads(
                annotations.get('run.googleapis.com/urls', '[]')
            )
        except (ValueError, TypeError):
            reported_urls = []

        require(
            isinstance(reported_urls, list)
            and all(isinstance(url, str) for url in reported_urls),
            'Invalid broker URL inventory'
        )

        allowed_urls = {actual_url, *reported_urls}

        require(
            identity['brokerUrl'] in allowed_urls,
            'Broker URL inventory mismatch'
        )

        require(
            task(broker)['serviceAccountName']
            == identity['brokerAccount'],
            'Broker service account inventory mismatch'
        )

        require(
            annotations.get(
                'run.googleapis.com/invoker-iam-disabled'
            ) != 'true',
            'Broker invocation IAM required'
        )

    def broker_grant(self):
        from urllib.request import Request, urlopen
        url = self.config['identity']['brokerUrl']
        result = subprocess.run(['gcloud', 'auth', 'print-identity-token', '--impersonate-service-account=' + os.environ['GCP_DEPLOY_SERVICE_ACCOUNT'], '--audiences=' + url, '--include-email'],
                                capture_output=True, text=True, timeout=30, check=False)
        require(result.returncode == 0, 'Cannot authenticate to identity broker')
        token = result.stdout.strip()
        policy_hash = manifest_digest(broker_policy(self.config, os.environ['GCP_DEPLOY_SERVICE_ACCOUNT']))
        request = Request(url + '/grant', data=json.dumps({'operation': self.operation, 'policyHash': policy_hash}).encode(),
                          headers={'Authorization': 'Bearer ' + token, 'X-Hermes-Broker-Authorization': 'Bearer ' + token, 'Content-Type': 'application/json'})
        with urlopen(request, timeout=60) as response:
            receipt = json.load(response)
        require(receipt == {'status': 'GRANTED', 'operation': self.operation, 'account': self.account, 'policyHash': policy_hash}, 'Broker grant receipt mismatch')

    def update_preparation(self, options):
        r = self.rollout
        expected = preparation_delta(r.old[r.database_job], options)
        expected_hash = preparation_hash(expected)
        hashes = r.result.setdefault('approved_template_hashes', {}).setdefault(r.database_job, [])
        for digest in (config_hash(expected, True, normalize_env=False), expected_hash):
            if digest not in hashes:
                hashes.append(digest)
        r.result['preparation_update_intent'] = {
            'expected_hash': manifest_digest(config_value(expected, True, include_image=True))}
        r.save()  # CAS before the ambiguous mutation.
        r.cloud.call('jobs', 'update', r.database_job, *options)
        current = r.cloud.call('jobs', 'describe', r.database_job)
        differences = preparation_resource_differences(expected, current)
        if differences:
            r.result['preparation_binding_differences'] = differences
            r.result['preparation_readback'] = {
                'expected_hash': manifest_digest(config_value(expected, True, include_image=True)),
                'actual_hash': manifest_digest(config_value(current, True, include_image=True)),
                'fields': differences}
            r.save()
        require(not differences, 'Preparation binding update read-back mismatch; see sanitized preparation_readback')
        r.old[r.database_job] = current
        r.save()

    def require_old_version_correction_safe(self):
        r = self.rollout
        require(r.recovering and os.environ.get('CLEAN_RECOVERY_OPERATION') == self.operation,
                'Old credential override requires matching Recovery operation')
        prior = r.recovery_record
        for label, record in (('Recovery Journal', prior), ('current Journal', r.result)):
            require(record.get('intent') == r.intent, 'Old credential correction: ' + label + ': operation intent mismatch')
            require(record.get('config_hash') == manifest_digest(self.config),
                    'Old credential correction: ' + label + ': config_hash mismatch')
            require_correction_history_safe(record, label)
        executions = r.cloud.call('jobs', 'executions', 'list', '--job=' + r.database_job)
        # Include recorded executions even when they have fallen off the list page.
        recorded = {entry['execution'] for record in (prior, r.result)
                    for entry in record.get('executions', []) if entry.get('job') == r.database_job}
        for name in sorted(recorded):
            executions.append(r.cloud.call('jobs', 'executions', 'describe', name))
        for execution in executions:
            require(any(c.get('type') == 'Completed' and c.get('status') in ('True', 'False')
                        for c in execution.get('status', {}).get('conditions', [])),
                    'Old credential correction: nonterminal or unknown Preparation execution: '
                    + execution.get('metadata', {}).get('name', '<unidentified>'))
        # deployment-credentials.ts saves before isolate_generation. CLI isolate
        # and seal write NO credential receipt; their early intents are checked
        # separately above, including absence of any initialized binding inventory.
        # Even an empty receipt closes the correction window. Only a definite 404 passes.
        try:
            self.receipt.read()
        except HTTPError as error:
            require(error.code == 404, 'Old credential correction: cannot confirm receipt absence; HTTP ' + str(error.code))
        else:
            require(False, 'Old credential correction: credential preparation receipt exists; old logins may be isolated')

    def correct_old_version(self):
        from scripts.ci.clean_bootstrap import old_credential_override
        requested = old_credential_override(os.environ)
        if requested is None:
            return
        r = self.rollout
        self.require_old_version_correction_safe()
        key, version = requested
        inventory = r.result.get('old_credential_inventory')
        require(isinstance(inventory, list) and inventory, 'Existing old credential inventory required')
        original = r.recovery_record.get('old_credential_inventory')
        require(isinstance(original, list)
                and [{k: i.get(k) for k in ('env', 'role', 'name')} for i in inventory]
                == [{k: i.get(k) for k in ('env', 'role', 'name')} for i in original],
                'Old credential inventory identity differs from Recovery Journal')
        inventory = deepcopy(inventory)
        matches = [i for i in inventory if i.get('env') == key]
        require(len(matches) == 1, 'Override must identify one existing inventory entry')
        ref = matches[0]
        require(set(ref) == {'env', 'role', 'name', 'version'}
                and re.fullmatch(r'[1-9][0-9]*', ref['version']), 'Invalid pinned old credential inventory')
        resource = gcloud('secrets', 'versions', 'describe', version, '--secret=' + ref['name'])
        require(resource.get('state') == 'ENABLED'
                and resource.get('name', '').endswith('/secrets/' + ref['name'] + '/versions/' + version),
                'Override Secret version must exist and be ENABLED')
        if ref['version'] == version:
            return
        previous = ref['version']
        ref['version'] = version
        r.result['old_credential_inventory'] = inventory
        r.result.setdefault('old_credential_version_corrections', []).append({
            'credentialEnv': key, 'secret': ref['name'], 'oldVersion': previous, 'newVersion': version,
            'reason': 'Explicit Recovery authorization to correct an invalid old credential Secret version',
            'recoveryRun': os.environ['GITHUB_RUN_ID'], 'at': datetime.now(UTC).isoformat()})
        r.save()  # CAS-persist the correction before update_preparation can mutate the Job.

    def mount_old(self):
        self.correct_old_version()
        r = self.rollout
        inventory = r.result.get('old_credential_inventory')
        if not inventory:
            inventory = []
            active = r.deployment_state.active
            seen = set()
            for name, app in self.config['applications'].items():
                env = {e['name']: e for e in task(r.old[name], name in JOBS)['containers'][0]['env']}
                for key, logical in app['database'].items():
                    ref = env[key]['valueFrom']['secretKeyRef']
                    identity = (ref['name'], str(ref['key']))
                    if identity in seen:
                        continue
                    seen.add(identity)
                    inventory.append({'env': 'AGUI_OLD_' + chr(65 + len(inventory)) + '_URL',
                        'role': active['roles'][logical] if active else self.config['roles'][logical]['adoptedLogin'],
                        'name': ref['name'], 'version': str(ref['key'])})
            r.result['old_credential_inventory'] = inventory
        for ref in inventory:
            gcloud('secrets', 'add-iam-policy-binding', ref['name'], '--member=serviceAccount:' + self.config['preparation']['account'], '--role=roles/secretmanager.secretAccessor')
        prior = {e['name'] for e in task(r.old[r.database_job], True)['containers'][0].get('env', []) if e['name'].startswith('AGUI_OLD_')}
        stale = prior - {i['env'] for i in inventory}
        if stale:
            self.update_preparation(['--remove-secrets=' + ','.join(sorted(stale))])
        self.update_preparation(['--update-secrets=' + ','.join(i['env'] + '=' + i['name'] + ':' + i['version'] for i in inventory)])

    def mount_new(self, receipt, bindings):
        self.update_preparation(self.new_options(receipt, bindings))

    def new_options(self, receipt, bindings):
        r = self.rollout
        credentials = [{'env': 'AGUI_CLEAN_' + role.upper() + '_URL', 'role': receipt['roles'][role]} for role in ROLES]
        old = [{'env': c['env'], 'role': c['role']} for c in r.result['old_credential_inventory']]
        clean = {'oldRoles': sorted({c['role'] for c in old}), 'newRoles': list(receipt['roles'].values()),
                 'credentials': credentials, 'oldCredentials': old, 'bindingsHash': manifest_digest(bindings),
                 'generationPolicy': 'managed-generation', 'operation': self.operation}
        return ['--update-secrets=AGUI_LLM_ADMIN_DATABASE_URL=' + self.versions['hermes_llm_admin']['name'] + ':' + str(self.versions['hermes_llm_admin']['version']) + ',' + ','.join(c['env'] + '=' + self.versions[role]['name'] + ':' + str(self.versions[role]['version']) for role, c in zip(ROLES, credentials)),
                                 '--update-env-vars=^|^DEPLOYMENT_CLEAN_CONFIG=' + json.dumps(clean, separators=(',', ':'))]


def verified_receipt(generation):
    r, config = generation.rollout, generation.config
    try:
        receipt = generation.receipt.read()
    except HTTPError as error:
        raise Blocked('Preparation recovery: credential receipt unavailable; HTTP ' + str(error.code)) from None
    require(isinstance(receipt, dict) and receipt.get('operation') == generation.operation
            and receipt.get('configHash') == manifest_digest(config), 'Preparation recovery: receipt intent mismatch')
    require(set(receipt.get('versions', {})) == set(ROLES)
            and set(receipt.get('roles', {})) == set(ROLES), 'Preparation recovery: incomplete receipt')
    for role in ROLES:
        ref = receipt['versions'][role]
        require(ref.get('name') == config['roles'][role]['secret'] + '-g' + generation.operation
                and re.fullmatch(r'[1-9][0-9]*', str(ref.get('version', '')))
                and receipt['roles'][role] == 'hg_' + role[7:] + '_' + generation.operation,
                'Preparation recovery: receipt binding mismatch')
    for record in (r.recovery_record, r.result):
        recorded = record.get('credential_receipt')
        require(recorded is None or recorded == receipt, 'Preparation recovery: Journal receipt mismatch')
    generation.versions = receipt['versions']
    return receipt


def legacy_preparation_witness(resource, inventory, approved):
    """Reproduce the old mount insertion order, checking the WHOLE legacy hash.

    Only the small original env prefix is permuted (at most six entries).
    A matching historical hash authenticates all other fields, including network,
    entrypoint, owners and identity. No observed hash is trusted by itself.
    """
    from itertools import permutations
    for normalize_env in (True, False):
        digest = config_hash(resource, True, normalize_env=normalize_env, normalize_volumes=False)
        if digest in approved:
            return digest
    candidate = deepcopy(resource)
    container = task(candidate, True)['containers'][0]
    env = {e['name']: e for e in container.get('env', [])}
    suffix = [i['env'] for i in inventory] + ['AGUI_CLEAN_' + role.upper() + '_URL' for role in ROLES] + ['DEPLOYMENT_CLEAN_CONFIG']
    require(all(key in env for key in suffix), 'Preparation recovery: incomplete mounted credentials')
    base = [e for key, e in env.items() if key not in suffix]
    require(len(base) <= 6, 'Preparation recovery: historical template required (unsupported original env order)')
    def match(entries, tail):
        for prefix in permutations(entries):
            container['env'] = list(prefix) + tail
            digest = config_hash(candidate, True, normalize_env=False, normalize_volumes=False)
            if digest in approved:
                return digest
        return None
    witness = match(base, [env[key] for key in suffix])
    if witness:
        return witness
    # Earlier Journal hashes can authenticate the pre-mount or mount_old Job.
    # Try only pinned old inventory refs for the one admin binding mount_new
    # replaces. Hash verification, rather than the guessed ref, is the authority.
    without_admin = [e for e in base if e['name'] != 'AGUI_LLM_ADMIN_DATABASE_URL']
    for tail in ([], [env[i['env']] for i in inventory]):
        witness = match(without_admin, tail)
        if witness:
            return witness
    for ref in inventory:
        original = [deepcopy(e) for e in base]
        for entry in original:
            if entry['name'] == 'AGUI_LLM_ADMIN_DATABASE_URL':
                entry.clear()
                entry.update({'name': 'AGUI_LLM_ADMIN_DATABASE_URL', 'valueFrom': {
                    'secretKeyRef': {'name': ref['name'], 'key': str(ref['version'])}}})
        for tail in ([], [env[i['env']] for i in inventory]):
            witness = match(original, tail)
            if witness:
                return witness
    return None


def recover_preparation(rollout, resource):
    """Authenticate an interrupted mount_new before unified preflight can proceed."""
    r, config = rollout, rollout.deployment_config
    prep = config['preparation']
    require(r.clean and r.recovering and r.database_job == prep['databaseJob'], 'Preparation recovery scope mismatch')
    require(os.environ.get('CLEAN_RECOVERY_OPERATION') == r.intent['operation'], 'Preparation recovery operation mismatch')
    for record in (r.recovery_record, r.result):
        require(record.get('intent') == r.intent and record.get('config_hash') == manifest_digest(config),
                'Preparation recovery Journal intent/config mismatch')
    require(all(r.intent.get(k) == config['target'][k] for k in ('project', 'instance', 'database')),
            'Preparation recovery target mismatch')
    expected_lease = {'operation': r.intent['operation'], 'release': r.intent['source'], 'config_hash': manifest_digest(config)}
    require(r.deployment_state.record.get('pending') == expected_lease, 'Preparation recovery pending lease mismatch')
    generation = Generation(r)
    receipt = verified_receipt(generation)
    inventory = r.recovery_record.get('old_credential_inventory')
    require(isinstance(inventory, list) and inventory and inventory == r.result.get('old_credential_inventory'),
            'Preparation recovery: old inventory missing or inconsistent')
    require(len({i['env'] for i in inventory}) == len(inventory), 'Preparation recovery: duplicate old inventory')
    for item in inventory:
        require(re.fullmatch(r'AGUI_OLD_[A-Z]+_URL', item.get('env', ''))
                and re.fullmatch(r'[a-zA-Z0-9_-]+', item.get('name', ''))
                and re.fullmatch(r'[1-9][0-9]*', str(item.get('version', '')))
                and isinstance(item.get('role'), str), 'Preparation recovery: invalid old inventory')
    bindings = effective(config, generation.generation, generation.versions)
    options = ['--update-secrets=' + ','.join(i['env'] + '=' + i['name'] + ':' + str(i['version']) for i in inventory)]
    expected = preparation_delta(resource, options + generation.new_options(receipt, bindings))
    require(not preparation_resource_differences(expected, resource), 'Preparation recovery: mounted credential/config mismatch')
    spec = task(resource, True)
    known_images = [r.manifest, r.recovery_record, r.recovery_record.get('original_manifest', {})]
    require(spec['containers'][0].get('image') in {m.get('images', {}).get('runtime_image') for m in known_images}
            and spec['containers'][0].get('image'), 'Preparation recovery: unverified image')
    require(spec.get('serviceAccountName') == prep['account'], 'Preparation recovery: Service Account mismatch')
    env = {e['name']: e for e in spec['containers'][0].get('env', [])}
    for key, ref in prep['ownerSecrets'].items():
        require(env.get(key, {}).get('valueFrom', {}).get('secretKeyRef') == {'name': ref['name'], 'key': str(ref['version'])},
                'Preparation recovery: Owner Secret mismatch')
    pin = r.recovery_record.get('runtime_config')
    if pin is not None:
        require(pin == r.result.get('runtime_config'), 'Preparation recovery: Runtime Config pin mismatch')
        require(not preparation_resource_differences(runtime_delta(resource, pin), resource),
                'Preparation recovery: mounted Runtime Config pin mismatch')
    approved = r.recovery_record.get('approved_template_hashes', {}).get(r.database_job, [])
    digest = preparation_hash(resource)
    witness = digest if digest in approved else legacy_preparation_witness(resource, inventory, approved)
    if not witness and pin is not None:
        from scripts.ci.secret_volumes import legacy_volume_witness
        witness = legacy_volume_witness(resource, approved,
            lambda candidate, hashes: legacy_preparation_witness(candidate, inventory, hashes))
    require(witness, 'Preparation recovery: no trusted historical template/hash witness; restore an authenticated original template or supply independently verified historical evidence; observed hash=' + digest)
    # save() uses the existing operation Journal generation precondition. Update
    # the in-memory recovery record only AFTER CAS succeeds, for bindings().
    r.result.setdefault('approved_template_hashes', {}).setdefault(r.database_job, []).append(digest)
    r.result['credential_receipt'] = receipt
    r.result['preparation_recovery'] = {'historical_hash': witness, 'normalized_hash': digest}
    r.save()
    r.recovery_record = deepcopy(r.result)
