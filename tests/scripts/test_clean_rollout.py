"""Fake GCP state machine contracts for clean order and containment."""
from copy import deepcopy
import json
from unittest.mock import Mock
import pytest
from scripts.ci.clean_rollout import CleanRollout
from scripts.ci.llm_rollout import Blocked, JOBS, SERVICES, task
from tests.scripts.test_llm_image_rollout import FakeCloud, FixtureRollout, NEW, RUNTIME


class MemoryJournal:
    records = {}
    def __init__(self, bucket, operation, token):
        self.operation = operation
        self.generation = 0
    def write(self, value):
        if self.generation == 0 and self.operation in self.records:
            raise Blocked('existing intent')
        self.records[self.operation] = deepcopy(value)
        self.generation += 1
    def read(self):
        self.generation = 1
        return deepcopy(self.records[self.operation])


class CleanCloud(FakeCloud):
    def __init__(self, failure=None):
        super().__init__(failure)
        self.project, self.region = 'copilotkit-agui', 'asia-east1'
        for n in SERVICES + tuple(JOBS):
            spec = task(self.resources[n], n in JOBS)
            spec['serviceAccountName'] = 'old@copilotkit-agui.iam.gserviceaccount.com'
            spec['containers'][0].setdefault('env', []).append({'name':'AGUI_HOST_DATABASE_URL', 'valueFrom':{'secretKeyRef':{'name':'old-dsn','key':'1'}}})
        self.old_capability_queries = 0
    def call(self, kind, action, name, *args):
        if action == 'update':
            if kind == 'services':
                for arg in args:
                    if arg.startswith('--scaling='):
                        scaling=arg.split('=')[1]
                        annotations=self.resources[name]['metadata'].setdefault('annotations', {})
                        annotations['run.googleapis.com/scalingMode']='manual' if scaling=='0' else 'automatic'
                        annotations['run.googleapis.com/manualInstanceCount']='0'
            spec = task(self.resources[name], kind == 'jobs')
            for arg in args:
                if arg.startswith('--service-account='):
                    spec['serviceAccountName'] = arg.split('=',1)[1]
                if arg.startswith('--update-secrets='):
                    env = {e['name']: e for e in spec['containers'][0].get('env', [])}
                    for binding in arg.split('=',1)[1].split(','):
                        key, value = binding.split('='); secret, version = value.split(':')
                        env[key] = {'name':key,'valueFrom':{'secretKeyRef':{'name':secret,'key':version}}}
                    spec['containers'][0]['env'] = list(env.values())
                if arg.startswith('--task-timeout='):
                    spec['timeoutSeconds'] = int(arg.split('=')[1])
        return super().call(kind, action, name, *args)
    def capabilities(self, url):
        if not any(c[0:2] == ('services','update') and any(a.startswith('--image=') for a in c[3]) for c in self.calls):
            self.old_capability_queries += 1
            return {}
        return {'completionFence':1,'graphFence':1}


class FixtureClean(CleanRollout):
    scheduler = FixtureRollout.scheduler
    def bindings(self):
        super().bindings()
    secret_denied = Mock()
    account_ready = Mock()
    verify_journal_boundary = Mock()
    verify_authority_boundary = Mock()
    clean_inventory = Mock()


def setup(tmp_path, monkeypatch, failure=None, recovery='', existing_cloud=None):
    monkeypatch.setattr('scripts.ci.clean_rollout.Journal', MemoryJournal)
    for key, value in dict(GITHUB_RUN_ID='100' if not recovery else '101', CLEAN_RECOVERY_OPERATION=recovery,
        CLEAN_SQL_INSTANCE='copilotkit-agui:asia-east1:existing', CLEAN_JOURNAL_BUCKET='fixture-bucket',
        GCP_DEPLOY_SERVICE_ACCOUNT='ci@copilotkit-agui.iam.gserviceaccount.com', LLM_MANAGED_PRODUCERS_CONFIRMED='true').items():
        monkeypatch.setenv(key,value)
    cloud=existing_cloud or CleanCloud(failure)
    # Reuse the real rolling fixture's authenticated Scheduler/Completion inventory.
    if existing_cloud is None:
        FixtureRollout(cloud,tmp_path/'unused.json')
    if existing_cloud is None:
        task(cloud.resources['hermes-host'])['containers'][0]['env'].append({'name':'AGUI_HOST_DATABASE_URL','valueFrom':{'secretKeyRef':{'name':'old-dsn','key':'1'}}})
    bindings={n:{'service_account':'new@copilotkit-agui.iam.gserviceaccount.com',
                    'secrets':{'AGUI_HOST_DATABASE_URL':{'name':'new-dsn','version':'1'}}} for n in SERVICES+tuple(JOBS)}
    monkeypatch.setenv('CLEAN_APPLICATION_BINDINGS',json.dumps(bindings))
    rollout=FixtureClean(cloud,{'phase':'BUILT','commit':'a'*40,'images':{'host_image':NEW,'runtime_image':RUNTIME},'policy':{'contract':'a'*64},'offline_ci':{}},
        tmp_path/'report.json',Mock(),database_job='database-prepare',host_job='host-migrate',
        schedulers=['completion','reconcile','worker'],queues=['completion','graph'])
    task(cloud.resources['database-prepare'],True)['containers'][0]['env']=[{'name':'AGUI_CLEAN_HOST_URL','valueFrom':{'secretKeyRef':{'name':'new-dsn','key':'1'}}}, {'name':'AGUI_OLD_HOST_URL','valueFrom':{'secretKeyRef':{'name':'old-dsn','key':'1'}}}]
    for prep_name in ('database-prepare','host-migrate'):
        task(cloud.resources[prep_name],True)['serviceAccountName']='prep@copilotkit-agui.iam.gserviceaccount.com'
    rollout.paused=set();rollout.queues=Mock()
    return cloud,rollout


@pytest.fixture(autouse=True)
def clear_journal():
    MemoryJournal.records.clear()


def test_clean_skips_old_capabilities_drift_and_drain_then_uses_shared_candidates(tmp_path,monkeypatch):
    cloud,rollout=setup(tmp_path,monkeypatch)
    try:
        rollout.run()
    except Blocked:
        pytest.fail(str(rollout.result))
    assert rollout.result['result']=='DEPLOYED'
    assert cloud.old_capability_queries==0
    commands=cloud.database_commands
    assert 'drain' not in commands and 'fence' not in commands
    assert commands.index('isolate') < commands.index('reset-host') < commands.index('host-migrate') < commands.index('migrate') < commands.index('release') < commands.index('resume')
    assert task(cloud.resources['hermes-completion'],True)['timeoutSeconds']>=300
    with pytest.raises(Blocked):
        setup(tmp_path,monkeypatch)[1].run()
    assert MemoryJournal.records['100']['result']=='DEPLOYED'


@pytest.mark.parametrize('failure',['reset-host','reset-runtime','host-migrate','migrate','seal','epoch','release','smoke','resume'])
def test_each_failed_clean_stage_contains_without_old_image_rollback(tmp_path,monkeypatch,failure):
    cloud,rollout=setup(tmp_path,monkeypatch,failure)
    with pytest.raises(Blocked): rollout.run()
    assert rollout.result['result']=='RECOVERY_REQUIRED'
    assert rollout.paused==set(rollout.schedulers)
    assert all(cloud.resources[n]['scaling']=='0' for n in SERVICES)
    assert 'drain' not in cloud.database_commands
    assert any(e['operation'].startswith('reset-') for e in rollout.preparation)
    assert MemoryJournal.records['100']['result']=='RECOVERY_REQUIRED'


def test_forward_recovery_uses_same_operation_and_original_manifest(tmp_path,monkeypatch):
    cloud,failed=setup(tmp_path,monkeypatch,'migrate')
    with pytest.raises(Blocked): failed.run()
    epoch=failed.intent['epoch']
    cloud.failure=None
    _,recovery=setup(tmp_path,monkeypatch,recovery='100',existing_cloud=cloud)
    recovery.run()
    assert recovery.result['result']=='DEPLOYED'
    assert recovery.intent['epoch']==epoch and recovery.intent['operation']=='100'
    assert 'recovery-check' in cloud.database_commands
    with pytest.raises(Blocked,match='Successful reset'):
        setup(tmp_path,monkeypatch,recovery='100',existing_cloud=cloud)


@pytest.mark.parametrize('initial_zero,update_fails,final_zero,describe_fails', [
    (True, False, True, False), (False, False, True, False),
    (False, True, True, False), (False, True, False, False),
    (False, False, False, True),
])
def test_service_stop_uses_scaling_readback(tmp_path, monkeypatch, initial_zero,
                                           update_fails, final_zero, describe_fails):
    cloud, rollout = setup(tmp_path, monkeypatch)
    updates = []
    def call(kind, action, name, *args):
        if action == 'update':
            updates.append(name)
            if update_fails:
                raise RuntimeError('postgres://secret:token@private/db')
            return {}
        if describe_fails:
            raise RuntimeError('Bearer secret-token')
        zero = initial_zero or (name in updates and final_zero)
        return {'metadata': {'annotations': {
            'run.googleapis.com/scalingMode': 'manual' if zero else 'automatic',
            'run.googleapis.com/manualInstanceCount': 0 if zero else 1}},
            'status': {'conditions': [{'type': 'Ready', 'status': 'False'}]}}
    monkeypatch.setattr(cloud, 'call', call)
    if final_zero and not describe_fails:
        rollout.stop_services()
    else:
        with pytest.raises(Blocked, match='Service stop not confirmed'):
            rollout.stop_services()
    assert bool(updates) == (not initial_zero and not describe_fails)
    report = rollout.result['service_stops']
    assert all(e['verified'] == (final_zero and not describe_fails) for e in report)
    assert 'secret' not in json.dumps(report)
    if update_fails:
        assert all(e['errors'][0]['reason'] == 'Cloud Run Update failed' for e in report)


def test_early_unified_failure_contains_without_uninitialized_credentials(tmp_path, monkeypatch):
    cloud, rollout = setup(tmp_path, monkeypatch)
    rollout.deployment_config = {'enabled': True}
    monkeypatch.setattr('scripts.ci.maintenance_handoff.prepare', Mock())
    rollout.unified_preflight = Mock()
    rollout.capture_resource_states = Mock()
    monkeypatch.setattr('scripts.ci.generation_credentials.Generation', Mock())
    rollout.deployment_state = Mock(active=None)
    rollout.stop_services = Mock(side_effect=Blocked('cannot stop'))
    with pytest.raises(Blocked, match='RECOVERY_REQUIRED'):
        rollout.run()
    assert not hasattr(rollout, 'credential_envs')
    assert not cloud.database_commands
    diagnostics = rollout.result['containment_diagnostics']
    assert {e['operation'] for e in diagnostics if e['reason'] == 'Credentials not initialized'} == {'isolate', 'seal'}
    assert rollout.result['containment_incomplete']
    assert rollout.paused == set(rollout.schedulers)


@pytest.mark.parametrize('command', ['isolate', 'verify-isolation'])
def test_unconfirmed_isolation_never_resets(tmp_path, monkeypatch, command):
    cloud, rollout = setup(tmp_path, monkeypatch, command)
    with pytest.raises(Blocked):
        rollout.run()
    assert rollout.result['result'] == 'RECOVERY_REQUIRED'
    assert 'reset-host' not in cloud.database_commands
    assert 'reset-runtime' not in cloud.database_commands


@pytest.mark.parametrize('mutation', ['manifest', 'instance', 'operation'])
def test_recovery_preserves_original_manifest_and_target(tmp_path, monkeypatch, mutation):
    cloud, rollout = setup(tmp_path, monkeypatch, 'migrate')
    with pytest.raises(Blocked):
        rollout.run()
    prior = MemoryJournal.records['100']
    if mutation == 'manifest':
        prior['manifest_digest'] = 'wrong'
    else:
        prior['intent'][mutation] = 'wrong'
    with pytest.raises(Blocked, match='Recovery must use original|Recovery target mismatch|Recovery operation mismatch'):
        setup(tmp_path, monkeypatch, recovery='100', existing_cloud=cloud)


@pytest.mark.parametrize('command', ['isolate', 'seal'])
def test_database_containment_failures_are_sanitized(tmp_path, monkeypatch, command):
    _, rollout = setup(tmp_path, monkeypatch)
    rollout.database_credentials_ready = True
    def database(operation):
        if operation == command:
            raise RuntimeError('postgres://private:secret@database/name')
    rollout.database = Mock(side_effect=database)
    rollout.contain()
    assert rollout.result['containment_incomplete']
    diagnostics = rollout.result['containment_diagnostics']
    assert any(e['reason'] == 'Database ' + command + ' failed' for e in diagnostics)
    assert 'secret' not in json.dumps(diagnostics)
    assert [c.args[0] for c in rollout.database.call_args_list] == ['isolate', 'seal']


def test_failed_job_report_has_safe_execution_diagnostics(tmp_path, monkeypatch):
    cloud, rollout = setup(tmp_path, monkeypatch)
    original = cloud.call
    def call(kind, action, name, *args):
        result = original(kind, action, name, *args)
        if action == 'execute' and any(a.endswith(',migrate') for a in args):
            result['status']['conditions'] = [{'type': 'Completed', 'status': 'False', 'message': 'private-password'}]
        return result
    monkeypatch.setattr(cloud, 'call', call)
    with pytest.raises(Blocked): rollout.run()
    failed = next(e for e in rollout.result['executions'] if e['status'] == 'FAILED')
    assert failed['job'] == rollout.database_job
    assert failed['stage'] == 'DATABASE_RESET'
    assert failed['image'] == RUNTIME
    assert failed['execution'] in failed['logging_command']
    assert 'gcloud logging read' in failed['logging_command']
    assert failed['error_code'] == 'JOB_EXECUTION_FAILED'
    assert 'private-password' not in json.dumps(rollout.result)


def test_new_artifact_is_journaled_and_jobs_use_it_before_retry(tmp_path, monkeypatch):
    from scripts.ci.clean_bootstrap import manifest_digest
    from tests.scripts.test_unified_deployment import config
    cloud, failed = setup(tmp_path, monkeypatch, 'isolate')
    with pytest.raises(Blocked): failed.run()
    configuration = config()
    configuration['target']['instance'] = failed.intent['instance']
    prior = MemoryJournal.records['100']
    prior['config_hash'] = manifest_digest(configuration)
    prior['phase_history'].insert(0, {'phase': 'CREDENTIAL_RESOURCES_READY'})
    for key, value in dict(SOURCE_RUN_ID='200', CLEAN_RECOVERY_OPERATION='100', GITHUB_RUN_ID='300',
        DEPLOYMENT_CONFIG=json.dumps(configuration), DEPLOYMENT_MODE='clean-bootstrap',
        GITHUB_EVENT_NAME='workflow_dispatch', GITHUB_REF='refs/heads/main', DEPLOY_REQUESTED='true',
        AUTO_DEPLOY_ENABLED='true', CONFIRM_RESET='RECOVER 100 copilotkit-agui/hermes',
        GCP_PROJECT_ID='copilotkit-agui', GCP_BUILD_REGION='asia-east1', CLEAN_APPROVAL_VERIFIED='true',
        GITHUB_RUN_ATTEMPT='1').items(): monkeypatch.setenv(key, value)
    manifest = deepcopy(failed.manifest)
    manifest['commit'] = 'b'*40
    manifest['images'] = {'host_image': NEW.split('@')[0] + '@sha256:' + 'd'*64, 'runtime_image': RUNTIME.split('@')[0] + '@sha256:' + 'e'*64}
    def recovery():
        result = FixtureClean(cloud, manifest, tmp_path/'recovery.json', Mock(), database_job=failed.database_job,
                              host_job=failed.host_job, schedulers=failed.schedulers, queues=['completion', 'graph'])
        result.paused = set(); result.queues = Mock()
        return result
    updated = recovery()
    with pytest.raises(Blocked): updated.run()
    assert updated.intent == failed.intent
    record = MemoryJournal.records['100']
    assert record['effective_source_run_id'] == '200'
    assert record['artifact_updates'][0]['previous_images'] == failed.manifest['images']
    assert task(cloud.resources[failed.database_job], True)['containers'][0]['image'] == manifest['images']['runtime_image']
    assert task(cloud.resources[failed.database_job], True)['serviceAccountName'] == 'prep@copilotkit-agui.iam.gserviceaccount.com'
    monkeypatch.setenv('SOURCE_RUN_ID', '')
    cloud.failure = None
    retry = recovery()
    retry.run()
    assert retry.result['result'] == 'DEPLOYED'
    assert retry.intent == failed.intent
    assert len(retry.result['artifact_updates']) == 1


@pytest.mark.parametrize('access', ['DENIED', 'GRANTED', 'UNKNOWN', None])
def test_effective_iam_boundary_requires_explicit_denial(monkeypatch, access):
    import io
    monkeypatch.setattr('scripts.ci.clean_rollout.access_token', lambda: 'test-token')
    request = Mock(return_value=io.BytesIO(json.dumps({'access': access}).encode()))
    monkeypatch.setattr('urllib.request.urlopen', request)
    rollout = object.__new__(CleanRollout)
    if access == 'DENIED':
        rollout.require_iam_denied('old-account', '//resource', 'permission')
    else:
        with pytest.raises(Blocked, match='IAM result is unknown'):
            rollout.require_iam_denied('old-account', '//resource', 'permission')
    assert request.call_count == 1


@pytest.mark.parametrize('code,status', [(403, 'PERMISSION_DENIED'), (404, 'NOT_FOUND'), (403, 'UNKNOWN'), (200, None)])
def test_secret_boundary_requires_actual_access_denial(monkeypatch, code, status):
    import io
    from urllib.error import HTTPError
    monkeypatch.setenv('GCP_DEPLOY_SERVICE_ACCOUNT', 'old-account')
    monkeypatch.setattr('scripts.ci.clean_rollout.access_token', lambda: 'test-token')
    request = Mock()
    if code == 200:
        request.return_value = io.BytesIO(b'{}')
    else:
        request.side_effect = HTTPError('', code, 'fixture', {}, io.BytesIO(json.dumps({'error': {'status': status}}).encode()))
    monkeypatch.setattr('urllib.request.urlopen', request)
    rollout = object.__new__(CleanRollout)
    rollout.cloud = Mock(project='copilotkit-agui')
    if code == 403 and status == 'PERMISSION_DENIED':
        rollout.secret_denied('old-account', {'name': 'new-generation', 'version': '1'})
    else:
        with pytest.raises(Blocked):
            rollout.secret_denied('old-account', {'name': 'new-generation', 'version': '1'})
    assert request.call_count == 1
