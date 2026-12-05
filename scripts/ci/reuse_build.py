"""Validate image reuse without changing the source release evidence."""
import json
import re
import subprocess
from pathlib import Path

from scripts.ci.llm_rollout import require
from scripts.ci.rollout_policy import check

# Build/gate producers (source_identity, migration_gate, rollout_policy, etc.)
# deliberately stay outside this list, even though they live in scripts/ci.
DEPLOY_FILES = {
    'clean_bootstrap.py',
    'clean_rollout.py',
    'database_rollout.py',
    'deployment_config.py',
    'event_queues.py',
    'llm_rollout.py',
    'reuse_build.py',
    'deploy_llm_cloud_run.sh',
    'generation_credentials.py',
    'unified_rollout.py',
    'legacy_host_grant.py',
    'deployment_security.py',
    'secret_volumes.py',
}


def allowed(name):
    return (
        name == '.github/workflows/llm-images.yml'
        or name in {
            'scripts/ci/' + file
            for file in DEPLOY_FILES
        }
        or (
            name.startswith('tests/scripts/')
            and name.endswith('.py')
        )
        or (
            name.startswith('tests/scripts/fixtures/')
            and name.endswith('.json')
        )
        or (
            name.startswith('docs/')
            and name.endswith('.md')
        )
    )

def api(path):
    return json.loads(subprocess.check_output(
        ['gh', 'api', path], text=True, encoding='utf-8', timeout=30))


def validate_source(run_id, manifest, repository, request=api):
    require(re.fullmatch(r'[1-9][0-9]*', run_id), 'Invalid source_run_id')
    base = f'repos/{repository}/actions'
    run = request(f'{base}/runs/{run_id}')
    workflow = request(f'{base}/workflows/llm-images.yml')
    require(run['repository']['full_name'] == repository, 'Source repository mismatch')
    require(run['workflow_id'] == workflow['id'], 'Source workflow mismatch')
    require(run['head_branch'] == 'main', 'Source branch must be main')
    require(run['head_sha'] == manifest['commit'], 'Manifest/source run commit mismatch')
    attempt = run['run_attempt']
    jobs = []
    page = 1
    while True:
        batch = request(f'{base}/runs/{run_id}/attempts/{attempt}/jobs?per_page=100&page={page}')['jobs']
        jobs.extend(batch)
        if len(batch) < 100:
            break
        page += 1
    for name in ('ci / verify', 'build'):
        matches = [job for job in jobs if job['name'] == name]
        require(len(matches) == 1 and matches[0]['conclusion'] == 'success',
                f'Source {name} must succeed')
    artifacts = []
    page = 1
    while True:
        batch = request(f'{base}/runs/{run_id}/artifacts?per_page=100&page={page}')['artifacts']
        artifacts.extend(batch)
        if len(batch) < 100:
            break
        page += 1
    require(any(a['name'] == 'llm-release-manifest' and not a['expired'] for a in artifacts),
            'Source release manifest artifact missing or expired')


def validate_reuse(env, manifest, root=Path('.')):
    recovery = env.get('CLEAN_RECOVERY_OPERATION', '')
    source_run = env.get('SOURCE_RUN_ID', '')
    require(not recovery or env.get('DEPLOYMENT_MODE') == 'clean-bootstrap',
            'Recovery requires clean-bootstrap')
    run_id = source_run or recovery_source(env)
    require(env.get('GITHUB_EVENT_NAME') == 'workflow_dispatch' and
            env.get('GITHUB_REF') == 'refs/heads/main', 'Image reuse requires manual main dispatch')
    validate_source(run_id, manifest, env['GITHUB_REPOSITORY'])
    source, target = manifest['commit'], env['GITHUB_SHA']
    require(re.fullmatch(r'[a-f0-9]{40}', source) and re.fullmatch(r'[a-f0-9]{40}', target),
            'Invalid commit identity')
    def git(*args):
        return subprocess.check_output(['git', '-C', str(root), *args], timeout=30)
    require(git('rev-parse', 'HEAD').decode().strip() == target, 'Deployment checkout mismatch')
    git('merge-base', '--is-ancestor', source, target)
    paths = git('diff', '--no-renames', '--name-only', '-z', source, target).decode().split('\0')
    incompatible = [
        name for name in paths
        if name and not allowed(name)
    ]
    require(
        not incompatible,
        'Image-incompatible changes; run the Full Pipeline:\n'
        + '\n'.join(incompatible)
    )
    # Recompute source evidence in an isolated tracked checkout. Current policy
    # must independently match; never substitute current evidence into the manifest.
    import tempfile
    with tempfile.TemporaryDirectory() as directory:
        checkout = Path(directory) / 'source'
        git('worktree', 'add', '--detach', str(checkout), source)
        try:
            require(check(checkout, manifest['policy']['baseline']) == manifest['policy'],
                    'Source policy evidence mismatch')
        finally:
            git('worktree', 'remove', '--force', str(checkout))
    require(check(root.resolve(), manifest['policy']['baseline']) == manifest['policy'],
            'Deployment policy evidence mismatch')
    return {'pipeline_mode': 'deploy-only', 'source_run_id': run_id,
            'image_source_commit': source, 'deployment_commit': target}


def recovery_source(env):
    """Resolve the CAS-journaled artifact; legacy journals use the original build."""
    from scripts.ci.clean_bootstrap import Journal, access_token
    operation = env.get('CLEAN_RECOVERY_OPERATION')
    if not operation:
        return env['GITHUB_RUN_ID']
    record = Journal(env['CLEAN_JOURNAL_BUCKET'], operation, access_token).read()
    return record.get('effective_source_run_id', operation)


if __name__ == '__main__':
    import os
    from scripts.ci.deployment_config import load
    load(os.environ)
    print(os.environ.get('SOURCE_RUN_ID') or recovery_source(os.environ))
