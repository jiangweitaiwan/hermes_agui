"""Unknown visible message time stays unknown; capture time is not event time."""
from hermes_agui.storage.session_snapshots import canonical_messages

def test_capture_time_cannot_change_the_content_hash_or_invent_message_time():
    assert canonical_messages([{'messageId':'u','role':'user','content':'Research a finding'}]) == '[["u","user",null,"Research a finding"]]'
