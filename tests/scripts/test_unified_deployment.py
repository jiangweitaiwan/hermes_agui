"""Unified configuration, binding continuity and deployment CAS behavior."""
from copy import deepcopy
import json
from pathlib import Path
from unittest.mock import Mock
import pytest
from scripts.ci.deployment_config import parse, load, effective, verify_templates, ROLES
from scripts.ci.deployment_state import DeploymentState
from scripts.ci.clean_bootstrap import manifest_digest
from scripts.ci.llm_rollout import Blocked, task, config_value
from scripts.ci.generation_credentials import (
    Generation, preparation_delta, preparation_hash, runtime_volume, select_runtime_config,
)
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


@pytest.fixture
def preparation(monkeypatch):
    from scripts.ci.generation_credentials import Generation
    from scripts.ci.llm_rollout import task
    c = config()
    name = c['preparation']['databaseJob']
    old = {'spec': {'template': {'spec': {'template': {'spec': {
        'serviceAccountName': 'preparer', 'timeoutSeconds': '600', 'maxRetries': 0,
        'containers': [{'image': 'image@sha256:original', 'args': ['prepare', 'check'],
                        'resources': {'limits': {'cpu': '1', 'memory': '512Mi'}},
                        'env': [{'name': 'TOKEN', 'value': 'sensitive-token'},
                                {'name': 'DATABASE_URL', 'value': 'postgres://sensitive-dsn'}]}]
    }}}}}}
    new = deepcopy(old)
    task(new, True)['containers'][0]['env'].append(
        {'name': 'AGUI_OLD_A_URL', 'valueFrom': {'secretKeyRef': {'name': 'old-secret', 'key': '3'}}})
    task(new, True)['containers'][0]['env'].reverse()
    r = Mock(deployment_config=c, intent={'operation': '46551794400'}, old={name: old},
             database_job=name, result={})
    r.cloud.call.return_value = new
    return Generation(r), r, old, new


def test_preparation_readback_accepts_reordered_env_without_mutating_baseline(preparation):
    from scripts.ci.llm_rollout import config_hash
    g, r, old, new = preparation
    baseline = deepcopy(old)
    g.update_preparation(['--update-secrets=AGUI_OLD_A_URL=old-secret:3'])
    assert old == baseline
    assert r.old[r.database_job] == new
    assert config_hash(new, True) in r.result['approved_template_hashes'][r.database_job]
    assert r.save.call_count == 2


@pytest.mark.parametrize('path,value', [
    (('containers', 0, 'env', 0, 'valueFrom', 'secretKeyRef', 'name'), 'wrong-secret'),
    (('containers', 0, 'env', 0, 'valueFrom', 'secretKeyRef', 'key'), 'latest'),
    (('serviceAccountName',), 'wrong-account'),
    (('timeoutSeconds',), '900'),
    (('maxRetries',), 5),
    (('maxRetries',), False),
    (('containers', 0, 'image'), 'wrong-image'),
    (('containers', 0, 'args'), ['check', 'prepare']),
    (('containers', 0, 'resources', 'limits', 'memory'), '1Gi'),
    (('containers', 0, 'env', 1, 'value'), 'postgres://wrong-sensitive-dsn'),
])
def test_preparation_readback_blocks_real_drift_with_safe_report(preparation, path, value):
    from scripts.ci.llm_rollout import task, error_details
    g, r, old, new = preparation
    target = task(new, True)
    for key in path[:-1]:
        target = target[key]
    target[path[-1]] = value
    with pytest.raises(Blocked, match='read-back mismatch') as caught:
        g.update_preparation(['--update-secrets=AGUI_OLD_A_URL=old-secret:3'])
    assert r.old[r.database_job] is old
    differences = r.result['preparation_binding_differences']
    field = '.' + str(path[-1])
    assert any(d['path'].endswith(field) or field + '[' in d['path'] for d in differences)
    assert all(d['type'] == ('type_changed' if value is False else 'value_changed') for d in differences)
    report = json.dumps({'error': error_details(caught.value), 'differences': differences})
    for secret in ('postgres://', 'sensitive-token', 'old-secret', 'wrong-secret', 'DATABASE_URL'):
        assert secret not in report


def test_template_hash_preserves_legacy_approvals_and_rejects_drift(preparation):
    from scripts.ci.llm_rollout import config_hash, approved_config, task
    _, _, old, _ = preparation
    legacy = config_hash(old, True, normalize_env=False)
    assert approved_config(old, True, [legacy])
    reordered = deepcopy(old)
    task(reordered, True)['containers'][0]['env'].reverse()
    canonical = config_hash(old, True)
    assert approved_config(reordered, True, [canonical])
    task(reordered, True)['timeoutSeconds'] = '999'
    assert not approved_config(reordered, True, [legacy, canonical])


def test_preparation_cas_failure_prevents_job_update(preparation):
    g, r, _, _ = preparation
    r.save.side_effect = Blocked('CAS conflict')
    with pytest.raises(Blocked, match='CAS conflict'):
        g.update_preparation(['--update-secrets=AGUI_OLD_A_URL=old-secret:3'])
    r.cloud.call.assert_not_called()


@pytest.mark.parametrize('change', ['added', 'removed', 'type_changed', 'length_changed'])
def test_preparation_diagnostics_redact_values_and_untrusted_keys(change):
    from scripts.ci.generation_credentials import preparation_differences
    expected = {'env': [{'name': 'TOKEN', 'value': 'sensitive'}]}
    current = deepcopy(expected)
    if change == 'added':
        current['postgres://sensitive-key'] = 'sensitive-value'
    elif change == 'removed':
        del current['env'][0]['value']
    elif change == 'type_changed':
        current['env'][0]['value'] = {'sensitive-key': 'sensitive-value'}
    else:
        current['env'].append({'name': 'SECRET', 'value': 'sensitive-value'})
    differences = preparation_differences(expected, current)
    assert change in {d['type'] for d in differences}
    assert 'sensitive' not in json.dumps(differences)


def test_template_comparison_ignores_only_existing_client_metadata(preparation):
    from scripts.ci.llm_rollout import config_value
    _, _, old, _ = preparation
    current = deepcopy(old)
    old['spec']['template']['metadata'] = {'annotations': {'run.googleapis.com/client-name': 'old'}}
    current['spec']['template']['metadata'] = {'annotations': {'run.googleapis.com/client-name': 'new'}}
    assert config_value(old, True, include_image=True) == config_value(current, True, include_image=True)
    current['spec']['template']['metadata']['annotations']['run.googleapis.com/vpc-access-egress'] = 'all-traffic'
    assert config_value(old, True, include_image=True) != config_value(current, True, include_image=True)


def test_duplicate_environment_names_block_before_mutation(preparation):
    from scripts.ci.llm_rollout import task
    g, r, old, _ = preparation
    env = task(old, True)['containers'][0]['env']
    env.append(deepcopy(env[0]))
    with pytest.raises(Blocked, match='Duplicate environment'):
        g.update_preparation(['--update-secrets=AGUI_OLD_A_URL=old-secret:3'])
    r.cloud.call.assert_not_called()



def runtime_config_resource():
    return {'spec': {'template': {'spec': {'template': {'spec': {
        'serviceAccountName': 'preparer',
        'containers': [{'image': 'verified', 'env': [], 'volumeMounts': [
            {'name': 'active', 'mountPath': '/etc/hermes'}]}],
        'volumes': [
            {'name': 'orphan', 'secret': {'secretName': 'runtime-config', 'items': [{'key': '1', 'path': 'runtime.json'}]}},
            {'name': 'active', 'secret': {'secretName': 'runtime-config', 'items': [{'key': '1', 'path': 'runtime.json'}]}}]
    }}}}}}


def runtime_config_rollout():
    c = config()
    name = c['preparation']['databaseJob']
    return Mock(deployment_config=c, intent={'operation': '46551794400'},
                database_job=name, old={name: runtime_config_resource()}, result={}, recovering=True)


@pytest.mark.parametrize('drift', [False, True])
def test_version_successor_is_saved_before_update_and_full_readback_blocks_drift(drift):
    r = runtime_config_rollout()
    before = deepcopy(r.old[r.database_job])
    options = ['--update-secrets=/etc/hermes/runtime.json=runtime-config:8']
    expected = preparation_delta(before, options)
    assert runtime_volume(expected)[1]['key'] == '8'
    assert task(expected, True)['volumes'][0] == task(before, True)['volumes'][0]
    current = deepcopy(expected)
    if drift:
        task(current, True)['serviceAccountName'] = 'unexpected'
    def call(kind, action, name, *args):
        if action == 'update':
            assert preparation_hash(expected) in r.result['approved_template_hashes'][name]
            assert r.result['preparation_update_intent']['expected_hash'] == manifest_digest(
                config_value(expected, True, include_image=True))
            r.save.assert_called()
        return current
    r.cloud.call.side_effect = call
    if drift:
        with pytest.raises(Blocked, match='read-back mismatch'):
            Generation(r).update_preparation(options)
    else:
        Generation(r).update_preparation(options)
        assert preparation_hash(r.old[r.database_job]) == preparation_hash(expected)
        assert preparation_delta(current, options) == current
    assert before == runtime_config_resource()


def test_recovery_pin_survives_latest_change_without_credential_mutations(monkeypatch):
    r = runtime_config_rollout()
    cloud = Mock(return_value={'state': 'ENABLED', 'name': 'projects/p/secrets/runtime-config/versions/8'})
    monkeypatch.setattr('scripts.ci.generation_credentials.gcloud', cloud)
    assert select_runtime_config(r) == {'name': 'runtime-config', 'version': '8'}
    cloud.assert_called_once_with('secrets', 'versions', 'describe', '8', '--secret=runtime-config')
    cloud.reset_mock(side_effect=True)
    cloud.side_effect = AssertionError('must reuse journal pin')
    assert select_runtime_config(r)['version'] == '8'
    r.execute.assert_not_called()


def test_new_deployment_resolves_latest_once(monkeypatch):
    r = runtime_config_rollout(); r.recovering = False
    cloud = Mock(return_value={'state': 'ENABLED', 'name': 'projects/p/secrets/runtime-config/versions/9'})
    monkeypatch.setattr('scripts.ci.generation_credentials.gcloud', cloud)
    assert select_runtime_config(r)['version'] == '9'
    assert cloud.call_args.args[3] == 'latest'
    cloud.reset_mock()
    assert select_runtime_config(r)['version'] == '9'
    cloud.assert_not_called()


@pytest.mark.parametrize('path', ['/etc/hermes/runtime.json', '/app/config/runtime.json'])
def test_runtime_candidate_uses_journal_pin_and_preserves_mount_and_identity(path):
    from scripts.ci.generation_credentials import runtime_delta
    service = {'spec': {'template': {'spec': deepcopy(task(runtime_config_resource(), True))}}}
    task(service)['containers'][0]['env'] = [{'name': 'AGUI_BOTS_CONFIG', 'value': path}]
    task(service)['containers'][0]['volumeMounts'][0]['mountPath'] = path.rsplit('/', 1)[0]
    before = deepcopy(service)
    expected = runtime_delta(service, {'name': 'runtime-config', 'version': '8'}, False)
    assert runtime_volume(expected, False)[1]['key'] == '8'
    runtime_volume(before, False)[1]['key'] = '8'
    assert expected == before


def test_runtime_volume_rejects_orphan_only_and_ambiguous_mounts():
    value = runtime_config_resource()
    task(value, True)['containers'][0]['volumeMounts'] = []
    with pytest.raises(Blocked, match='unambiguous'):
        runtime_volume(value)
    task(value, True)['containers'][0]['volumeMounts'] = [
        {'name': 'active', 'mountPath': '/etc/hermes'},
        {'name': 'orphan', 'mountPath': '/etc/hermes'}]
    with pytest.raises(Blocked, match='unambiguous'):
        runtime_volume(value)


def test_interrupted_runtime_update_only_approves_derived_successor():
    from scripts.ci.llm_rollout import approved_config
    r = runtime_config_rollout()
    options = ['--update-secrets=/etc/hermes/runtime.json=runtime-config:8']
    expected = preparation_delta(r.old[r.database_job], options)
    r.cloud.call.side_effect = Blocked('ambiguous update result')
    with pytest.raises(Blocked, match='ambiguous'):
        Generation(r).update_preparation(options)
    approved = r.result['approved_template_hashes'][r.database_job]
    assert approved_config(expected, True, approved)
    task(expected, True)['timeoutSeconds'] = 999
    assert not approved_config(expected, True, approved)
