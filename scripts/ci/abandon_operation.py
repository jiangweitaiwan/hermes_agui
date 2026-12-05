"""Explicit pre-reset administrative abandonment. Default is read-only diagnostics."""
import argparse
from copy import deepcopy
from datetime import datetime, UTC
import json
from pathlib import Path
from scripts.ci.clean_bootstrap import Journal, access_token, manifest_digest, require_pre_destructive_history
from scripts.ci.deployment_config import parse
from scripts.ci.deployment_state import DeploymentState
from scripts.ci.deployment_mutex import DeploymentMutex
from scripts.ci.llm_rollout import Blocked, require
from scripts.ci import abandon_checks as checks


def confirmation(operation):
    return f'ABANDON {operation} copilotkit-agui/hermes'


def require_eligible(config, operation, record, state):
    require(record.get('mode') == 'clean-bootstrap', 'Only Clean Bootstrap can be abandoned')
    require(record.get('config_hash') == manifest_digest(config), 'Operation configuration hash mismatch')
    expected = {k: config['target'][k] for k in ('project', 'instance', 'database')}
    require(record.get('intent', {}).get('operation') == operation and
            all(record['intent'].get(k) == v for k, v in expected.items()), 'Operation target mismatch')
    # Region is authenticated by config_hash and the Cloud SQL connection name.
    require(config['target']['instance'].split(':')[:2] == [config['target']['project'], config['target']['region']],
            'Operation region mismatch')
    abandoned = record.get('result') == 'ABANDONED'
    require(abandoned or record.get('result') in {'RECOVERY_REQUIRED', 'FAILED_SAFE'}, 'Operation result cannot be abandoned')
    require(not state.active or state.active.get('epoch') != record['intent'].get('epoch'), 'Operation already committed a successful deployment')
    pending = state.record.get('pending')
    completed = abandoned and not pending and state.record.get('maintenance_handoff') == {'operation': operation}
    require(completed or pending == {'operation': operation, 'release': record['intent']['source'],
            'config_hash': manifest_digest(config)}, 'Deployment lease not owned by requested operation')
    require(not state.record.get('maintenance_handoff') or
            state.record['maintenance_handoff'] == {'operation': operation}, 'Existing maintenance handoff must not be overwritten')
    require_pre_destructive_history(record, abandoning=True)
    for field, names, allowed in (('original_queues', config['queues'], {'RUNNING', 'PAUSED'}),
                                  ('original_schedulers', config['schedulers'], {'ENABLED', 'PAUSED'})):
        values = record.get(field)
        require(isinstance(values, dict) and set(values) == set(names) and
                all(v in allowed for v in values.values()), 'Original maintenance state missing: ' + field)
    require(record.get('old_application_accounts') and record.get('old_credential_inventory'),
            'Original identity and credential inventory missing')
    require(not record.get('journal_incomplete'), 'Journal history incomplete')


def inspect(config, operation, record, state, own_holder=None):
    report = {'operation': operation, 'lease': state.record.get('pending'),
              'result': record.get('result'), 'phase': record.get('phase'),
              'destructive_reset': 'UNKNOWN', 'eligible': False, 'blockers': []}
    try:
        require_eligible(config, operation, record, state)
        report['destructive_reset'] = 'NO_RECORDED_INTENT_OR_ATTEMPT'
    except Blocked as error:
        report['blockers'].append(str(error))
    for key, observe in (
        ('execution_mutex', lambda: mutex_status(config, operation, own_holder)),
        ('cloud', lambda: checks.cloud_containment(config)),
        ('github_runs', checks.github_deployments),
        ('inventory', lambda: checks.resource_inventory(config, record)),
        ('database', lambda: checks.database_containment(config, record)),
    ):
        try:
            value = observe()
            report[key] = value
            if key == 'github_runs':
                if value:
                    report['blockers'].append('GitHub Actions runs unfinished')
            elif isinstance(value, dict):
                report['blockers'].extend(value.get('blockers', []))
                if key == 'database' and value.get('verified') is not True and not value.get('blockers'):
                    report['blockers'].append('Database containment unverified')
        except Exception as error:  # health: allow BLE001 -- cloud exception messages can contain secret data
            report[key] = {'status': 'UNKNOWN', 'error_type': type(error).__name__}
            report['blockers'].append(key + ' verification unavailable')
    if isinstance(report.get('inventory'), dict):
        report['inventory']['database_roles_verified'] = report.get('database', {}).get('verified') is True
    report['eligible'] = not report['blockers']
    return report



def mutex_status(config, operation, own_holder):
    from urllib.error import HTTPError
    mutex = DeploymentMutex(config, operation, 'inspect')
    try:
        record = mutex.store.read()
    except HTTPError as error:
        if error.code != 404:
            raise
        record = {'format': 1, 'holder': None}
    require(record.get('format') == 1 and 'holder' in record, 'Unknown execution mutex format')
    holder = record['holder']
    return {'held': holder is not None,
            'blockers': ['Deployment execution mutex held'] if holder is not None and holder != own_holder else []}

def phase(record, name):
    record['phase'] = name
    record.setdefault('phase_history', []).append({'phase': name, 'at': datetime.now(UTC).isoformat()})


def apply_locked(config, operation, journal, record, state, report):
    """Caller holds execution mutex; each object write remains generation-CAS."""
    require(report['eligible'], 'Abandon blocked: ' + '; '.join(report['blockers']))
    require_eligible(config, operation, record, state)
    record = deepcopy(record)
    if record.get('result') != 'ABANDONED':
        if not record.get('abandonment'):
            record['abandonment'] = {'operation': operation,
                'reason': 'Operator requested a new clean bootstrap',
                'intent_at': datetime.now(UTC).isoformat()}
            phase(record, 'ABANDON_INTENT')
            journal.write(record)
        record['abandonment']['abandoned_at'] = datetime.now(UTC).isoformat()
        record['abandonment']['containment'] = report['cloud']
        record['abandonment']['inventory'] = report['inventory']
        record['result'] = 'ABANDONED'
        phase(record, 'ABANDONED')
        journal.write(record)
    if state.record.get('pending'):
        state.record['pending'] = None
        state.record['maintenance_handoff'] = {'operation': operation}
        state.store.write(state.record)
    # Any read-back failure leaves durable metadata for a subsequent retry.
    verified = journal.read()
    global_record = state.store.read()
    require(verified.get('result') == 'ABANDONED' and global_record.get('pending') is None and
            global_record.get('maintenance_handoff') == {'operation': operation}, 'Abandon read-back mismatch')
    return verified


def execute(config, operation, apply=False, confirm=None):
    require(not apply or confirm == confirmation(operation), 'Abandon confirmation mismatch')
    def run(own_holder=None):
        state = DeploymentState(config, operation, inspect_only=True)
        journal = Journal(config['journal']['bucket'], operation, access_token)
        record = journal.read()
        report = inspect(config, operation, record, state, own_holder)
        if apply and report['eligible']:
            apply_locked(config, operation, journal, record, state, report)
            report['applied'] = True
        return report
    if not apply:
        return run()
    with DeploymentMutex(config, operation, 'abandon') as mutex:
        return run(mutex.holder)


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--config', type=Path, required=True)
    parser.add_argument('--operation', required=True)
    parser.add_argument('--apply', action='store_true')
    parser.add_argument('--confirm')
    args = parser.parse_args()
    try:
        config = parse(json.loads(args.config.read_text(encoding='utf-8-sig')))
        report = execute(config, args.operation, args.apply, args.confirm)
        print(json.dumps(report, indent=2, ensure_ascii=False))
        return 0 if report['eligible'] else 2
    except Exception as error:  # health: allow BLE001 -- never print credentials from cloud errors or config values
        print(json.dumps({'operation': args.operation, 'eligible': False,
                          'blockers': [str(error) if isinstance(error, Blocked) else 'Inspection/apply failed; ' + type(error).__name__]}))
        return 2


if __name__ == '__main__':
    raise SystemExit(main())
