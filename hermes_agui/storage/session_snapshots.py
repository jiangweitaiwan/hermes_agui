"""Committed Host visible transcript and database-clock session admission.

Replay events are a transport cache. This ledger is retained independently and
commits only complete successful runs; it never reads client history or model context.
"""
import hashlib
import json
import os

from hermes_agui.storage.completion_delivery import _SENSITIVE
from hermes_agui.storage.profile import BotScope

MAX_SNAPSHOT_BYTES = 256 * 1024


def canonical_messages(messages):
    # Same ordered tuple encoding as the Runtime. Absent timestamps stay null.
    return json.dumps([[m['messageId'], m['role'], m.get('timestamp'), m['content']]
                       for m in messages], ensure_ascii=False, separators=(',', ':'))


def visible_messages(message, events):
    if not message or message.get('role') != 'user' or not message.get('id'):
        raise ValueError('history_unavailable')
    result = [{'messageId': message['id'], 'role': 'user', 'content': message['content']}]
    active = None
    seen = {message['id']}
    for event in events:
        kind = event['type']
        if kind == 'TEXT_MESSAGE_START':
            identifier = event.get('messageId')
            if active is not None or event.get('role') != 'assistant' or not identifier or identifier in seen:
                raise ValueError('history_invalid')
            seen.add(identifier)
            active = {'messageId': identifier, 'role': 'assistant', 'content': ''}
        elif kind == 'TEXT_MESSAGE_CONTENT':
            if active is None or active['messageId'] != event.get('messageId'):
                raise ValueError('history_invalid')
            active['content'] += event['delta']
        elif kind == 'TEXT_MESSAGE_END':
            if active is None or active['messageId'] != event.get('messageId'):
                raise ValueError('history_invalid')
            if active['content'].strip():
                result.append(active)
            active = None
    if active is not None or len(result) < 2 or not result[0]['content'].strip():
        raise ValueError('history_incomplete')
    return result


def commit_visible(conn, lease):
    """Called under the bot ownership lock after successful terminal replay persistence."""
    scope = lease.scope
    key = (scope.project, scope.principal, scope.bot)
    row = conn.execute('''SELECT thread_id,input,native_session_id,committed_profile_revision FROM hermes_agui_host.runs
        WHERE (project,principal,bot,run_id)=(%s,%s,%s,%s) AND status='completed' ''',
        (*key, lease.run_id)).fetchone()
    if row is None or row[2] is None:
        return
    thread, message, tip, profile = row
    if conn.execute('''SELECT 1 FROM hermes_agui_host.session_transcript
        WHERE (project,principal,bot,run_id)=(%s,%s,%s,%s)''', (*key, lease.run_id)).fetchone():
        return
    events = conn.execute('''SELECT payload FROM hermes_agui_host.run_events
        WHERE (project,principal,bot,run_id)=(%s,%s,%s,%s) ORDER BY seq''', (*key, lease.run_id)).fetchall()
    messages = visible_messages(message, [e[0] for e in events])
    conn.execute('''INSERT INTO hermes_agui_host.session_activity(project,principal,bot,thread_id)
        VALUES (%s,%s,%s,%s) ON CONFLICT DO NOTHING''', (*key, thread))
    sequence = conn.execute('''UPDATE hermes_agui_host.session_activity
        SET sequence=sequence+1,last_activity=clock_timestamp(),diagnostic=NULL
        WHERE (project,principal,bot,thread_id)=(%s,%s,%s,%s) RETURNING sequence''', (*key, thread)).fetchone()[0]
    conn.execute('''INSERT INTO hermes_agui_host.session_transcript
        (project,principal,bot,thread_id,sequence,run_id,messages,native_session_id,profile_revision)
        VALUES (%s,%s,%s,%s,%s,%s,%s::jsonb,%s,%s)''',
        (*key, thread, sequence, lease.run_id, json.dumps(messages), tip, profile))


class SessionAdmission:
    def __init__(self, pool, *, idle_seconds=None, min_turns=None, min_bytes=None):
        self.pool = pool
        self.idle = int(os.environ.get('AGUI_SESSION_IDLE_SECONDS', '1800')) if idle_seconds is None else idle_seconds
        self.min_turns = int(os.environ.get('AGUI_SESSION_MIN_TURNS', '1')) if min_turns is None else min_turns
        self.min_bytes = int(os.environ.get('AGUI_SESSION_MIN_BYTES', '1')) if min_bytes is None else min_bytes
        if self.idle < 1 or self.min_turns < 1 or self.min_bytes < 1:
            raise ValueError('Invalid session admission policy')

    def admit(self, scope, thread, *, finalize=False):
        key = (scope.project, scope.principal, scope.bot)
        with self.pool.connection() as conn, conn.transaction():
            if not conn.execute('SELECT hermes_agui_host.acquire_completion_delivery()').fetchone()[0]:
                return {'state': 'maintenance'}
            # Same lock order as native run begin/finish: no running or newly committed turn can race capture.
            state = conn.execute('''SELECT active_run,profile FROM hermes_agui_host.bot_state
                WHERE (project,principal,bot)=(%s,%s,%s) FOR UPDATE''', key).fetchone()
            if state is None:
                raise LookupError('Unknown scope')
            if state[0] is not None:
                return {'state': 'running'}
            row = conn.execute('''SELECT sequence,admitted_sequence,snapshot_version,
                last_activity<=clock_timestamp()-make_interval(secs => %s)
                FROM hermes_agui_host.session_activity WHERE (project,principal,bot,thread_id)=(%s,%s,%s,%s)
                FOR UPDATE''', (self.idle, *key, thread)).fetchone()
            if row is None:
                old=conn.execute("SELECT 1 FROM hermes_agui_host.runs WHERE (project,principal,bot,thread_id)=(%s,%s,%s,%s) AND status='completed' LIMIT 1",(*key,thread)).fetchone()
                return {'state':'history_unavailable' if old else 'empty'}
            if row[0] == row[1]:
                return {'state': 'unchanged'}
            if not finalize and not row[3]:
                return {'state': 'waiting'}
            size=conn.execute("""SELECT COALESCE(sum(jsonb_array_length(messages)),0),
                COALESCE(sum(octet_length(messages::text)),0) FROM hermes_agui_host.session_transcript
                WHERE (project,principal,bot,thread_id)=(%s,%s,%s,%s)""",(*key,thread)).fetchone()
            if size[0]>4096 or size[1]>4*MAX_SNAPSHOT_BYTES:
                conn.execute("""UPDATE hermes_agui_host.session_activity SET diagnostic='too_large'
                    WHERE (project,principal,bot,thread_id)=(%s,%s,%s,%s)""",(*key,thread))
                return {'state':'too_large'}
            rows = conn.execute('''SELECT t.run_id,t.messages,t.native_session_id,t.profile_revision
                FROM hermes_agui_host.session_transcript t JOIN hermes_agui_host.runs r USING(project,principal,bot,run_id)
                WHERE (t.project,t.principal,t.bot,t.thread_id)=(%s,%s,%s,%s) ORDER BY r.fence''', (*key, thread)).fetchall()
            missing = conn.execute('''SELECT 1 FROM hermes_agui_host.runs r
                WHERE (r.project,r.principal,r.bot,r.thread_id)=(%s,%s,%s,%s) AND r.status='completed'
                AND NOT EXISTS (SELECT 1 FROM hermes_agui_host.session_transcript t
                  WHERE (t.project,t.principal,t.bot,t.run_id)=(r.project,r.principal,r.bot,r.run_id)) LIMIT 1''',
                (*key, thread)).fetchone()
            messages = [m for r in rows for m in r[1]]
            encoded = canonical_messages(messages)
            diagnostic = ('history_unavailable' if missing else 'too_large' if len(encoded.encode()) > MAX_SNAPSHOT_BYTES
                          else 'sensitive' if _SENSITIVE.search(encoded) else None)
            if len(messages)>4096:
                diagnostic='too_large'
            if any(len(m['messageId'])>200 or '\0' in m['content'] for m in messages):
                diagnostic='invalid_visible_message'
            if len({m['messageId'] for m in messages}) != len(messages):
                diagnostic = 'duplicate_message_id'
            if diagnostic:
                conn.execute('''UPDATE hermes_agui_host.session_activity SET diagnostic=%s
                    WHERE (project,principal,bot,thread_id)=(%s,%s,%s,%s)''', (diagnostic, *key, thread))
                return {'state': diagnostic}
            if not finalize and (len(rows) < self.min_turns or len(encoded.encode()) < self.min_bytes):
                conn.execute("UPDATE hermes_agui_host.session_activity SET diagnostic='below_threshold' WHERE (project,principal,bot,thread_id)=(%s,%s,%s,%s)",(*key,thread))
                return {'state': 'below_threshold'}
            content_hash = hashlib.sha256(encoded.encode()).hexdigest()
            captured = conn.execute('SELECT clock_timestamp()').fetchone()[0].isoformat()
            snapshot = {'contractVersion': 2, 'namespace': {'projectId': scope.project, 'principal': scope.principal,
                        'botId': scope.bot, 'visibility': 'bot_private'}, 'threadId': thread,
                        'logicalSessionId': thread, 'nativeSessionId': rows[-1][2], 'snapshotVersion': row[2]+1,
                        'profileRevision': rows[-1][3], 'capturedAt': captured, 'messages': messages,
                        'contentHash': content_hash, 'admissionReason': 'finalize' if finalize else 'idle'}
            event = conn.execute('''INSERT INTO hermes_agui_host.run_outbox
                (project,principal,bot,run_id,profile_revision,profile,snapshot)
                VALUES (%s,%s,%s,%s,%s,%s::jsonb,%s::jsonb) RETURNING id''',
                (*key, rows[-1][0], state[1]['revision'], json.dumps(state[1]), json.dumps(snapshot))).fetchone()[0]
            conn.execute('''UPDATE hermes_agui_host.session_activity SET admitted_sequence=sequence,
                snapshot_version=snapshot_version+1,content_hash=%s,admission_reason=%s,diagnostic=NULL
                WHERE (project,principal,bot,thread_id)=(%s,%s,%s,%s)''',
                (content_hash, snapshot['admissionReason'], *key, thread))
            return {'state': 'admitted', 'eventId': event, 'snapshotVersion': snapshot['snapshotVersion'],
                    'messageCount': len(messages), 'reason': snapshot['admissionReason']}

    def due(self, limit=100):
        with self.pool.connection() as conn:
            rows = conn.execute('''SELECT project,principal,bot,thread_id FROM hermes_agui_host.session_activity
                WHERE sequence>admitted_sequence AND diagnostic IS NULL AND last_activity<=clock_timestamp()-make_interval(secs => %s)
                ORDER BY last_activity LIMIT %s''', (self.idle, limit)).fetchall()
        return [self.admit(BotScope(*r[:3]), r[3]) for r in rows]
