"""Administrative abandonment contracts, using generation-CAS memory storage."""
from copy import deepcopy
from types import SimpleNamespace
from urllib.error import HTTPError
from unittest.mock import Mock
import pytest
from scripts.ci import abandon_operation as admin, abandon_checks as checks
from scripts.ci.clean_bootstrap import manifest_digest, recovery_artifact
from scripts.ci.deployment_mutex import DeploymentMutex
from scripts.ci.deployment_state import DeploymentState
from scripts.ci.deployment_config import ROLES, effective
from scripts.ci.maintenance_handoff import inherit, prepare
from scripts.ci.generation_credentials import Generation
from scripts.ci.llm_rollout import Blocked
from tests.scripts.test_unified_deployment import config

REAL_CLOUD_CONTAINMENT = checks.cloud_containment

OP = '46551794400'
GLOBAL = 'deployment-journal/active.json'
OBJECT = 'deployment-journal/clean/' + OP + '.json'


class Store:
    def __init__(self):
        self.objects, self.generations, self.writes = {}, {}, []
        self.fail = None

    def journal(self, bucket, operation, token):
        owner = self
        class MemoryJournal:
            name = 'deployment-journal/clean/' + operation + '.json'
            generation = 0
            def read(self):
                if self.name not in owner.objects:
                    raise HTTPError('', 404, 'missing', {}, None)
                self.generation = owner.generations.get(self.name, 1)
                return deepcopy(owner.objects[self.name])
            def write(self, value):
                if owner.fail and owner.fail(self.name, value):
                    raise Blocked('injected interruption')
                require_generation = owner.generations.get(self.name, 0)
                if self.generation != require_generation:
                    raise Blocked('CAS conflict')
                owner.objects[self.name] = deepcopy(value)
                owner.generations[self.name] = self.generation = require_generation + 1
                owner.writes.append((self.name, deepcopy(value)))
        return MemoryJournal()


@pytest.fixture
def setup(monkeypatch):
    c, store = config(), Store()
    record = {'mode': 'clean-bootstrap', 'config_hash': manifest_digest(c),
        'intent': {'operation': OP, 'source': 'a'*40, 'epoch': 'old-epoch',
                   **{k: c['target'][k] for k in ('project', 'instance', 'database')}},
        'result': 'RECOVERY_REQUIRED', 'phase': 'RECOVERY_REQUIRED',
        'phase_history': [{'phase': p} for p in ('INTENT', 'MAINTENANCE_INTENT', 'CREDENTIAL_RESOURCES_READY', 'RECOVERY_REQUIRED')],
        'database_operations': [], 'old_application_accounts': ['original-account'],
        'old_credential_inventory': [{'env': 'AGUI_OLD_A_URL', 'role': 'original_role', 'name': 'original-secret', 'version': '1'}],
        'original_queues': dict.fromkeys(c['queues'], 'RUNNING'),
        'original_schedulers': dict.fromkeys(c['schedulers'], 'ENABLED')}
    store.objects[OBJECT] = record
    store.objects[GLOBAL] = {'format': 1, 'active': None, 'pending': {
        'operation': OP, 'release': 'a'*40, 'config_hash': manifest_digest(c)}}
    store.generations = {n: 1 for n in store.objects}
    for module in ('abandon_operation', 'deployment_state', 'deployment_mutex', 'maintenance_handoff'):
        monkeypatch.setattr('scripts.ci.' + module + '.Journal', store.journal)
    monkeypatch.setattr(checks, 'cloud_containment', Mock(return_value={'blockers': [], 'services': {'hermes-host': {'stopped': True}}}))
    monkeypatch.setattr(checks, 'github_deployments', Mock(return_value=[]))
    monkeypatch.setattr(checks, 'resource_inventory', Mock(return_value={'generation_accounts': ['old-generation-account']}))
    # Solely a test double. Production has no CLI/environment override for this blocker.
    monkeypatch.setattr(checks, 'database_containment', Mock(return_value={'verified': True, 'blockers': []}))
    return c, store


def apply(c):
    return admin.execute(c, OP, True, admin.confirmation(OP))


def test_dry_run_has_no_writes(setup):
    c, store = setup
    before = deepcopy(store.objects)
    assert admin.execute(c, OP)['eligible']
    assert store.objects == before and store.writes == []


def test_apply_order_preservation_and_repeat(setup):
    c, store = setup
    original = deepcopy(store.objects[OBJECT])
    assert apply(c)['applied']
    record = store.objects[OBJECT]
    assert record['result'] == record['phase'] == 'ABANDONED'
    assert record['original_queues'] == original['original_queues']
    assert record['old_credential_inventory'] == original['old_credential_inventory']
    assert store.objects[GLOBAL] == {'format': 1, 'active': None, 'pending': None, 'maintenance_handoff': {'operation': OP}}
    writes = [(name, value.get('phase')) for name, value in store.writes if not name.endswith('execution-lock.json')]
    assert writes == [(OBJECT, 'ABANDON_INTENT'), (OBJECT, 'ABANDONED'), (GLOBAL, None)]
    before = deepcopy(store.objects[OBJECT])
    assert apply(c)['applied']
    assert store.objects[OBJECT] == before


def test_confirmation_rejected_before_any_write(setup):
    c, store = setup
    with pytest.raises(Blocked, match='confirmation'):
        admin.execute(c, OP, True, 'ABANDON')
    assert not store.writes


@pytest.mark.parametrize('mutation', [
    lambda r, s: r.update(config_hash='wrong'),
    lambda r, s: s['pending'].update(operation='999'),
    lambda r, s: r.update(result='DEPLOYED'),
    lambda r, s: r.update(reset_intent={'command': 'reset-host'}),
    lambda r, s: r['phase_history'].append({'phase': 'reset-host-intent'}),
    lambda r, s: r['database_operations'].append({'operation': 'reset-runtime', 'status': 'STARTED'}),
    lambda r, s: r.update(phase_history=[]),
    lambda r, s: r.update(database_operations=None),
    lambda r, s: r.update(attempted_traffic=['hermes-host']),
    lambda r, s: r.update(attempted_candidates=['hermes-runtime']),
    lambda r, s: r.pop('original_queues'),
    lambda r, s: r.update(journal_incomplete=True),
    lambda r, s: r['intent'].update(instance='other'),
    lambda r, s: s.update(maintenance_handoff={'operation': 'previous'}),
    lambda r, s: s.update(active={'epoch': 'old-epoch'}),
])
def test_unsafe_or_ambiguous_eligibility_rejected(setup, mutation):
    c, store = setup
    # Test pure eligibility, including active state not constructible as a full manifest.
    mutation(store.objects[OBJECT], store.objects[GLOBAL])
    state = SimpleNamespace(record=store.objects[GLOBAL], active=store.objects[GLOBAL]['active'])
    with pytest.raises(Blocked):
        admin.require_eligible(c, OP, store.objects[OBJECT], state)
    assert not store.writes


@pytest.mark.parametrize('section', ['github', 'jobs', 'database', 'unknown'])
def test_live_activity_and_unknown_observations_block(setup, monkeypatch, section):
    c, store = setup
    if section == 'github':
        checks.github_deployments.return_value = ['123']
    elif section == 'jobs':
        checks.cloud_containment.return_value = {'blockers': ['Job running or cancellation incomplete']}
    elif section == 'database':
        checks.database_containment.return_value = {'verified': False, 'blockers': [checks.DB_BLOCKER]}
    else:
        checks.cloud_containment.side_effect = RuntimeError('SECRET PAYLOAD must not escape')
    report = apply(c)
    assert not report['eligible'] and not report.get('applied')
    assert 'SECRET PAYLOAD' not in str(report)
    assert store.objects[OBJECT]['result'] == 'RECOVERY_REQUIRED'
    assert all(name.endswith('execution-lock.json') for name, _ in store.writes)


@pytest.mark.parametrize('failure_phase', ['ABANDONED', 'handoff'])
def test_interruption_reruns_forward(setup, failure_phase):
    c, store = setup
    store.fail = lambda n, v: (v.get('phase') == failure_phase if failure_phase != 'handoff' else n == GLOBAL)
    with pytest.raises(Blocked, match='interruption'):
        apply(c)
    assert store.objects[GLOBAL]['pending']['operation'] == OP
    assert store.objects[OBJECT]['phase'] in {'ABANDON_INTENT', 'ABANDONED'}
    store.fail = None
    assert apply(c)['applied']
    assert store.objects[GLOBAL]['pending'] is None


def test_cas_conflict_preserves_other_global_state(setup):
    c, store = setup
    state = DeploymentState(c, OP, inspect_only=True)
    journal = store.journal('', OP, None)
    record = journal.read()
    report = admin.inspect(c, OP, record, state)
    other = deepcopy(store.objects[GLOBAL])
    other['pending']['operation'] = '999'
    store.objects[GLOBAL] = other
    store.generations[GLOBAL] += 1
    with DeploymentMutex(c, OP, 'abandon'):
        with pytest.raises(Blocked, match='CAS'):
            admin.apply_locked(c, OP, journal, record, state, report)
    assert store.objects[GLOBAL] == other
    assert store.objects[OBJECT]['result'] == 'ABANDONED'
    assert not apply(c)['eligible']


def test_recovery_abandon_mutual_exclusion_even_same_operation(setup):
    c, _store = setup
    with DeploymentMutex(c, OP, 'recovery'):
        with pytest.raises(Blocked, match='mutex held'):
            apply(c)
    with DeploymentMutex(c, OP, 'abandon'):
        with pytest.raises(Blocked, match='mutex held'):
            with DeploymentMutex(c, OP, 'recovery'):
                pytest.fail('concurrent Recovery entered')


@pytest.mark.parametrize('abandoned', [False, True])
def test_recovery_rejects_abandon_intent_and_abandoned(setup, abandoned):
    _, store = setup
    record = store.objects[OBJECT]
    record['abandonment'] = {'operation': OP}
    if abandoned:
        record['result'] = 'ABANDONED'
    with pytest.raises(Blocked, match='cannot be recovered'):
        recovery_artifact(record, {}, {}, {})


def test_handoff_inherits_only_restore_and_isolation_fields(setup):
    c, store = setup
    apply(c)
    source = store.objects[OBJECT]
    source.update(credential_receipt={'roles': {'hermes_host': 'old_generated_role'},
        'versions': {'hermes_host': {'name': 'old-generation-secret', 'version': '2'}}},
        reset_intent='must-not-copy', approved_template_hashes={'old': ['old-hash']},
        runtime_config={'version': '8'}, runtime_config_corrections=['old'], epoch='old')
    rollout = SimpleNamespace(result={'intent': {'epoch': 'new'}})
    inherit(rollout, source)
    assert rollout.result['original_queues'] == source['original_queues']
    assert rollout.result['original_schedulers'] == source['original_schedulers']
    assert set(rollout.result['old_application_accounts']) == {'original-account', 'old-generation-account'}
    assert {i['role'] for i in rollout.result['old_credential_inventory']} == {'original_role', 'old_generated_role'}
    for key in ('credential_receipt', 'reset_intent', 'approved_template_hashes', 'runtime_config', 'runtime_config_corrections', 'epoch'):
        assert key not in rollout.result
    assert rollout.result['intent']['epoch'] == 'new'


def handoff_rollout(c):
    return SimpleNamespace(deployment_config=c, recovering=False, intent={'operation': '123', 'source': 'b'*40},
                           result={}, phase=Mock())


def test_new_operation_claims_handoff_and_independent_generation(setup, monkeypatch):
    c, store = setup
    apply(c)
    r = handoff_rollout(c)
    prepare(r)
    assert r.maintenance and r.maintenance_handoff
    assert store.objects[GLOBAL]['pending']['operation'] == '123'
    assert store.objects[GLOBAL]['maintenance_handoff'] == {'operation': OP}
    assert r.result['original_queues'] == store.objects[OBJECT]['original_queues']
    generation = Generation(r)
    assert '123@' in generation.account and OP not in generation.account
    assert all(b['name'].endswith('-g123') for b in generation.versions.values())
    assert generation.receipt.name.endswith('/123.json')
    assert 'credential_receipt' not in r.result
    # An exception after claiming the lease must preserve the reference and originals.
    assert r.result['original_schedulers'] == store.objects[OBJECT]['original_schedulers']
    assert store.objects[GLOBAL]['maintenance_handoff'] == {'operation': OP}


def test_handoff_rechecks_containment_and_no_lease_if_unverified(setup):
    c, store = setup
    apply(c)
    checks.database_containment.return_value = {'verified': False, 'blockers': [checks.DB_BLOCKER]}
    with pytest.raises(Blocked, match='database containment'):
        prepare(handoff_rollout(c))
    assert store.objects[GLOBAL]['pending'] is None
    assert store.objects[GLOBAL]['maintenance_handoff'] == {'operation': OP}


def test_success_clears_handoff_only_after_commit_and_retains_old_accounts(setup):
    c, store = setup
    apply(c)
    r = handoff_rollout(c)
    prepare(r)
    state = r.deployment_state
    with pytest.raises(Blocked, match='uncommitted'):
        state.finish()
    bindings = effective(c, '123', {role: {'name': 'new-' + role, 'version': '1'} for role in ROLES})
    state.commit('b'*40, {}, bindings, {}, 'new-epoch', mode='clean-bootstrap',
                 retired_accounts=r.result['old_application_accounts'])
    assert 'maintenance_handoff' in store.objects[GLOBAL]
    state.finish()
    assert 'maintenance_handoff' not in store.objects[GLOBAL]
    assert set(state.active['retired_accounts']) == {'original-account', 'old-generation-account'}


def test_rolling_upgrade_cannot_consume_handoff(setup, monkeypatch):
    c, _ = setup
    apply(c)
    from scripts.ci.unified_rollout import preflight
    monkeypatch.setenv('GITHUB_RUN_ID', '123')
    r = SimpleNamespace(deployment_config=c, clean=False)
    with pytest.raises(Blocked, match='Rolling Upgrade'):
        preflight(r)


def test_real_database_check_is_fail_closed():
    assert checks.DB_BLOCKER in checks.database_containment({}, {})['blockers']
    assert checks.database_containment({}, {})['verified'] is False


def test_dry_run_reports_execution_lock_without_writing(setup):
    c, store = setup
    with DeploymentMutex(c, OP, 'recovery'):
        writes = len(store.writes)
        report = admin.execute(c, OP)
        assert not report['eligible'] and report['execution_mutex']['held']
        assert len(store.writes) == writes


@pytest.mark.parametrize('manual', [True, False])
def test_verified_handoff_allows_maintenance_manual_scaling(tmp_path, monkeypatch, manual):
    from tests.scripts.test_clean_rollout import setup as clean_setup
    cloud, rollout = clean_setup(tmp_path, monkeypatch)
    for name in ('hermes-runtime', 'hermes-host', 'hermes-worker'):
        cloud.resources[name]['metadata'].setdefault('annotations', {}).update({
            'run.googleapis.com/scalingMode': 'manual', 'run.googleapis.com/manualInstanceCount': '0'})
    def adopt(r):
        if manual:
            r.maintenance_handoff = True
    monkeypatch.setattr('scripts.ci.maintenance_handoff.prepare', adopt)
    rollout.inventory = Mock(side_effect=Blocked('stop after scaling gate'))
    with pytest.raises(Blocked):
        rollout.run()
    assert rollout.inventory.called is manual


def test_cloud_observer_is_read_only_and_blocks_running_jobs(setup, monkeypatch):
    c, _ = setup
    from scripts.ci.llm_rollout import SERVICES, JOBS
    from tests.scripts.test_llm_image_rollout import FakeCloud
    calls = []
    fixture = FakeCloud().resources
    resources = {n: deepcopy(fixture[n]) for n in (*SERVICES, *JOBS)}
    resources.update({n: deepcopy(fixture['database-prepare']) for n in (c['preparation']['databaseJob'], c['preparation']['hostJob'])})
    for name, resource in resources.items():
        resource['metadata'].update(name=name, generation=1)
        resource.setdefault('status', {})['observedGeneration'] = 1
    for n in SERVICES:
        resources[n]['metadata'].setdefault('annotations', {}).update({
            'run.googleapis.com/scalingMode': 'manual', 'run.googleapis.com/manualInstanceCount': '0'})
    def call(*args):
        calls.append(args)
        if args[1] == 'list':
            return [r for n, r in resources.items() if (n in SERVICES) == (args[0] == 'services')]
        if args[1] == 'describe':
            return resources[args[2]]
        if args[:3] == ('jobs', 'executions', 'list'):
            return [{'metadata': {'name': 'cancelling'}, 'status': {'conditions': []}}]
        pytest.fail('observer attempted mutation: ' + str(args))
    monkeypatch.setattr(checks, 'Cloud', Mock(return_value=SimpleNamespace(call=call)))
    monkeypatch.setattr(checks.QueueControl, 'call', lambda self, action, name: {'state': 'PAUSED'})
    monkeypatch.setattr(checks, 'gcloud', lambda *args: {'state': 'PAUSED'})
    monkeypatch.setattr(checks, 'unfinished_updates', lambda config: [])
    # setup replaces this function; retrieve the real observer from a saved reference.
    report = REAL_CLOUD_CONTAINMENT(c)
    assert all(v['stopped'] for v in report['services'].values())
    assert any('cancellation incomplete' in b for b in report['blockers'])
    assert all(args[1] in {'list', 'describe', 'executions'} for args in calls)
