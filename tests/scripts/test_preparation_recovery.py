"""Preparation hash drift recovery authenticates only known credential deltas."""
from copy import deepcopy
from types import SimpleNamespace
from unittest.mock import Mock
from urllib.error import HTTPError
import json
import pytest
from scripts.ci.clean_bootstrap import manifest_digest
from scripts.ci.deployment_config import ROLES, effective
from scripts.ci.generation_credentials import (Generation, preparation_delta,
    preparation_hash, recover_preparation)
from scripts.ci.llm_rollout import Blocked, task, config_hash
from tests.scripts.test_unified_deployment import config


def fixture(monkeypatch):
    c = config()
    name = c['preparation']['databaseJob']
    intent = {'operation': '46551794400', 'source': 'a' * 40, 'epoch': 'same-epoch', **c['target']}
    intent.pop('region')
    inventory = [{'env': 'AGUI_OLD_' + chr(65 + i) + '_URL', 'role': role,
                  'name': c['roles'][role]['secret'], 'version': '2'} for i, role in enumerate(ROLES)]
    receipt = {'operation': intent['operation'], 'configHash': manifest_digest(c),
               'roles': {role: 'hg_' + role[7:] + '_' + intent['operation'] for role in ROLES},
               'versions': {role: {'name': c['roles'][role]['secret'] + '-g' + intent['operation'], 'version': '3'} for role in ROLES}}
    env = [{'name': key, 'valueFrom': {'secretKeyRef': {'name': ref['name'], 'key': str(ref['version'])}}}
           for key, ref in c['preparation']['ownerSecrets'].items()]
    env.append({'name': 'AGUI_LLM_ADMIN_DATABASE_URL', 'valueFrom': {'secretKeyRef': {'name': c['roles']['hermes_llm_admin']['secret'], 'key': '2'}}})
    original = {'spec': {'template': {'metadata': {'annotations': {'run.googleapis.com/cloudsql-instances': c['target']['instance'], 'run.googleapis.com/vpc-access-connector': 'trusted'}},
                'spec': {'template': {'spec': {'serviceAccountName': c['preparation']['account'], 'containers': [{'image': 'runtime@sha256:123', 'command': ['node'],
                'args': ['--import', 'tsx', 'server/storage/deployment-cli.ts', 'check'], 'env': env}]}}}}}}
    record = {'intent': intent, 'config_hash': manifest_digest(c), 'old_credential_inventory': inventory,
              'approved_template_hashes': {name: [config_hash(original, True, normalize_env=False)]}}
    r = SimpleNamespace(manifest={'images': {'runtime_image': 'runtime@sha256:123'}}, deployment_config=c, intent=intent, database_job=name, old={name: original},
                        result=deepcopy(record), recovery_record=deepcopy(record), clean=True, recovering=True,
                        save=Mock(), phase=Mock(), cloud=Mock(),
                        deployment_state=SimpleNamespace(active=None, record={'pending': {'operation': intent['operation'], 'release': intent['source'], 'config_hash': manifest_digest(c)}}))
    monkeypatch.setenv('CLEAN_RECOVERY_OPERATION', intent['operation'])
    monkeypatch.setattr('scripts.ci.generation_credentials.Journal', Mock(return_value=Mock(read=Mock(return_value=receipt))))
    g = Generation(r); g.versions = receipt['versions']
    mounted = preparation_delta(original, ['--update-secrets=' + ','.join(i['env'] + '=' + i['name'] + ':' + i['version'] for i in inventory)])
    mounted = preparation_delta(mounted, g.new_options(receipt, effective(c, g.generation, g.versions)))
    return r, receipt, mounted


@pytest.mark.parametrize('history', ['original', 'mount_new', 'normalized'])
def test_verified_history_allows_reentry_and_cas(monkeypatch, history):
    r, receipt, mounted = fixture(monkeypatch)
    if history != 'original':
        digest = config_hash(mounted, True, normalize_env=False) if history == 'mount_new' else preparation_hash(mounted)
        r.recovery_record['approved_template_hashes'][r.database_job] = [digest]
        r.result = deepcopy(r.recovery_record)
    task(mounted, True)['containers'][0]['env'].reverse()
    recover_preparation(r, mounted)
    assert r.result['credential_receipt'] == receipt
    assert preparation_hash(mounted) in r.recovery_record['approved_template_hashes'][r.database_job]
    r.save.assert_called_once()
    r.cloud.assert_not_called()


@pytest.mark.parametrize('change', ['image', 'no_history', 'secret_version', 'account', 'owner', 'command', 'args', 'vpc', 'sql', 'extra_env', 'lease', 'intent', 'receipt', 'missing_receipt'])
def test_recovery_refuses_unproven_or_external_changes(monkeypatch, change):
    r, receipt, mounted = fixture(monkeypatch)
    spec = task(mounted, True)
    def network(kind):
        key = 'run.googleapis.com/' + ('vpc-access-connector' if kind == 'vpc' else 'cloudsql-instances')
        mounted['spec']['template']['metadata']['annotations'][key] = 'external'
    def missing_receipt():
        monkeypatch.setattr('scripts.ci.generation_credentials.Journal', Mock(return_value=Mock(read=Mock(side_effect=HTTPError('url', 404, '', {}, None)))))
    mutations = {
        'image': lambda: spec['containers'][0].update(image='external@sha256:bad'),
        'no_history': lambda: r.recovery_record.update(approved_template_hashes={}),
        'secret_version': lambda: next(e for e in spec['containers'][0]['env'] if e['name'].startswith('AGUI_CLEAN_'))['valueFrom']['secretKeyRef'].update(key='9'),
        'account': lambda: spec.update(serviceAccountName='external'),
        'owner': lambda: spec['containers'][0]['env'][0]['valueFrom']['secretKeyRef'].update(key='9'),
        'command': lambda: spec['containers'][0].update(command=['external']),
        'args': lambda: spec['containers'][0].update(args=['external']),
        'vpc': lambda: network('vpc'), 'sql': lambda: network('sql'),
        'extra_env': lambda: spec['containers'][0]['env'].append({'name': 'UNEXPECTED', 'value': 'sensitive'}),
        'lease': lambda: r.deployment_state.record.update(pending=None),
        'intent': lambda: r.recovery_record.update(intent={**r.intent, 'epoch': 'other'}),
        'receipt': lambda: receipt['versions']['hermes_host'].update(version='9'),
        'missing_receipt': missing_receipt,
    }
    mutations[change]()
    with pytest.raises(Blocked): recover_preparation(r, mounted)
    r.save.assert_not_called()


def test_expected_saved_before_api_crash_and_retry(monkeypatch):
    r, receipt, mounted = fixture(monkeypatch)
    g = Generation(r); g.versions = receipt['versions']
    options = ['--update-secrets=' + ','.join(i['env'] + '=' + i['name'] + ':' + i['version'] for i in r.result['old_credential_inventory'])] + g.new_options(receipt, effective(g.config, g.generation, g.versions))
    def crash(*args):
        assert preparation_hash(mounted) in r.result['approved_template_hashes'][r.database_job]
        r.save.assert_called()
        raise RuntimeError('CI interrupted after API success')
    r.cloud.call.side_effect = crash
    with pytest.raises(RuntimeError): g.update_preparation(options)
    r.recovery_record = deepcopy(r.result)
    task(mounted, True)['containers'][0]['env'].reverse()
    recover_preparation(r, mounted)
    assert r.result['credential_receipt'] == receipt


def test_readback_uses_same_canonical_form_and_redacts_diffs(monkeypatch):
    r, _, mounted = fixture(monkeypatch)
    r.old[r.database_job] = mounted
    actual = deepcopy(mounted)
    task(actual, True)['containers'][0]['env'].reverse()
    r.cloud.call.return_value = actual
    Generation(r).update_preparation([])
    r.old[r.database_job] = deepcopy(actual)
    task(actual, True)['containers'][0]['env'][0]['value'] = 'do-not-print-this'
    with pytest.raises(Blocked, match='read-back'): Generation(r).update_preparation([])
    assert 'do-not-print-this' not in json.dumps(r.result)
    assert r.result['preparation_readback']['fields']


def test_completed_receipt_resumes_without_generation_creation(monkeypatch):
    r, _, mounted = fixture(monkeypatch)
    r.old[r.database_job] = mounted
    r.cloud.call.return_value = mounted
    mutation = Mock()
    monkeypatch.setattr('scripts.ci.generation_credentials.gcloud', mutation)
    g = Generation(r)
    g.verify_broker = Mock()
    g.prepare()
    g.verify_broker.assert_called_once()
    mutation.assert_not_called()
    assert not any('execute' in str(call) for call in r.cloud.mock_calls)
    r.phase.assert_called_once_with('CREDENTIALS_PREPARED')


def test_completed_reset_not_reexecuted(monkeypatch):
    from scripts.ci.clean_rollout import CleanRollout
    r, _, _ = fixture(monkeypatch)
    r.result['reset_commits'] = {schema: {**r.intent, 'status': 'COMMITTED_OR_VERIFIED_MARKER', 'execution': 'done'} for schema in ('hermes_agui_host_migrations', 'hermes_agui_runtime_migrations')}
    r.execute = Mock()
    CleanRollout.database(r, 'reset-host')
    CleanRollout.database(r, 'reset-runtime')
    r.execute.assert_not_called()


@pytest.mark.parametrize('volume_rewrite', [False, True])
def test_unified_preflight_recovers_before_generation_preparation(monkeypatch, volume_rewrite):
    from scripts.ci.unified_rollout import preflight
    r, _, mounted = fixture(monkeypatch)
    if volume_rewrite:
        volume_job(mounted)
        for record in (r.result, r.recovery_record):
            record['runtime_config'] = {'name': 'runtime-config', 'version': '8'}
            record['approved_template_hashes'][r.database_job] = [config_hash(mounted, True, normalize_volumes=False)]
        mounted = cloud_volume_rewrite(mounted)
    r.old[r.database_job] = mounted
    r.manifest['commit'] = r.intent['source']
    state = r.deployment_state
    state.active = None
    state.acquire = Mock()
    monkeypatch.setenv('GITHUB_RUN_ID', '999')
    monkeypatch.setattr('scripts.ci.unified_rollout.DeploymentState', Mock(return_value=state))
    monkeypatch.setattr('scripts.ci.unified_rollout.verify_templates', Mock())
    monkeypatch.setattr('scripts.ci.deployment_security.journal_boundary', Mock())
    from scripts.ci.llm_rollout import JOBS
    for name in r.deployment_config['applications']:
        resource = deepcopy(mounted) if name in JOBS else {'spec': {'template': {'spec': deepcopy(task(mounted, True))}}}
        r.old[name] = resource
        digest = config_hash(resource, name in JOBS)
        for record in (r.result, r.recovery_record):
            record['approved_template_hashes'][name] = [digest]
    preflight(r)
    state.acquire.assert_called_once_with(r.intent['source'])
    assert r.result['preparation_recovery']['historical_hash']


def test_unified_preflight_does_not_relax_other_jobs(monkeypatch):
    from scripts.ci.unified_rollout import preflight
    r, _, mounted = fixture(monkeypatch)
    r.old = {'unrelated-job': mounted}
    monkeypatch.setenv('GITHUB_RUN_ID', '999')
    monkeypatch.setattr('scripts.ci.unified_rollout.DeploymentState', Mock(return_value=r.deployment_state))
    with pytest.raises(Blocked, match='Recovery template drift: unrelated-job'): preflight(r)
    r.save.assert_not_called()


def test_journal_cas_failure_does_not_authorize_in_memory_record(monkeypatch):
    r, _, mounted = fixture(monkeypatch)
    prior = deepcopy(r.recovery_record)
    r.save.side_effect = Blocked('Journal write rejected (412)')
    with pytest.raises(Blocked, match='412'): recover_preparation(r, mounted)
    assert r.recovery_record == prior


def volume_job(resource):
    spec = task(resource, True)
    spec['volumes'] = [{'name': 'runtime-config-zej-duq', 'secret': {
        'secretName': 'runtime-config', 'items': [{'key': '8', 'path': 'runtime.json', 'mode': 420}]}}]
    spec['containers'][0]['volumeMounts'] = [{'name': 'runtime-config-zej-duq', 'mountPath': '/etc/hermes', 'readOnly': True}]
    return resource


def cloud_volume_rewrite(resource):
    current = deepcopy(resource)
    spec = task(current, True)
    new = deepcopy(spec['volumes'][0]); new['name'] = 'runtime-config-dur-nox'
    spec['volumes'][0]['secret']['items'][0]['key'] = '1'
    spec['volumes'].append(new)
    spec['containers'][0]['volumeMounts'][0]['name'] = new['name']
    return current


@pytest.mark.parametrize('job', [True, False])
def test_secret_volume_semantics_shared(monkeypatch, job):
    from scripts.ci.llm_rollout import config_value
    _, _, mounted = fixture(monkeypatch)
    expected = volume_job(mounted)
    actual = cloud_volume_rewrite(expected)
    if not job:
        expected = {'spec': {'template': {'spec': deepcopy(task(expected, True))}}}
        actual = {'spec': {'template': {'spec': deepcopy(task(actual, True))}}}
    assert config_value(expected, job, include_image=True) == config_value(actual, job, include_image=True)
    task(actual, job)['volumes'].reverse()
    assert config_hash(expected, job) == config_hash(actual, job)
    task(actual, job)['volumes'][0]['secret']['items'][0]['key'] = '9'
    assert config_hash(expected, job) != config_hash(actual, job)


@pytest.mark.parametrize('change', ['secret', 'path', 'file', 'mode', 'subPath', 'readOnly', 'sidecar', 'nonsecret', 'account', 'image', 'command'])
def test_volume_normalization_preserves_protected_fields(monkeypatch, change):
    from scripts.ci.generation_credentials import preparation_resource_differences
    _, _, mounted = fixture(monkeypatch)
    expected = volume_job(mounted); actual = cloud_volume_rewrite(expected)
    spec = task(actual, True); mount = spec['containers'][0]['volumeMounts'][0]
    secret = spec['volumes'][1]['secret']
    mutations = {
        'secret': lambda: secret.update(secretName='external'),
        'path': lambda: mount.update(mountPath='/external'),
        'file': lambda: secret['items'][0].update(path='external.json'),
        'mode': lambda: secret['items'][0].update(mode=256),
        'subPath': lambda: mount.update(subPath='external'),
        'readOnly': lambda: mount.update(readOnly=False),
        'sidecar': lambda: spec['containers'].append({'image': 'sidecar', 'volumeMounts': [{'name': 'runtime-config-zej-duq', 'mountPath': '/old'}]}),
        'nonsecret': lambda: spec['volumes'].append({'name': 'data', 'emptyDir': {'medium': 'Memory'}}),
        'account': lambda: spec.update(serviceAccountName='external'),
        'image': lambda: spec['containers'][0].update(image='external'),
        'command': lambda: spec['containers'][0].update(command=['external']),
    }
    mutations[change]()
    assert preparation_resource_differences(expected, actual)


@pytest.mark.parametrize('change', ['missing', 'duplicate', 'ambiguous', 'mixed_source'])
def test_invalid_volume_graph_blocks(monkeypatch, change):
    _, _, mounted = fixture(monkeypatch); volume_job(mounted)
    spec = task(mounted, True)
    if change == 'missing': spec['volumes'] = []
    elif change == 'duplicate': spec['volumes'].append(deepcopy(spec['volumes'][0]))
    elif change == 'mixed_source': spec['volumes'][0]['emptyDir'] = {}
    else: spec['containers'][0]['volumeMounts'].append(deepcopy(spec['containers'][0]['volumeMounts'][0]))
    with pytest.raises(Blocked): preparation_hash(mounted)


@pytest.mark.parametrize('drift', [None, 'command', 'pin', 'no_history'])
def test_legacy_volume_recovery_requires_whole_hash_and_pin(monkeypatch, drift):
    r, receipt, mounted = fixture(monkeypatch)
    expected = volume_job(mounted)
    for record in (r.result, r.recovery_record):
        record['runtime_config'] = {'name': 'runtime-config', 'version': '8'}
        record['approved_template_hashes'][r.database_job] = [config_hash(expected, True, normalize_env=False, normalize_volumes=False)]
    current = cloud_volume_rewrite(expected)
    if drift == 'command': task(current, True)['containers'][0]['command'] = ['external']
    elif drift == 'pin':
        for record in (r.result, r.recovery_record): record['runtime_config']['version'] = '9'
    elif drift == 'no_history': task(current, True)['volumes'].pop(0)
    if drift:
        with pytest.raises(Blocked): recover_preparation(r, current)
        r.save.assert_not_called()
    else:
        recover_preparation(r, current)
        r.save.assert_called_once()
        assert r.result['credential_receipt'] == receipt
        assert r.result['runtime_config']['version'] == '8'
        assert preparation_hash(current) in r.recovery_record['approved_template_hashes'][r.database_job]


def test_secret_volume_readback_passes_without_cloud_cleanup(monkeypatch):
    r, _, mounted = fixture(monkeypatch)
    r.old[r.database_job] = volume_job(mounted)
    r.cloud.call.return_value = cloud_volume_rewrite(mounted)
    Generation(r).update_preparation([])
    assert len(r.cloud.call.call_args_list) == 2
    assert len(task(r.cloud.call.return_value, True)['volumes']) == 2



def test_nonsecret_definition_and_unused_secret(monkeypatch):
    _, _, mounted = fixture(monkeypatch)
    spec = task(mounted, True)
    spec['volumes'] = [{'name': 'data', 'emptyDir': {'medium': 'Memory'}}]
    actual = deepcopy(mounted)
    task(actual, True)['volumes'].append({'name': 'unused', 'secret': {'secretName': 'old'}})
    assert preparation_hash(mounted) == preparation_hash(actual)
    task(actual, True)['volumes'][0]['emptyDir']['medium'] = 'Disk'
    assert preparation_hash(mounted) != preparation_hash(actual)
