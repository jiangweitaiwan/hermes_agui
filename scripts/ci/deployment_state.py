"""Durable global deployment lease and committed effective bindings (GCS CAS)."""
from urllib.error import HTTPError
from scripts.ci.clean_bootstrap import Journal, access_token, manifest_digest
from scripts.ci.llm_rollout import require


class DeploymentState:
    def __init__(self, config, operation, recovery=False, inspect_only=False):
        self.config, self.operation, self.recovery = config, operation, recovery
        self.store = Journal(config['journal']['bucket'], operation, access_token)
        self.store.name = config['journal']['prefix'] + '/active.json'
        try:
            self.record = self.store.read()
        except HTTPError as error:
            if error.code != 404:
                raise
            self.record = {'format': 1, 'active': None, 'pending': None}
        require(self.record.get('format') == 1, 'Unknown active manifest format')
        pending = self.record.get('pending')
        require(inspect_only or not pending or (recovery and pending['operation'] == operation), 'Deployment/recovery pending; no automatic lease stealing')
        self.active = self.record['active']
        if self.active:
            require(self.active['config_hash'] == manifest_digest(config), 'Desired configuration changed; explicit adoption review required')
            require(self.active['bindings_hash'] == manifest_digest(self.active['bindings']), 'Active bindings hash mismatch')

    def acquire(self, release):
        pending = self.record.get('pending')
        expected = {'operation': self.operation, 'release': release, 'config_hash': manifest_digest(self.config)}
        require(not pending or pending == expected, 'Recovery lease intent mismatch')
        self.record['pending'] = expected
        self.store.write(self.record)

    def commit(self, release, images, bindings, roles, epoch, mode="rolling-upgrade", retired_accounts=()):
        require(self.record['pending']['operation'] == self.operation, 'Deployment lease lost')
        retired = set(retired_accounts)
        retired.update(self.active.get('retired_accounts', []) if self.active else [])
        if self.active:
            retired.update(b['service_account'] for b in self.active['bindings'].values())
        retired.difference_update(b['service_account'] for b in bindings.values())
        self.record['active'] = {'mode': mode, 'retired_accounts': sorted(retired), 'release': release, 'images': images, 'config_hash': manifest_digest(self.config),
            'bindings': bindings, 'bindings_hash': manifest_digest(bindings), 'roles': roles, 'epoch': epoch}
        self.store.write(self.record)
        self.active = self.record['active']

    def finish(self):
        require(self.record.get('pending', {}).get('operation') == self.operation, 'Deployment lease lost')
        require(self.active is not None, 'Cannot finish an uncommitted deployment')
        self.record.pop('maintenance_handoff', None)
        self.record['pending'] = None
        self.store.write(self.record)
