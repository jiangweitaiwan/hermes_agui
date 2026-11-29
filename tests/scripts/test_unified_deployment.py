"""Unified configuration, binding continuity and deployment CAS behavior."""
from copy import deepcopy
import json
from pathlib import Path
from unittest.mock import Mock
import pytest
from scripts.ci.deployment_config import parse, load, effective, verify_templates, ROLES
from scripts.ci.deployment_state import DeploymentState
from scripts.ci.clean_bootstrap import manifest_digest
from scripts.ci.llm_rollout import Blocked
from scripts.ci.event_queues import QueueControl


def config():
    value = json.loads(Path('deploy/gcp/deployment.config.example.json').read_text())
    value['target']['instance'] = 'copilotkit-agui:asia-east1:fixture'
    value['queues'] = ['completion', 'graph']
    value['schedulers'] = ['completion', 'reconcile', 'worker']
    return value


def test_one_config_and_no_silent_legacy_precedence():
    value = config()
    env = {'DEPLOYMENT_CONFIG': json.dumps(value)}
    assert load(env) == value
    task_identity = deepcopy(value)
    task_identity['identity']['grants'] = [{'kind': 'iam.serviceAccounts', 'resource': 'task-invoker@copilotkit-agui.iam.gserviceaccount.com', 'role': 'roles/iam.serviceAccountUser'}]
    assert parse(task_identity) == task_identity
    assert env['CLEAN_SQL_INSTANCE'] == value['target']['instance']
    for key in ('CLEAN_SQL_INSTANCE', 'CLEAN_APPLICATION_BINDINGS', 'CLEAN_BOOTSTRAP_CONFIG'):
        with pytest.raises(Blocked, match='obsolete'):
            load({'DEPLOYMENT_CONFIG': json.dumps(value), key: 'old'})
    with pytest.raises(Blocked, match='Conflicting'):
        load({'DEPLOYMENT_CONFIG': json.dumps(value), 'GCP_PROJECT_ID': 'other'})


@pytest.mark.parametrize('mutate', [
    lambda c: c['resetAllowlist'].append('public'),
    lambda c: c['roles'].pop('hermes_host'),
    lambda c: c['applications'].pop('hermes-worker'),
    lambda c: c['identity']['grants'].append({'kind': 'secrets', 'resource': 'owner', 'role': 'roles/owner'}),
    lambda c: c['target'].update(database='other'),
    lambda c: c.update(password='forbidden'),
    lambda c: c['applications']['hermes-host']['secrets'].update(TOKEN={'name': 'token', 'version': 'latest'}),
])
def test_unsafe_or_incomplete_configuration_rejected(mutate):
    value = config(); mutate(value)
    with pytest.raises(Blocked):
        parse(value)


class MemoryJournal:
    value = None
    generation = 0

    def __init__(self, *args):
        self.generation = 0

    def read(self):
        self.generation = type(self).generation
        return deepcopy(type(self).value)

    def write(self, value):
        assert self.generation == type(self).generation, 'CAS collision'
        type(self).value = deepcopy(value)
        type(self).generation += 1
        self.generation += 1


def test_clean_rolling_clean_preserves_committed_versions_and_new_epoch(monkeypatch):
    MemoryJournal.value = {'format': 1, 'pending': None, 'active': None}
    MemoryJournal.generation = 1
    monkeypatch.setattr('scripts.ci.deployment_state.Journal', MemoryJournal)
    c = parse(config())
    first = DeploymentState(c, '123'); first.acquire('a'*40)
    versions = {r: {'name': r + '-g123', 'version': '7'} for r in ROLES}
    bindings = effective(c, '123', versions)
    first.commit('a'*40, {}, bindings, dict.fromkeys(ROLES, 'login123'), 'epoch-1'); first.finish()
    rolling = DeploymentState(c, '124'); rolling.acquire('b'*40)
    assert rolling.active['bindings'] == bindings
    rolling.commit('b'*40, {}, rolling.active['bindings'], rolling.active['roles'], rolling.active['epoch']); rolling.finish()
    second = DeploymentState(c, '125'); second.acquire('c'*40)
    next_bindings = effective(c, '125', {r: {'name': r + '-g125', 'version': '1'} for r in ROLES})
    assert next_bindings['hermes-host']['service_account'] != bindings['hermes-host']['service_account']
    second.commit('c'*40, {}, next_bindings, dict.fromkeys(ROLES, 'login125'), 'epoch-2'); second.finish()
    final = DeploymentState(c, '126')
    assert final.active['epoch'] == 'epoch-2'
    assert final.active['bindings'] == next_bindings


def test_pending_requires_exact_forward_recovery_and_cas(monkeypatch):
    MemoryJournal.value = {'format': 1, 'pending': None, 'active': None}; MemoryJournal.generation = 1
    monkeypatch.setattr('scripts.ci.deployment_state.Journal', MemoryJournal)
    c = parse(config())
    a = DeploymentState(c, '123'); b = DeploymentState(c, '124')
    a.acquire('a'*40)
    with pytest.raises(AssertionError, match='CAS'):
        b.acquire('b'*40)
    with pytest.raises(Blocked, match='pending'):
        DeploymentState(c, '124')
    recovery = DeploymentState(c, '123', recovery=True)
    with pytest.raises(Blocked, match='intent'):
        recovery.acquire('b'*40)
    recovery.acquire('a'*40)


def test_corrupt_active_bindings_fail_closed(monkeypatch):
    c = config()
    MemoryJournal.value = {'format': 1, 'pending': None, 'active': {'config_hash': manifest_digest(c), 'bindings': {}, 'bindings_hash': 'wrong'}}
    MemoryJournal.generation = 1
    monkeypatch.setattr('scripts.ci.deployment_state.Journal', MemoryJournal)
    with pytest.raises(Blocked, match='hash mismatch'):
        DeploymentState(c, '123')


def test_resume_does_not_enable_previously_paused_queue():
    q = QueueControl('p', 'r', ['a', 'b'], [])
    q.original_states = {'a': 'PAUSED', 'b': 'RUNNING'}
    states = {'a': 'PAUSED', 'b': 'PAUSED'}; calls = []
    def call(action, name):
        calls.append((action, name))
        if action == 'resume': states[name] = 'RUNNING'
        return {'state': states[name]}
    q.call = call
    q.transition('resume')
    assert states == {'a': 'PAUSED', 'b': 'RUNNING'}
    assert ('resume', 'a') not in calls


def test_owner_secret_may_never_be_granted_to_applications():
    c = config()
    secret = c['preparation']['ownerSecrets']['AGUI_HOST_DATABASE_URL']['name']
    c['identity']['grants'] = [{'kind': 'secrets', 'resource': secret, 'role': 'roles/secretmanager.secretAccessor'}]
    with pytest.raises(Blocked, match='Owner Secret'):
        parse(c)


def test_broker_boundary_failure_precedes_any_generation_mutation(monkeypatch):
    from scripts.ci.generation_credentials import Generation
    rollout = Mock()
    rollout.deployment_config = config()
    rollout.intent = {'operation': '123'}
    rollout.result = {'old_application_accounts': ['old@copilotkit-agui.iam.gserviceaccount.com']}
    rollout.require_iam_denied.side_effect = Blocked('Project IAM authority')
    monkeypatch.setenv('GCP_DEPLOY_SERVICE_ACCOUNT', 'deploy@copilotkit-agui.iam.gserviceaccount.com')
    mutation = Mock()
    monkeypatch.setattr('scripts.ci.generation_credentials.gcloud', mutation)
    with pytest.raises(Blocked, match='Project IAM'):
        Generation(rollout).prepare()
    mutation.assert_not_called()
    rollout.phase.assert_not_called()


def test_preparation_successor_is_journaled_before_ambiguous_update(monkeypatch):
    from scripts.ci.generation_credentials import Generation
    from scripts.ci.llm_rollout import config_hash
    c = config()
    name = c['preparation']['databaseJob']
    old = {'spec': {'template': {'spec': {'template': {'spec': {'containers': [{'env': [], 'image': 'digest'}]}}}}}}
    new = deepcopy(old)
    from scripts.ci.llm_rollout import task
    task(new, True)['containers'][0]['env'] = [{'name': 'AGUI_CLEAN_HOST_URL', 'valueFrom': {'secretKeyRef': {'name': 'secret', 'key': '3'}}}]
    r = Mock(deployment_config=c, intent={'operation': '123'}, old={name: old}, database_job=name, result={})
    def call(kind, action, resource, *args):
        if action == 'update':
            assert config_hash(new, True) in r.result['approved_template_hashes'][name]
            r.save.assert_called()
        return new
    r.cloud.call.side_effect = call
    Generation(r).update_preparation(['--update-secrets=AGUI_CLEAN_HOST_URL=secret:3'])
    assert r.old[name] == new


def test_broker_policy_is_derived_from_the_single_desired_inventory():
    from scripts.ci.deployment_config import broker_policy
    c = config()
    policy = broker_policy(c, 'deploy@copilotkit-agui.iam.gserviceaccount.com')
    assert policy['queues'] == c['queues']
    assert policy['instance'] == c['target']['instance'].split(':')[-1]
    assert policy['audience'] == c['identity']['brokerUrl']
