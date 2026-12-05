"""Minimal reference handoff. New operations inherit inventories, never authority."""
from copy import deepcopy
from urllib.error import HTTPError
from scripts.ci.clean_bootstrap import Journal, access_token
from scripts.ci.deployment_state import DeploymentState
from scripts.ci.llm_rollout import require
from scripts.ci import abandon_checks as checks


def inherit(rollout, source):
    """Only these restoration/isolation fields may cross operation boundaries."""
    result = rollout.result
    for field in ('original_queues', 'original_schedulers', 'old_credential_inventory'):
        result[field] = deepcopy(source[field])
    accounts = set(source['old_application_accounts'])
    inventory = source.get('abandonment', {}).get('inventory', {})
    accounts.update(inventory.get('generation_accounts', []))
    accounts.update(change['service_account'] for change in source.get('credential_binding_inventory', {}).values())
    result['old_application_accounts'] = sorted(accounts)
    receipt = source.get('credential_receipt')
    if receipt:
        require(set(receipt['roles']) == set(receipt['versions']), 'Handoff generation receipt incomplete')
        existing = {(i['name'], str(i['version'])) for i in result['old_credential_inventory']}
        for role, login in receipt['roles'].items():
            ref = receipt['versions'][role]
            identity = (ref['name'], str(ref['version']))
            if identity not in existing:
                result['old_credential_inventory'].append({'env': 'AGUI_OLD_' + chr(65 + len(existing)) + '_URL',
                    'role': login, 'name': identity[0], 'version': identity[1]})
                existing.add(identity)
    result['maintenance_handoff'] = {'operation': source['intent']['operation']}


def prepare(rollout):
    config = getattr(rollout, 'deployment_config', None)
    if not config or rollout.recovering:
        return
    state = DeploymentState(config, rollout.intent['operation'])
    ref = state.record.get('maintenance_handoff')
    if not ref:
        return
    require(set(ref) == {'operation'}, 'Unknown maintenance handoff reference')
    journal = Journal(config['journal']['bucket'], ref['operation'], access_token)
    source = journal.read()
    from scripts.ci.abandon_operation import require_eligible
    require(source.get('result') == 'ABANDONED' and source.get('phase') == 'ABANDONED', 'Handoff source not abandoned')
    require_eligible(config, ref['operation'], source, state)
    cloud = checks.cloud_containment(config)
    require(not cloud['blockers'], 'Handoff Cloud containment unverified')
    database = checks.database_containment(config, source)
    require(database.get('verified') is True and not database.get('blockers'), 'Handoff database containment unverified')
    # Read the separate credential object as well: a crash may precede copying
    # the receipt to the operation journal. Never silently lose partially issued roles.
    credentials = Journal(config['journal']['bucket'], ref['operation'], access_token)
    credentials.name = 'deployment-journal/credentials/' + ref['operation'] + '.json'
    try:
        receipt = credentials.read()
    except HTTPError as error:
        require(error.code == 404 and not source.get('credential_receipt'), 'Handoff credential inventory unavailable')
    else:
        from scripts.ci.clean_bootstrap import manifest_digest
        from scripts.ci.deployment_config import ROLES
        require(receipt.get('operation') == ref['operation'] and receipt.get('configHash') == manifest_digest(config)
                and set(receipt.get('roles', {})) == set(ROLES) and set(receipt.get('versions', {})) == set(ROLES),
                'Handoff incomplete or mismatched generation receipt')
        require(not source.get('credential_receipt') or source['credential_receipt'] == receipt, 'Handoff receipt mismatch')
        source['credential_receipt'] = receipt
    # CAS claims the handoff without clearing its reference. Failures preserve it.
    state.acquire(rollout.intent['source'])
    rollout.deployment_state = state
    inherit(rollout, source)
    rollout.maintenance_handoff = True
    rollout.maintenance = True
    from scripts.ci.clean_bootstrap import manifest_digest
    rollout.result['config_hash'] = manifest_digest(config)
    rollout.phase('MAINTENANCE_HANDOFF_INTENT')
