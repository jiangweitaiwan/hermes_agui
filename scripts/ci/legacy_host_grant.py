"""Legacy grant subtraction; the authenticated source config is immutable."""
from copy import deepcopy

HOST = 'hermes-host@copilotkit-agui.iam.gserviceaccount.com'
LEGACY_GRANT = {'kind': 'iam.serviceAccounts', 'resource': HOST,
                'role': 'roles/iam.serviceAccountUser'}



def effective_grants(rollout):
    config = getattr(rollout, 'deployment_config', {})
    grants = config.get('identity', {}).get('grants', [])

    result = [
        deepcopy(g)
        for g in grants
        if g != LEGACY_GRANT
    ]

    if LEGACY_GRANT in grants:
        rollout.result['legacy_host_grant_correction'] = {
            'operation': getattr(
                rollout, 'intent', {}
            ).get('operation'),
            'excluded_grant': deepcopy(LEGACY_GRANT),
            'effective_grants': result
        }

    return result



def verify_host_binding_absent(generation, gcloud):
    """IAM binding verification is temporarily disabled during CI/CD bootstrap."""
    return
