-- Complete-session candidates have distinct immutable source identities. The old
-- source tombstone and the active pointer commit with Graph publication.
CREATE TABLE hermes_agui_runtime.graph_session_snapshots (
 ns text NOT NULL, source uuid NOT NULL, logical_key text NOT NULL, version bigint NOT NULL CHECK(version>0),
 content_hash text NOT NULL, metadata jsonb NOT NULL, state text NOT NULL DEFAULT 'candidate'
 CHECK(state IN ('candidate','active','superseded','revoked')), PRIMARY KEY(ns,source),
 UNIQUE(ns,logical_key,version), UNIQUE(ns,logical_key,content_hash)
);
CREATE TABLE hermes_agui_runtime.graph_session_heads (
 ns text NOT NULL, logical_key text NOT NULL, active_source uuid, active_version bigint NOT NULL DEFAULT 0,
 revoked boolean NOT NULL DEFAULT false, PRIMARY KEY(ns,logical_key)
);
CREATE TABLE hermes_agui_runtime.graph_snapshot_repairs (
 ns text NOT NULL, subject_id text NOT NULL, generation bigint NOT NULL DEFAULT 1, PRIMARY KEY(ns,subject_id)
);
