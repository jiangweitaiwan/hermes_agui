"""Image reuse rejects failed gates and incompatible tracked changes."""
import subprocess

import pytest

from scripts.ci.llm_rollout import Blocked
from scripts.ci import reuse_build as reuse
from scripts.ci.rollout_policy import check


@pytest.fixture
def source():
    return {'repository': {'full_name': 'owner/repo'}, 'workflow_id': 1,
            'head_branch': 'main', 'head_sha': 'a' * 40, 'run_attempt': 1,
            'conclusion': 'failure'}


def request_for(source, failed=None):
    def request(path):
        if '/jobs?' in path:
            return {'jobs': [{'name': name, 'conclusion': 'failure' if name == failed else 'success'}
                             for name in ('ci / verify', 'build')]}
        if '/artifacts?' in path:
            return {'artifacts': [{'name': 'llm-release-manifest', 'expired': False}]}
        if '/workflows/' in path:
            return {'id': 1}
        return source
    return request


def test_failed_deploy_with_successful_build_is_reusable(source):
    reuse.validate_source('123', {'commit': 'a' * 40}, 'owner/repo', request_for(source))


@pytest.mark.parametrize('failed', ['ci / verify', 'build'])
def test_failed_gate_is_rejected(source, failed):
    with pytest.raises(Blocked, match='must succeed'):
        reuse.validate_source('123', {'commit': 'a' * 40}, 'owner/repo', request_for(source, failed))


@pytest.mark.parametrize('field,value', [('head_branch', 'feature'), ('workflow_id', 2),
                                         ('head_sha', 'b' * 40),
                                         ('repository', {'full_name': 'other/repo'})])
def test_source_identity_is_bound(source, field, value):
    source[field] = value
    with pytest.raises(Blocked):
        reuse.validate_source('123', {'commit': 'a' * 40}, 'owner/repo', request_for(source))


@pytest.mark.parametrize('name', ['hermes_agui/host.py', 'deploy/gcp/migration.sql',
                                  'scripts/ci/llm_offline_ci.sh', 'scripts/ci/source_identity.py',
                                  'scripts/ci/rollout_policy.py', 'Dockerfile.agui', 'uv.lock'])
def test_build_inputs_are_not_allowed(name):
    assert not reuse.allowed(name)


@pytest.mark.parametrize('recovery', [False, True])
@pytest.mark.parametrize('path,accepted', [('scripts/ci/llm_rollout.py', True),
                                          ('scripts/ci/unified_rollout.py', True),
                                          ('hermes_agui/host.py', False)])
def test_tracked_commit_compatibility(tmp_path, monkeypatch, path, accepted, recovery):
    def git(*args):
        return subprocess.check_output(['git', '-C', str(tmp_path), *args], text=True).strip()
    git('init')
    git('config', 'user.email', 'test@example.com')
    git('config', 'user.name', 'Test')
    (tmp_path / 'initial').write_text('initial')
    git('add', '.')
    git('commit', '-m', 'source')
    source = git('rev-parse', 'HEAD')
    manifest = {'commit': source, 'policy': check(tmp_path, source)}
    file = tmp_path / path
    file.parent.mkdir(parents=True)
    file.write_text('change')
    git('add', '.')
    git('commit', '-m', 'deployment')
    target = git('rev-parse', 'HEAD')
    env = {'SOURCE_RUN_ID': '123', 'GITHUB_EVENT_NAME': 'workflow_dispatch',
           'GITHUB_REF': 'refs/heads/main', 'GITHUB_REPOSITORY': 'owner/repo', 'GITHUB_SHA': target}
    if recovery:
        env.update(SOURCE_RUN_ID='', CLEAN_RECOVERY_OPERATION='123', DEPLOYMENT_MODE='clean-bootstrap')
    monkeypatch.setattr(reuse, 'validate_source', lambda *args: None)
    monkeypatch.setattr(reuse, 'recovery_source', lambda env: env['CLEAN_RECOVERY_OPERATION'])
    if accepted:
        report = reuse.validate_reuse(env, manifest, tmp_path)
        assert report['image_source_commit'] == source
        assert report['deployment_commit'] == target
        assert manifest['commit'] == source
        env['SOURCE_RUN_ID'] = '123'
        env['CLEAN_RECOVERY_OPERATION'] = '456'
        env['DEPLOYMENT_MODE'] = 'clean-bootstrap'
        assert reuse.validate_reuse(env, manifest, tmp_path)['source_run_id'] == '123'
    else:
        with pytest.raises(Blocked, match='Full Pipeline'):
            reuse.validate_reuse(env, manifest, tmp_path)


def test_stale_deployment_main_is_rejected(monkeypatch):
    from scripts.ci import llm_rollout
    monkeypatch.setenv('GITHUB_REPOSITORY', 'owner/repo')
    monkeypatch.setattr(llm_rollout.subprocess, 'check_output', lambda *a, **k: 'new-tip\n')
    with pytest.raises(Blocked, match='Stale main'):
        llm_rollout.verify_main_tip('old-deployment')
