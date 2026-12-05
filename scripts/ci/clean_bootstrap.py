"""Explicit clean-mode authorization and durable create-only operation journal.

The journal is outside all reset schemas and uses GCS generation preconditions.
An interrupted operation requires forward recovery; never retry DROP from a rerun.
"""
import hashlib
import json
import os
import re
from urllib.error import HTTPError
from urllib.parse import quote, urlencode
from urllib.request import Request, urlopen
import subprocess
import uuid

from scripts.ci.llm_rollout import require

def requires_independent_approval(env):
    policy = env.get(
        'LLM_REQUIRE_INDEPENDENT_APPROVAL', 'true'
    ).strip().lower()

    require(
        policy in {'true', 'false'},
        'Invalid independent approval policy'
    )

    return policy == 'true'


def old_credential_override(env, mode=None):
    value = env.get('OLD_CREDENTIAL_VERSION_OVERRIDE', '')
    if not value:
        return None
    require((mode or env.get('DEPLOYMENT_MODE')) == 'clean-bootstrap'
            and env.get('CLEAN_RECOVERY_OPERATION')
            and env.get('GITHUB_EVENT_NAME') == 'workflow_dispatch',
            'Old credential override requires explicit clean Recovery')
    match = re.fullmatch(r'(AGUI_OLD_[A-Z]+_URL)=([1-9][0-9]*)', value)
    require(match is not None, 'Invalid old credential version override')
    return match.groups()


def authorize(env):
    mode = 'rolling-upgrade' if env.get('GITHUB_EVENT_NAME') == 'push' else env.get('DEPLOYMENT_MODE', 'rolling-upgrade')
    require(mode in {'rolling-upgrade', 'clean-bootstrap'}, 'Unknown deployment mode')
    old_credential_override(env, mode)
    if mode == 'clean-bootstrap':
        require(env.get('GITHUB_EVENT_NAME') == 'workflow_dispatch', 'Reset requires workflow_dispatch')
        require(env.get('GITHUB_REF') == 'refs/heads/main', 'Reset requires main')
        require(env.get('DEPLOY_REQUESTED') == 'true' and env.get('AUTO_DEPLOY_ENABLED') == 'true', 'Reset requires enabled explicit deployment')
        recovery = env.get('CLEAN_RECOVERY_OPERATION', '')
        require(not recovery or re.fullmatch(r'[0-9]+', recovery), 'Invalid recovery operation')
        confirmation = f'RECOVER {recovery} copilotkit-agui/hermes' if recovery else 'RESET copilotkit-agui/hermes'
        require(env.get('CONFIRM_RESET') == confirmation, 'Reset/recovery confirmation mismatch')
        require(env.get('GCP_PROJECT_ID') == 'copilotkit-agui' and env.get('GCP_BUILD_REGION') == 'asia-east1', 'Reset target mismatch')
        if requires_independent_approval(env):
            require(
                env.get('CLEAN_APPROVAL_VERIFIED') == 'true',
                'Independent reset approval evidence missing'
            )        
        require(env.get('GITHUB_RUN_ATTEMPT') == '1', 'Clean workflow reruns require dedicated forward recovery')
    return mode


class Journal:
    def __init__(self, bucket, operation, token):
        require(re.fullmatch(r'[a-z0-9][a-z0-9._-]{1,220}[a-z0-9]', bucket or ''), 'Journal bucket required')
        require(re.fullmatch(r'[0-9]+', operation or ''), 'Invalid operation ID')
        self.bucket, self.operation, self.token = bucket, operation, token
        self.generation = 0
        self.name = 'deployment-journal/clean/' + operation + '.json'

    def read(self):
        request = Request(f'https://storage.googleapis.com/storage/v1/b/{self.bucket}/o/{quote(self.name, safe="")}?alt=media',
                          headers={'Authorization': 'Bearer ' + self.token()})
        with urlopen(request, timeout=30) as response:
            self.generation = int(response.headers['x-goog-generation'])
            return json.load(response)

    def write(self, value):
        params = urlencode({'uploadType': 'media', 'name': self.name, 'ifGenerationMatch': self.generation})
        request = Request(f'https://storage.googleapis.com/upload/storage/v1/b/{self.bucket}/o?{params}',
            data=json.dumps(value, sort_keys=True).encode(), method='POST',
            headers={'Authorization': 'Bearer ' + self.token(), 'Content-Type': 'application/json'})
        try:
            with urlopen(request, timeout=30) as response:
                self.generation = int(json.load(response)['generation'])
        except HTTPError as error:
            require(False, 'Journal write rejected (' + str(error.code) + '); recovery required')


def intent(env, manifest):
    require(re.fullmatch(r'copilotkit-agui:asia-east1:[a-z][a-z0-9-]+', env.get('CLEAN_SQL_INSTANCE', '')), 'Expected Cloud SQL instance required')
    return {'operation': env['GITHUB_RUN_ID'], 'epoch': str(uuid.uuid4()), 'project': 'copilotkit-agui',
            'database': 'hermes', 'instance': env['CLEAN_SQL_INSTANCE'], 'source': manifest['commit']}


def access_token():
    return subprocess.check_output(['gcloud', 'auth', 'print-access-token'], text=True, encoding='utf-8', timeout=30).strip()



def verify_approval(env):
    """Apply the configured clean deployment approval policy."""

    if (
        env.get('GITHUB_EVENT_NAME') != 'workflow_dispatch'
        or env.get('DEPLOYMENT_MODE') != 'clean-bootstrap'
    ):
        return

    env.pop('CLEAN_APPROVAL_VERIFIED', None)

    if not requires_independent_approval(env):
        print(
            'Clean bootstrap authorization policy: '
            'single-operator, independent review not required',
            flush=True
        )
        return

    result = subprocess.check_output(
        [
            'gh',
            'api',
            f"repos/{env['GITHUB_REPOSITORY']}/actions/runs/"
            f"{env['GITHUB_RUN_ID']}/approvals"
        ],
        text=True,
        encoding='utf-8',
        timeout=30
    )

    records = json.loads(result)

    require(
        any(
            r.get('state') == 'approved'
            and r.get('user', {}).get('login')
                != env.get('GITHUB_ACTOR')
            and any(
                e.get('name') == 'llm-deploy'
                for e in r.get('environments', [])
            )
            for r in records
        ),
        'llm-deploy requires an independent environment reviewer; '
        'configure required reviewers and prevent self-review'
    )

    env['CLEAN_APPROVAL_VERIFIED'] = 'true'

    print(
        'Clean bootstrap authorization policy: '
        'independent review verified',
        flush=True
    )



def manifest_digest(manifest):
    return hashlib.sha256(json.dumps(manifest, sort_keys=True, separators=(',', ':')).encode()).hexdigest()


def cloudsql_bindings(resource):
    """Cloud Run v1 places Job execution annotations above the task template."""
    template = resource.get('spec', {}).get('template', {})
    annotations = [template.get('metadata', {}).get('annotations', {}),
                   template.get('spec', {}).get('template', {}).get('metadata', {}).get('annotations', {})]
    return {name for annotation in annotations for name in
            annotation.get('run.googleapis.com/cloudsql-instances', '').split(',') if name}


def recovery_artifact(prior, manifest, requested_intent, env):
    """Adopt only a verified pre-destructive artifact; identity remains immutable."""
    from datetime import datetime, UTC
    from scripts.ci.deployment_config import parse
    from pathlib import Path
    from copy import deepcopy
    require(prior.get('result') != 'ABANDONED' and not prior.get('abandonment'),
            'Abandoned operation or Abandon intent cannot be recovered')
    record = deepcopy(prior)
    require(all(prior['intent'].get(k) == requested_intent[k]
                for k in ('project', 'database', 'instance')), 'Recovery target mismatch')
    digest = manifest_digest(manifest)
    if prior['manifest_digest'] == digest:
        require(prior.get('commit', prior['intent']['source']) == manifest['commit'], 'Recovery source mismatch')
        return record
    require(env.get('SOURCE_RUN_ID'), 'Recovery must use original verified manifest unless source_run_id is explicit')
    authorize(env)
    raw = env.get("DEPLOYMENT_CONFIG", "")
    require(raw, "Recovery configuration required")
    config = parse(json.loads(raw) if raw.lstrip().startswith("{") else json.loads(Path(raw).read_text(encoding="utf-8-sig")))
    require(prior.get('config_hash') == manifest_digest(config), 'Recovery configuration hash mismatch')
    require_pre_destructive_history(prior)
    receipt = prior.get('credential_receipt')
    require(not receipt or (receipt.get('operation') == prior['intent']['operation']
                           and receipt.get('configHash') == prior['config_hash']), 'Recovery credential receipt mismatch')
    record.setdefault('original_manifest', {'digest': prior['manifest_digest'], 'commit': prior.get('commit', prior['intent']['source']),
                                          'images': prior['images'], 'source_run_id': prior.get('effective_source_run_id', prior['intent']['operation'])})
    record.setdefault('artifact_updates', []).append({
        'previous_manifest_digest': prior['manifest_digest'], 'previous_images': prior['images'],
        'new_manifest_digest': digest, 'new_images': manifest['images'], 'new_source_commit': manifest['commit'],
        'original_source_run_id': record['original_manifest']['source_run_id'],
        'new_source_run_id': env['SOURCE_RUN_ID'], 'recovery_run_id': env['GITHUB_RUN_ID'],
        'updated_at': datetime.now(UTC).isoformat()})
    record.update(manifest_digest=digest, effective_source_run_id=env['SOURCE_RUN_ID'],
                  commit=manifest['commit'], images=manifest['images'], tests=manifest['offline_ci'])
    return record


def require_pre_destructive_history(record, abandoning=False):
    """Allowlist pre-reset history; absence of a reset commit is insufficient."""
    safe_operations = {'reset-preflight', 'isolate', 'verify-isolation', 'recovery-check', 'seal'}
    safe_phases = {'GENERATION_INTENT', 'INTENT', 'RECOVERY_INTENT', 'MAINTENANCE_INTENT',
                   'CREDENTIAL_RESOURCES_INTENT', 'CREDENTIAL_RESOURCES_READY', 'CREDENTIALS_PREPARED',
                   'RECOVERY_REQUIRED', 'FAILED_SAFE', 'MAINTENANCE_HANDOFF_INTENT'}
    safe_phases.update(command + suffix for command in safe_operations for suffix in ('-intent', '-complete'))
    if abandoning:
        safe_phases.update({'ABANDON_INTENT', 'ABANDONED'})
    history = record.get('phase_history')
    require(isinstance(history, list) and history and
            any(p.get('phase') == 'CREDENTIAL_RESOURCES_READY' for p in history),
            'Pre-destructive credential preparation history missing')
    require((not abandoning or record.get('phase') in safe_phases) and
            all(p.get('phase') in safe_phases for p in history), 'Unknown or destructive phase history')
    operations = record.get('database_operations', None if abandoning else [])
    require(isinstance(operations, list) and
            all(op.get('operation') in safe_operations and (not abandoning or op.get('status') in {'STARTED', 'PASS'})
                for op in operations), 'Unknown or destructive database operation history')
    require(not any(record.get(k) for k in ('reset_commits', 'reset_intent', 'reset_intents',
            'attempted_candidates', 'revisions', 'attempted_traffic', 'traffic_changes', 'traffic_switches')),
            'Destructive reset, candidate or traffic history present')
