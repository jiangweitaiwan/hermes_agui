"""Non-expiring GCS execution mutex shared by deployment, Recovery and Abandon.

Never steal a holder on timeout: the process may still be changing resources.
"""
from uuid import uuid4
from urllib.error import HTTPError
from scripts.ci.clean_bootstrap import Journal, access_token
from scripts.ci.llm_rollout import require


class DeploymentMutex:
    def __init__(self, config, operation, purpose):
        self.store = Journal(config['journal']['bucket'], operation, access_token)
        self.store.name = config['journal']['prefix'] + '/execution-lock.json'
        self.holder = {'operation': operation, 'purpose': purpose, 'nonce': str(uuid4())}

    def __enter__(self):
        try:
            record = self.store.read()
        except HTTPError as error:
            if error.code != 404:
                raise
            record = {'format': 1, 'holder': None}
        require(record.get('format') == 1 and 'holder' in record, 'Unknown execution mutex format')
        require(record['holder'] is None, 'Deployment execution mutex held; never automatically steal a stale lock')
        self.store.write({'format': 1, 'holder': self.holder})
        return self

    def __exit__(self, *_):
        record = self.store.read()
        require(record.get('holder') == self.holder, 'Deployment execution mutex ownership lost')
        self.store.write({'format': 1, 'holder': None})
