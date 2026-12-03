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
    import json
    from pathlib import Path
    # Sanitized history from Recovery 47137093100 / operation 46551794400.
    history = json.loads((Path(__file__).parent / 'fixtures/old_credential_recovery.json').read_text())
    for record in (r.recovery_record, r.result):
        record.update(deepcopy(history))
    terminal = {'status': {'conditions': [{'type': 'Completed', 'status': 'False'}]}}
    r.cloud.call.side_effect = lambda *args: deepcopy(terminal) if args[2] == 'describe' else []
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
    assert r.result['phase_history'] == original['phase_history']
    assert r.result['database_operations'] == original['database_operations']
    assert all('create' not in call.args and 'add' not in call.args for call in _cloud.call_args_list)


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


@pytest.mark.parametrize('mutation,reason', [
    (lambda r: r.recovery_record.update(reset_commits={'host': {}}), 'reset_commits'),
    (lambda r: r.recovery_record.update(credential_receipt={}), 'credential_receipt'),
    (lambda r: r.recovery_record.update(credential_binding_inventory={}), 'credential_binding_inventory'),
    (lambda r: r.recovery_record['phase_history'].append({'phase': 'seal-intent'}), 'containment intent'),
    (lambda r: r.recovery_record.update(database_operations=[{'operation': 'seal', 'status': 'PASS'}]), 'database operation'),
    (lambda r: r.recovery_record.update(database_operations=[{'operation': 'reset-host', 'status': 'STARTED'}]), 'database operation'),
    (lambda r: r.recovery_record.update(database_operations=[{'operation': 'seal', 'status': 'UNKNOWN'}]), 'database operation'),
])
def test_correction_rejection_identifies_unsafe_evidence(recovery, mutation, reason):
    g, r, cloud = recovery
    mutation(r)
    with pytest.raises(Blocked, match=reason):
        g.correct_old_version()
    cloud.assert_not_called()
    r.save.assert_not_called()


@pytest.mark.parametrize('source', ['list', 'recorded', 'current'])
def test_live_execution_must_be_terminal_even_if_journal_says_failed(recovery, source):
    g, r, cloud = recovery
    entry = {'job': r.database_job, 'execution': 'still-running', 'status': 'FAILED'}
    r.recovery_record['executions'] = [entry] if source == 'recorded' else []
    r.result['executions'] = [entry] if source == 'current' else []
    live = {'metadata': {'name': 'still-running'}, 'status': {'conditions': []}}
    r.cloud.call.side_effect = lambda *args: live if args[2] == 'describe' else ([live] if source == 'list' else [])
    with pytest.raises(Blocked, match='nonterminal or unknown Preparation execution: still-running'):
        g.correct_old_version()
    cloud.assert_not_called()
    g.receipt.read.assert_not_called()


def test_correction_cas_failure_prevents_preparation_mutation(recovery):
    g, r, cloud = recovery
    r.save.side_effect = Blocked('Journal CAS conflict')
    g.update_preparation = Mock()
    with pytest.raises(Blocked, match='Journal CAS conflict'):
        g.mount_old()
    g.update_preparation.assert_not_called()
    assert [call.args[:3] for call in cloud.call_args_list] == [('secrets', 'versions', 'describe')]
