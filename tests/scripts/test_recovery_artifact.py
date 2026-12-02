"""Pre-destructive recovery updates artifacts without changing durable identity."""
from copy import deepcopy
import json
import pytest
from scripts.ci.clean_bootstrap import recovery_artifact, manifest_digest
from scripts.ci.llm_rollout import Blocked
from scripts.ci.reuse_build import recovery_source
from tests.scripts.test_unified_deployment import config


@pytest.fixture
def case():
    configuration = config()
    intent = {'operation': '100', 'epoch': 'stable', 'source': 'a' * 40,
              'project': 'copilotkit-agui', 'database': 'hermes', 'instance': configuration['target']['instance']}
    manifest = {'commit': 'b' * 40, 'images': {'host_image': 'host@sha256:' + 'b'*64,
                 'runtime_image': 'runtime@sha256:' + 'b'*64}, 'offline_ci': {'verify': 'PASS'}}
    prior = {'intent': intent, 'manifest_digest': 'old', 'commit': 'a'*40,
             'images': {'host_image': 'old-host', 'runtime_image': 'old-runtime'},
             'config_hash': manifest_digest(configuration), 'database_operations': [],
             'phase_history': [{'phase': 'CREDENTIAL_RESOURCES_READY'}, {'phase': 'RECOVERY_REQUIRED'}]}
    env = {'SOURCE_RUN_ID': '200', 'CLEAN_RECOVERY_OPERATION': '100', 'GITHUB_RUN_ID': '300',
           'DEPLOYMENT_MODE': 'clean-bootstrap', 'GITHUB_EVENT_NAME': 'workflow_dispatch',
           'GITHUB_REF': 'refs/heads/main', 'DEPLOY_REQUESTED': 'true', 'AUTO_DEPLOY_ENABLED': 'true',
           'CONFIRM_RESET': 'RECOVER 100 copilotkit-agui/hermes', 'GCP_PROJECT_ID': 'copilotkit-agui',
           'GCP_BUILD_REGION': 'asia-east1', 'CLEAN_APPROVAL_VERIFIED': 'true', 'GITHUB_RUN_ATTEMPT': '1',
           'DEPLOYMENT_CONFIG': json.dumps(configuration)}
    return prior, manifest, intent, env


def test_updated_artifact_survives_another_failure_and_preserves_identity(case, monkeypatch):
    prior, manifest, intent, env = case
    updated = recovery_artifact(prior, manifest, intent, env)
    assert updated['intent'] == prior['intent']
    assert prior['manifest_digest'] == 'old'
    assert updated['original_manifest']['digest'] == 'old'
    assert updated['artifact_updates'][0]['new_source_run_id'] == '200'
    updated['result'] = 'RECOVERY_REQUIRED'
    env['SOURCE_RUN_ID'] = ''
    assert recovery_artifact(updated, manifest, intent, env) == updated
    monkeypatch.setattr('scripts.ci.clean_bootstrap.Journal.read', lambda self: updated)
    env['CLEAN_JOURNAL_BUCKET'] = 'fixture-bucket'
    assert recovery_source(env) == '200'
    manifest2 = deepcopy(manifest); manifest2['commit'] = 'c'*40
    env['SOURCE_RUN_ID'] = '400'
    again = recovery_artifact(updated, manifest2, intent, env)
    assert again['original_manifest'] == updated['original_manifest']
    assert len(again['artifact_updates']) == 2


@pytest.mark.parametrize('mutation', ['confirmation', 'config', 'target', 'boundary', 'reset', 'receipt', 'history', 'explicit'])
def test_unsafe_artifact_update_is_rejected(case, mutation):
    prior, manifest, intent, env = case
    requested = deepcopy(intent)
    if mutation == 'confirmation': env['CONFIRM_RESET'] = 'wrong'
    if mutation == 'config': prior['config_hash'] = 'wrong'
    if mutation == 'target': requested['instance'] = 'other'
    if mutation == 'boundary': prior['phase_history'].append({'phase': 'DESTRUCTIVE_BOUNDARY'})
    if mutation == 'reset': prior['database_operations'].append({'operation': 'reset-host', 'status': 'STARTED'})
    if mutation == 'receipt': prior['credential_receipt'] = {'operation': 'other'}
    if mutation == 'history': prior['phase_history'] = []
    if mutation == 'explicit': env['SOURCE_RUN_ID'] = ''
    with pytest.raises(Blocked): recovery_artifact(prior, manifest, requested, env)


def test_original_manifest_remains_usable_after_destructive_boundary(case):
    prior, manifest, intent, env = case
    prior.update(manifest_digest=manifest_digest(manifest), commit=manifest['commit'])
    prior['phase_history'].append({'phase': 'DESTRUCTIVE_BOUNDARY'})
    env['SOURCE_RUN_ID'] = ''
    assert recovery_artifact(prior, manifest, intent, env) == prior
