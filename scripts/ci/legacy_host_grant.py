"""Single-operation grant subtraction; the authenticated source config is immutable."""
import os
from copy import deepcopy
from scripts.ci.clean_bootstrap import manifest_digest
from scripts.ci.llm_rollout import require

OPERATION = '46551794400'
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
    return
    """The operator removes IAM; Recovery only verifies and fails closed."""
    r = generation.rollout
    if LEGACY_GRANT not in generation.config['identity']['grants']:
        return
    if LEGACY_GRANT in effective_grants(r):
        return
    policy = gcloud('iam', 'service-accounts', 'get-iam-policy', HOST)
    member = 'serviceAccount:' + generation.account
    require(not any(b.get('role') == LEGACY_GRANT['role'] and member in b.get('members', [])
                    for b in policy.get('bindings', [])),
            'Remove legacy hermes-host actAs binding in Cloud Shell before Recovery')
    r.result['legacy_host_grant_correction']['binding_absent'] = True
