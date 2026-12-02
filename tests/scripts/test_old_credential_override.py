"""Recovery corrections preserve identity and fail closed before Job mutation."""
from copy import deepcopy
from urllib.error import HTTPError
from unittest.mock import Mock

import pytest

from scripts.ci.clean_bootstrap import authorize, manifest_digest
from scripts.ci.generation_credentials import Generation
from scripts.ci.llm_rollout import Blocked
from tests.scripts.test_unified_deployment import config


@pytest.fixture
def recovery(monkeypatch):
    for key, value in {
        'OLD_CREDENTIAL_VERSION_OVERRIDE': 'AGUI_OLD_B_URL=3',
        'DEPLOYMENT_MODE': 'clean-bootstrap', 'CLEAN_RECOVERY_OPERATION': '123',
        'GITHUB_EVENT_NAME': 'workflow_dispatch', 'GITHUB_RUN_ID': '456',
    }.items():
        monkeypatch.setenv(key, value)
    c = config()
    prior = {'intent': {'operation': '123'}, 'config_hash': manifest_digest(c),
             'phase_history': [{'phase': 'CREDENTIAL_RESOURCES_READY'}],
             'phase': 'RECOVERY_REQUIRED', 'database_operations': [],
             'old_credential_inventory': [
                 {'env': 'AGUI_OLD_A_URL', 'role': 'hermes_host', 'name': 'host', 'version': '1'},
                 {'env': 'AGUI_OLD_B_URL', 'role': 'hermes_llm_host_reader', 'name': 'llm-host', 'version': '2'}]}
    r = Mock(deployment_config=c, intent=prior['intent'], recovering=True,
             recovery_record=deepcopy(prior), result=deepcopy(prior),
             database_job=c['preparation']['databaseJob'])
    r.cloud.call.return_value = []
    g = Generation(r)
    g.receipt = Mock()
    g.receipt.read.side_effect = HTTPError('receipt', 404, 'not found', {}, None)
    cloud = Mock(return_value={'name': 'projects/p/secrets/llm-host/versions/3', 'state': 'ENABLED'})
    monkeypatch.setattr('scripts.ci.generation_credentials.gcloud', cloud)
    return g, r, cloud


def test_correction_persisted_before_remount_and_reused_without_input(recovery, monkeypatch):
    g, r, _cloud = recovery
    original = deepcopy(r.result)
    persisted = []
    r.save.side_effect = lambda: persisted.append(deepcopy(r.result))
    # Actual mount_old path, stopping at the existing update_preparation boundary.
    from scripts.ci.llm_rollout import task
    job = {'spec': {'template': {'spec': {'template': {'spec': {'containers': [{'env': []}]}}}}}}
    r.old = {r.database_job: job}
    updates = []
    def update(options):
        assert persisted[-1]['old_credential_inventory'][1]['version'] == '3'
        updates.extend(options)
    g.update_preparation = update
    g.mount_old()
    assert updates == ['--update-secrets=AGUI_OLD_A_URL=host:1,AGUI_OLD_B_URL=llm-host:3']
    corrected = r.result['old_credential_inventory'][1]
    assert corrected == {**original['old_credential_inventory'][1], 'version': '3'}
    assert r.recovery_record['old_credential_inventory'] == original['old_credential_inventory']
    assert r.result['intent'] == original['intent']
    assert r.result['config_hash'] == original['config_hash']
    assert r.result['old_credential_version_corrections'][0]['oldVersion'] == '2'
    assert r.result['old_credential_version_corrections'][0]['newVersion'] == '3'
    g.mount_old()
    assert len(r.result['old_credential_version_corrections']) == 1
    monkeypatch.delenv('OLD_CREDENTIAL_VERSION_OVERRIDE')
    g.mount_old()
    assert len(r.result['old_credential_version_corrections']) == 1
    assert updates[-1].endswith('AGUI_OLD_B_URL=llm-host:3')
    assert task(job, True)['containers'][0]['env'] == []


@pytest.mark.parametrize('mutation', [
    lambda g, r: setattr(r, 'recovering', False),
    lambda g, r: r.result.update(phase='DESTRUCTIVE_BOUNDARY'),
    lambda g, r: r.recovery_record['phase_history'].append({'phase': 'CREDENTIALS_PREPARED'}),
    lambda g, r: r.recovery_record.update(database_operations=[{'operation': 'isolate', 'status': 'STARTED'}]),
    lambda g, r: r.recovery_record.update(reset_commits={'host': {}}),
    lambda g, r: r.recovery_record.pop('database_operations'),
    lambda g, r: r.recovery_record.pop('phase_history'),
    lambda g, r: r.recovery_record.update(config_hash='other'),
    lambda g, r: r.result.update(old_credential_inventory=[]),
    lambda g, r: r.result['old_credential_inventory'][1].update(role='other'),
    lambda g, r: r.result['old_credential_inventory'][1].update(name='other'),
    lambda g, r: r.result['old_credential_inventory'][1].update(env='AGUI_OLD_Z_URL'),
    lambda g, r: r.cloud.call.configure_mock(return_value=[{'status': {'conditions': []}}]),
    lambda g, r: g.receipt.read.configure_mock(side_effect=None, return_value={}),
    lambda g, r: g.receipt.read.configure_mock(side_effect=HTTPError('receipt', 403, 'denied', {}, None)),
])
def test_unknown_or_destructive_state_rejected_before_resource_mutation(recovery, mutation):
    g, r, cloud = recovery
    mutation(g, r)
    before = deepcopy(r.result)
    with pytest.raises(Blocked):
        g.prepare()
    assert r.result == before
    cloud.assert_not_called()
    r.save.assert_not_called()
    r.phase.assert_not_called()


@pytest.mark.parametrize('value', ['AGUI_OLD_B_URL=latest', 'AGUI_OLD_B_URL=0', 'AGUI_OLD_B_URL=-1',
                                  'AGUI_OLD_B_URL=03', 'AGUI_OLD_B_URL=other:3',
                                  'AGUI_OLD_B_URL=3,AGUI_OLD_A_URL=4', 'NEW_ENV=3'])
def test_invalid_override_rejected(recovery, monkeypatch, value):
    g, r, cloud = recovery
    monkeypatch.setenv('OLD_CREDENTIAL_VERSION_OVERRIDE', value)
    with pytest.raises(Blocked):
        g.correct_old_version()
    cloud.assert_not_called()
    r.save.assert_not_called()


@pytest.mark.parametrize('response', [
    {'state': 'DISABLED', 'name': 'projects/p/secrets/llm-host/versions/3'},
    {'state': 'DESTROYED', 'name': 'projects/p/secrets/llm-host/versions/3'},
    {'state': 'ENABLED', 'name': 'projects/p/secrets/other/versions/3'},
    Blocked('RESOURCE_NOT_FOUND'),
])
def test_unavailable_version_rejected_without_saving(recovery, response):
    g, r, cloud = recovery
    if isinstance(response, Exception):
        cloud.side_effect = response
    else:
        cloud.return_value = response
    before = deepcopy(r.result)
    with pytest.raises(Blocked):
        g.correct_old_version()
    assert r.result == before
    r.save.assert_not_called()


def test_no_override_keeps_existing_behavior(recovery, monkeypatch):
    g, r, cloud = recovery
    monkeypatch.delenv('OLD_CREDENTIAL_VERSION_OVERRIDE')
    r.recovering = False
    g.correct_old_version()
    g.receipt.read.assert_not_called()
    cloud.assert_not_called()
    r.save.assert_not_called()


@pytest.mark.parametrize('mode,recovery', [('rolling-upgrade', '123'), ('clean-bootstrap', '')])
def test_authorization_rejects_override_outside_recovery(mode, recovery):
    with pytest.raises(Blocked, match='Recovery'):
        authorize({'DEPLOYMENT_MODE': mode, 'CLEAN_RECOVERY_OPERATION': recovery,
                   'GITHUB_EVENT_NAME': 'workflow_dispatch',
                   'OLD_CREDENTIAL_VERSION_OVERRIDE': 'AGUI_OLD_B_URL=3'})


def test_corrected_inventory_is_used_by_subsequent_recovery_bindings(tmp_path, monkeypatch):
    from scripts.ci.llm_rollout import SERVICES, config_hash, task
    from tests.scripts.test_clean_rollout import setup
    cloud, r = setup(tmp_path, monkeypatch)
    r.old = deepcopy(cloud.resources)
    r.recovering = True
    r.result['old_credential_inventory'] = [
        {'env': 'AGUI_OLD_HOST_URL', 'role': 'hermes_host', 'name': 'old-dsn', 'version': '3'}]
    r.result['old_credential_version_corrections'] = [
        {'credentialEnv': 'AGUI_OLD_HOST_URL', 'oldVersion': '1', 'newVersion': '3'}]
    r.recovery_record = {
        'old_application_accounts': ['old@copilotkit-agui.iam.gserviceaccount.com'],
        'approved_template_hashes': {},
        # Failure during validation never reached the old binding inventory save.
    }
    prep_env = task(r.old[r.database_job], True)['containers'][0]['env']
    next(e for e in prep_env if e['name'] == 'AGUI_OLD_HOST_URL')['valueFrom']['secretKeyRef']['key'] = '3'
    for name, resource in r.old.items():
        r.recovery_record['approved_template_hashes'][name] = [config_hash(resource, name not in SERVICES)]
    r.host_expected = deepcopy(r.old['hermes-host'])
    r.bindings()
    assert r.result['old_credential_bindings'] == [('old-dsn', '3')]
    assert r.database_credentials_ready
