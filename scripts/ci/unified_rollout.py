"""Shared configuration, active state and restoration hooks for both orchestrators."""
import os
from scripts.ci.clean_bootstrap import manifest_digest
from scripts.ci.deployment_config import verify_templates
from scripts.ci.deployment_state import DeploymentState
from scripts.ci.llm_rollout import require, task, JOBS, config_hash, approved_config


def capture_resource_states(rollout):
    states = rollout.result.get('original_queues')
    if states is None:
        states = {n: rollout.queues.call('describe', n).get('state') for n in rollout.queues.names}
        require(all(s in {'RUNNING', 'PAUSED'} for s in states.values()), 'Unknown queue state')
        rollout.result['original_queues'] = states
    rollout.queues.original_states = states


def preflight(rollout):
    config = getattr(rollout, 'deployment_config', None)
    if not config:
        return
    operation = getattr(rollout, 'intent', {}).get('operation', os.environ['GITHUB_RUN_ID'])
    if not getattr(rollout, 'deployment_state', None):
        rollout.deployment_state = DeploymentState(config, operation, getattr(rollout, 'recovering', False))
    require(getattr(rollout, 'clean', False) or not rollout.deployment_state.record.get('maintenance_handoff'),
            'Rolling Upgrade cannot consume maintenance handoff')
    active = rollout.deployment_state.active
    if getattr(rollout, 'recovering', False):
        approved = rollout.recovery_record.get('approved_template_hashes', {})
        for name, resource in rollout.old.items():
            if not approved_config(resource, name not in ('hermes-host', 'hermes-runtime', 'hermes-worker'), approved.get(name, [])):
                require(name == config['preparation']['databaseJob'], 'Recovery template drift: ' + name)
                from scripts.ci.generation_credentials import recover_preparation
                recover_preparation(rollout, resource)
    elif getattr(rollout, 'clean', False):
        rollout.result['approved_template_hashes'] = {name: [config_hash(resource, name not in ('hermes-host', 'hermes-runtime', 'hermes-worker'))] for name, resource in rollout.old.items()}
    verify_templates(config, rollout.old, None if getattr(rollout, 'recovering', False) else active)
    if getattr(rollout, 'recovering', False):
        require(rollout.recovery_record.get('config_hash') == manifest_digest(config), 'Recovery configuration hash mismatch')
    rollout.result['config_hash'] = manifest_digest(config)
    if not getattr(rollout, 'clean', False):
        require(active, 'NEEDS_CLEAN_BOOTSTRAP: no committed active bindings; run read-only adoption check')
        rollout.result['credential_binding_inventory'] = active['bindings']
    from scripts.ci.deployment_security import journal_boundary
    accounts = {task(rollout.old[n], n in JOBS)['serviceAccountName'] for n in config['applications']}
    journal_boundary(config['journal']['bucket'], accounts, operation)
    # Lease identifies the operation's original release; execution artifacts may advance.
    rollout.deployment_state.acquire(getattr(rollout, 'intent', {}).get('source', rollout.manifest['commit']))
    rollout.save()


def commit(rollout):
    state = getattr(rollout, 'deployment_state', None)
    if not state:
        return
    # Independently read back actual identities and pinned credential references.
    for name in rollout.deployment_config['applications']:
        current = rollout.cloud.call('jobs' if name in JOBS else 'services', 'describe', name)
        rollout.old[name] = current
    bindings = rollout.result['credential_binding_inventory']
    verify_templates(rollout.deployment_config, rollout.old, {'bindings': bindings})
    if getattr(rollout, 'clean', False):
        receipt = rollout.result['credential_receipt']
        roles, epoch = receipt['roles'], rollout.intent['epoch']
    else:
        roles, epoch = state.active['roles'], state.active['epoch']
    state.commit(rollout.manifest['commit'], rollout.manifest['images'], bindings, roles, epoch,
                 mode='clean-bootstrap' if getattr(rollout, 'clean', False) else 'rolling-upgrade',
                 retired_accounts=rollout.result.get('old_application_accounts', []))
    rollout.result['effective_bindings_hash'] = manifest_digest(bindings)
    rollout.save()
