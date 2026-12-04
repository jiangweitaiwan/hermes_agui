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
    operation = getattr(rollout, 'intent', {}).get('operation')
    if not (getattr(rollout, 'recovering', False) is True and operation == OPERATION
            and LEGACY_GRANT in grants):
        return deepcopy(grants)
    require(os.environ.get('CLEAN_RECOVERY_OPERATION') == OPERATION,
            'Legacy host grant Recovery operation mismatch')
    require(config['identity']['prefix'] == 'hermes-app', 'Legacy host grant Generation prefix mismatch')
    digest = manifest_digest(config)
    require(grants.count(LEGACY_GRANT) == 1, 'Legacy host grant must be unique')
    for record in (rollout.recovery_record, rollout.result):
        require(record.get('intent') == rollout.intent and record.get('config_hash') == digest,
                'Legacy host grant Journal intent/config mismatch')
        receipt = record.get('credential_receipt')
        require(isinstance(receipt, dict) and receipt.get('operation') == OPERATION
                and receipt.get('configHash') == digest,
                'Legacy host grant requires original credential receipt')
    require(rollout.recovery_record['credential_receipt'] == rollout.result['credential_receipt'],
            'Legacy host grant Journal receipt mismatch')
    result = [deepcopy(g) for g in grants if g != LEGACY_GRANT]
    rollout.result['legacy_host_grant_correction'] = {
        'operation': OPERATION, 'original_config_hash': digest,
        'excluded_grant': deepcopy(LEGACY_GRANT), 'effective_grants': result}
    return result


def verify_host_binding_absent(generation, gcloud):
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
