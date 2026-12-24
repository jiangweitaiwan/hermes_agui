"""Complete visible history survives restart, replay expiry and native resume/compression tips."""
from concurrent.futures import ThreadPoolExecutor
from uuid import uuid4
import hashlib
import pytest
from ag_ui.core import RunFinishedEvent
from hermes_agui.storage.session_snapshots import SessionAdmission, canonical_messages, visible_messages
from hermes_agui.storage.run_events import RunEvents
from hermes_agui.storage.runs import PostgresRunStore
from hermes_agui.storage.run_outbox import PostgresRunOutbox
from tests.hermes_agui.snapshot_fixtures import commit_turn
from tests.hermes_agui.test_completion_postgres import storage


def test_full_snapshot_idle_finalize_duplicate_and_restart(storage):
    pool, scope = storage
    runs = PostgresRunStore(pool)
    for i in range(3):
        commit_turn(runs, scope, run=str(i), text=f'FeatureHub observation {i}', answer=f'visible reply {i}')
    with pool.connection() as conn:
        assert conn.execute('SELECT count(*) FROM hermes_agui_host.run_outbox').fetchone()[0] == 0
    policy = SessionAdmission(pool)
    assert policy.admit(scope, 'thread')['state'] == 'waiting'
    with ThreadPoolExecutor(max_workers=2) as executor:
        results = list(executor.map(lambda _: SessionAdmission(pool).admit(scope, 'thread', finalize=True), range(2)))
    admitted = next(r for r in results if r['state'] == 'admitted')
    assert admitted['messageCount'] == 6
    assert len([r for r in results if r['state'] == 'admitted']) == 1
    event = PostgresRunOutbox(pool).claim(event_id=admitted['eventId'])
    snapshot = event.snapshot
    assert snapshot['snapshotVersion'] == 1 and snapshot['nativeSessionId'] == 'native-2'
    assert [m['messageId'] for m in snapshot['messages']] == ['user-0','assistant-0','user-1','assistant-1','user-2','assistant-2']
    assert all('timestamp' not in m for m in snapshot['messages'])
    assert snapshot['contentHash'] == hashlib.sha256(canonical_messages(snapshot['messages']).encode()).hexdigest()
    # Replay is a separate short-lived cache; its deletion cannot truncate new snapshots.
    with pool.connection() as conn:
        conn.execute('DELETE FROM hermes_agui_host.run_events')
    commit_turn(runs, scope, run='resumed')
    with pool.connection() as conn:
        conn.execute("UPDATE hermes_agui_host.session_activity SET last_activity=clock_timestamp()-interval '31 minutes'")
    admitted2 = SessionAdmission(pool).due()[0]
    assert admitted2['messageCount'] == 8 and admitted2['snapshotVersion'] == 2
    assert snapshot['messages'] == event.snapshot['messages'] and len(snapshot['messages']) == 6


def test_running_failed_interrupted_and_missing_legacy_history(storage):
    pool, scope = storage
    runs = PostgresRunStore(pool)
    commit_turn(runs, scope)
    policy = SessionAdmission(pool)
    lease, _ = commit_turn(runs, scope, run='bad', finish=False)
    assert policy.admit(scope, 'thread', finalize=True)['state'] == 'running'
    assert runs.finish(lease, status='failed')
    assert policy.admit(scope, 'thread', finalize=True)['messageCount'] == 2
    lease = runs.begin(scope, 'thread', 'legacy', uuid4(), 90)
    assert runs.finish(lease, status='completed')
    commit_turn(runs, scope, run='new')
    assert policy.admit(scope, 'thread', finalize=True)['state'] == 'history_unavailable'


@pytest.mark.parametrize('text,state', [('api_key=secret-value','sensitive'), ('x'*270000,'too_large')])
def test_whole_snapshot_quarantine_without_outbox_or_silent_truncation(storage,text,state):
    pool, scope = storage
    commit_turn(PostgresRunStore(pool),scope,text=text)
    assert SessionAdmission(pool).admit(scope,'thread',finalize=True)['state'] == state
    with pool.connection() as conn:
        assert conn.execute('SELECT count(*) FROM hermes_agui_host.run_outbox').fetchone()[0] == 0
        assert conn.execute('SELECT diagnostic FROM hermes_agui_host.session_activity').fetchone()[0] == state


def test_short_session_finalize_flushes_thresholds_and_publication_rollback(storage):
    pool, scope = storage
    commit_turn(PostgresRunStore(pool),scope,text='重要',answer='已記錄')
    policy = SessionAdmission(pool,idle_seconds=1,min_turns=10,min_bytes=10000)
    with pool.connection() as conn:
        conn.execute("UPDATE hermes_agui_host.session_activity SET last_activity=clock_timestamp()-interval '2 seconds'")
    assert policy.admit(scope,'thread')['state'] == 'below_threshold'
    from psycopg.errors import CheckViolation
    with pool.connection() as conn:
        conn.execute('ALTER TABLE hermes_agui_host.run_outbox ADD CONSTRAINT injected CHECK(false)')
    with pytest.raises(CheckViolation):
        policy.admit(scope,'thread',finalize=True)
    with pool.connection() as conn:
        assert conn.execute('SELECT snapshot_version,admitted_sequence FROM hermes_agui_host.session_activity').fetchone() == (0,0)
        conn.execute('ALTER TABLE hermes_agui_host.run_outbox DROP CONSTRAINT injected')
    assert policy.admit(scope,'thread',finalize=True)['messageCount'] == 2


def test_late_terminal_keeps_native_order_and_exact_profile_revision(storage):
    pool,scope = storage
    runs=PostgresRunStore(pool)
    first,profile=commit_turn(runs,scope,run='first',finish=False)
    assert runs.finish(first,status='completed',profile=profile,native_session_id='native-before-compression')
    commit_turn(runs,scope,run='second')
    assert SessionAdmission(pool).admit(scope,'thread',finalize=True)['state']=='history_unavailable'
    from dataclasses import replace
    with pytest.raises(RuntimeError,match='ownership'):
        RunEvents(pool).append(replace(first,fence=first.fence+10),RunFinishedEvent(thread_id='thread',run_id='first'))
    RunEvents(pool).append(first,RunFinishedEvent(thread_id='thread',run_id='first'))
    result=SessionAdmission(pool).admit(scope,'thread',finalize=True)
    event=PostgresRunOutbox(pool).claim(event_id=result['eventId'])
    assert [m['messageId'] for m in event.snapshot['messages']] == ['user-first','assistant-first','user-second','assistant-second']
    assert event.snapshot['nativeSessionId']=='native-second'


def test_projection_excludes_tools_reasoning_and_rejects_incomplete_text():
    message={'id':'u','role':'user','content':'hello'}
    assert visible_messages(message,[{'type':'TEXT_MESSAGE_START','messageId':'a','role':'assistant'},
      {'type':'TOOL_CALL_RESULT','content':'secret tool payload'}, {'type':'REASONING_MESSAGE_CONTENT','delta':'hidden'},
      {'type':'TEXT_MESSAGE_CONTENT','messageId':'a','delta':'visible'}, {'type':'TEXT_MESSAGE_END','messageId':'a'}]) == [
      {'messageId':'u','role':'user','content':'hello'},{'messageId':'a','role':'assistant','content':'visible'}]
    with pytest.raises(ValueError,match='incomplete'):
        visible_messages(message,[{'type':'TEXT_MESSAGE_START','messageId':'a','role':'assistant'}])


def test_migration_refuses_undrained_legacy_outbox_without_mutating_data(storage):
    from pathlib import Path
    from psycopg.errors import RaiseException
    pool,scope=storage
    runs=PostgresRunStore(pool)
    lease,profile=commit_turn(runs,scope)
    with pool.connection() as conn:
        conn.execute("""INSERT INTO hermes_agui_host.run_outbox(project,principal,bot,run_id,profile_revision,profile)
            SELECT project,principal,bot,'run',profile->>'revision',profile FROM hermes_agui_host.bot_state""")
    sql=(Path(__file__).resolve().parents[2]/'hermes_agui/storage/migrations/010_session_snapshots.sql').read_text()
    with pytest.raises(RaiseException,match='cutover blocked'):
        with pool.connection() as conn,conn.transaction():
            conn.execute(sql,prepare=False)
    with pool.connection() as conn:
        assert conn.execute("SELECT status,snapshot FROM hermes_agui_host.run_outbox").fetchone()==('pending',None)
    assert runs.get(scope,'run').status=='completed'
