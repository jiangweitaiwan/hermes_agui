"""Non-secret generation orchestration. Secret payloads remain in Preparation Jobs."""
from copy import deepcopy
import json
import os
import re
import subprocess
from scripts.ci.clean_bootstrap import Journal, access_token, manifest_digest
from scripts.ci.deployment_config import ROLES, effective, broker_policy
from scripts.ci.llm_rollout import require, task, JOBS, config_hash
from scripts.ci.llm_rollout import Blocked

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
        grants = list(config['identity']['grants'])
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
        expected = deepcopy(r.old[r.database_job])
        container = task(expected, True)['containers'][0]
        env = {e['name']: e for e in container.get('env', [])}
        for option in options:
            if option.startswith('--update-secrets='):
                for item in option.split('=', 1)[1].split(','):
                    key, ref = item.split('=', 1)
                    secret, version = ref.split(':')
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
        expected_hash = config_hash(expected, True)
        r.result.setdefault('approved_template_hashes', {}).setdefault(r.database_job, []).append(expected_hash)
        r.save()  # Persist the allowed successor before an ambiguous API mutation.
        r.cloud.call('jobs', 'update', r.database_job, *options)
        current = r.cloud.call('jobs', 'describe', r.database_job)
        require(config_hash(current, True) == expected_hash, 'Preparation binding update read-back mismatch')
        r.old[r.database_job] = current
        r.save()

    def mount_old(self):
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
        r = self.rollout
        credentials = [{'env': 'AGUI_CLEAN_' + role.upper() + '_URL', 'role': receipt['roles'][role]} for role in ROLES]
        old = [{'env': c['env'], 'role': c['role']} for c in r.result['old_credential_inventory']]
        clean = {'oldRoles': sorted({c['role'] for c in old}), 'newRoles': list(receipt['roles'].values()),
                 'credentials': credentials, 'oldCredentials': old, 'bindingsHash': manifest_digest(bindings),
                 'generationPolicy': 'managed-generation', 'operation': self.operation}
        self.update_preparation(['--update-secrets=AGUI_LLM_ADMIN_DATABASE_URL=' + self.versions['hermes_llm_admin']['name'] + ':' + str(self.versions['hermes_llm_admin']['version']) + ',' + ','.join(c['env'] + '=' + self.versions[role]['name'] + ':' + str(self.versions[role]['version']) for role, c in zip(ROLES, credentials)),
                                 '--update-env-vars=^|^DEPLOYMENT_CLEAN_CONFIG=' + json.dumps(clean, separators=(',', ':'))])
