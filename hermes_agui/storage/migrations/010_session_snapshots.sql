-- Additive: existing completions remain immutable and must be drained before V6 cutover.
DO $$ BEGIN
 IF EXISTS (SELECT 1 FROM hermes_agui_host.run_outbox WHERE status IN ('pending','leased','failed')) THEN
  RAISE EXCEPTION 'Session snapshot cutover blocked: drain legacy completion outbox with compatible consumers; data preserved';
 END IF;
END $$;
ALTER TABLE hermes_agui_host.runs ADD COLUMN native_session_id text, ADD COLUMN committed_profile_revision text;
ALTER TABLE hermes_agui_host.run_outbox ADD COLUMN snapshot jsonb;
CREATE TABLE hermes_agui_host.session_activity (
 project text NOT NULL, principal text NOT NULL, bot text NOT NULL, thread_id text NOT NULL,
 sequence bigint NOT NULL DEFAULT 0, admitted_sequence bigint NOT NULL DEFAULT 0,
 snapshot_version bigint NOT NULL DEFAULT 0, last_activity timestamptz NOT NULL DEFAULT clock_timestamp(),
 content_hash text, admission_reason text, diagnostic text,
 PRIMARY KEY(project,principal,bot,thread_id)
);
CREATE TABLE hermes_agui_host.session_transcript (
 project text NOT NULL, principal text NOT NULL, bot text NOT NULL, thread_id text NOT NULL,
 sequence bigint NOT NULL, run_id text NOT NULL, messages jsonb NOT NULL,
 native_session_id text NOT NULL, profile_revision text NOT NULL,
 PRIMARY KEY(project,principal,bot,thread_id,sequence), UNIQUE(project,principal,bot,run_id),
 FOREIGN KEY(project,principal,bot,run_id) REFERENCES hermes_agui_host.runs
);
CREATE INDEX session_activity_due ON hermes_agui_host.session_activity(last_activity)
 WHERE sequence>admitted_sequence;
INSERT INTO hermes_agui_host.schema_version VALUES (10);
