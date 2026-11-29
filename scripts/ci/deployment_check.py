"""Read-only adoption/inventory check. Never creates roles, Secrets, Jobs or state."""
import argparse
import json
import os
from scripts.ci.deployment_config import load, verify_templates
from scripts.ci.deployment_state import DeploymentState
from scripts.ci.llm_rollout import Cloud, SERVICES, JOBS
from scripts.ci.clean_bootstrap import manifest_digest


def inspect(config, cloud, state):
    if state.record.get('pending'):
        return {'status': 'RECOVERY_PENDING', 'pending': state.record['pending'], 'config_hash': manifest_digest(config)}
    names = [*SERVICES, *JOBS, config['preparation']['databaseJob'], config['preparation']['hostJob']]
    resources = {n: cloud.call('services' if n in SERVICES else 'jobs', 'describe', n) for n in names}
    verify_templates(config, resources, state.active)
    return {'status': ('CLEAN_DEPLOYED' if state.active.get('mode') == 'clean-bootstrap' else 'ROLLING_ACTIVE') if state.active else 'UNPROVISIONED_OR_LEGACY',
            'config_hash': manifest_digest(config), 'active': state.active,
            'next': 'rolling-upgrade' if state.active else 'approved clean-bootstrap; preparation functions must be installed'}


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.parse_args()
    config = load(os.environ)
    cloud = Cloud(config['target']['project'], config['target']['region'], os.environ['GCP_SMOKE_SERVICE_ACCOUNT'])
    try:
        state = DeploymentState(config, '1', inspect_only=True)
        print(json.dumps(inspect(config, cloud, state), indent=2))
    except Exception as error:  # health: allow BLE001 -- CLI boundary reports sanitized provider failure without credential-bearing templates
        # Do not expose API payloads/credential-bearing templates.
        from scripts.ci.llm_rollout import Blocked
        print(json.dumps({'status': 'RECOVERY_PENDING_OR_PARTIAL', 'reason': str(error) if isinstance(error, Blocked) else type(error).__name__}))
        raise SystemExit(1) from None


if __name__ == '__main__':
    main()
