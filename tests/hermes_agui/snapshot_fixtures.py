"""Create a successful native turn with its Host-owned visible event projection."""
from types import SimpleNamespace
from uuid import uuid4
from ag_ui.core import RunFinishedEvent, TextMessageStartEvent, TextMessageContentEvent, TextMessageEndEvent
from hermes_agui.storage.run_events import RunEvents
from hermes_agui.storage.profile import ProfileRevision


def commit_turn(runs, scope, thread='thread', run='run', text='研究資料庫備份', answer='已整理備份步驟。', *, finish=True):
    lease = runs.begin(scope, thread, run, uuid4(), 90)
    events = RunEvents(runs.pool)
    events.input(lease, SimpleNamespace(message_id='user-'+run, text=text))
    events.append(lease, TextMessageStartEvent(message_id='assistant-'+run, role='assistant'))
    events.append(lease, TextMessageContentEvent(message_id='assistant-'+run, delta=answer))
    events.append(lease, TextMessageEndEvent(message_id='assistant-'+run))
    profile = ProfileRevision(uuid4().hex, ())
    if finish:
        assert runs.finish(lease, status='completed', profile=profile, native_session_id='native-'+run,
                           expected_revision=runs.profile(scope).revision if runs.profile(scope) else None)
        events.append(lease, RunFinishedEvent(thread_id=thread, run_id=run))
    return lease, profile
