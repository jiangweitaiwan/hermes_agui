BEGIN;
-- Graph Memory V5 (Wiki-first Ingest, Dreaming, Canonical Redirects & Wiki States).
-- Strictly additive: V1/V2/V4 tables, data, and constraints remain intact and readable.

-- 1. Allow 'v5' compiler generation in graph_compiler_namespaces.
ALTER TABLE hermes_agui_runtime.graph_compiler_namespaces
  DROP CONSTRAINT IF EXISTS graph_compiler_namespaces_version_check;
ALTER TABLE hermes_agui_runtime.graph_compiler_namespaces
  ADD CONSTRAINT graph_compiler_namespaces_version_check CHECK (version IN ('v1', 'v2', 'v5'));

-- 2. Structured Wiki State claims/evidence (source-backed, immutable evidence rows).
CREATE TABLE IF NOT EXISTS hermes_agui_runtime.graph_subject_state_evidence (
  ns text NOT NULL REFERENCES hermes_agui_runtime.graph_namespaces(id),
  state_id text NOT NULL CHECK (length(state_id) BETWEEN 1 AND 200),
  subject_id text NOT NULL,
  property text NOT NULL CHECK (length(property) BETWEEN 1 AND 120),
  scope text NOT NULL DEFAULT '',
  source_id uuid NOT NULL,
  source_version integer NOT NULL,
  quote_hash text NOT NULL CHECK (length(quote_hash) = 64),
  occurred_from text,
  data jsonb NOT NULL,
  PRIMARY KEY (ns, state_id, source_id, source_version, quote_hash),
  FOREIGN KEY (ns, subject_id) REFERENCES hermes_agui_runtime.graph_subjects(ns, subject_id),
  FOREIGN KEY (ns, source_id, source_version) REFERENCES hermes_agui_runtime.graph_sources(ns, id, version)
);
CREATE INDEX IF NOT EXISTS graph_state_subject_prop
  ON hermes_agui_runtime.graph_subject_state_evidence(ns, subject_id, property, scope);
CREATE INDEX IF NOT EXISTS graph_state_source
  ON hermes_agui_runtime.graph_subject_state_evidence(ns, source_id, source_version);

-- 3. Independent Event <-> Subject membership & narrative evidence (0-edge Events are legal).
CREATE TABLE IF NOT EXISTS hermes_agui_runtime.graph_event_memberships (
  ns text NOT NULL REFERENCES hermes_agui_runtime.graph_namespaces(id),
  event_id text NOT NULL,
  subject_id text NOT NULL,
  source_id uuid NOT NULL,
  source_version integer NOT NULL,
  quote_hash text NOT NULL CHECK (length(quote_hash) = 64),
  data jsonb NOT NULL,
  PRIMARY KEY (ns, event_id, subject_id, source_id, source_version, quote_hash),
  FOREIGN KEY (ns, event_id) REFERENCES hermes_agui_runtime.graph_events(ns, event_id),
  FOREIGN KEY (ns, subject_id) REFERENCES hermes_agui_runtime.graph_subjects(ns, subject_id),
  FOREIGN KEY (ns, source_id, source_version) REFERENCES hermes_agui_runtime.graph_sources(ns, id, version)
);
CREATE INDEX IF NOT EXISTS graph_event_membership_subject
  ON hermes_agui_runtime.graph_event_memberships(ns, subject_id, event_id);
CREATE INDEX IF NOT EXISTS graph_event_membership_source
  ON hermes_agui_runtime.graph_event_memberships(ns, source_id, source_version);

-- 4. Dreaming merge decision audit & cache log.
CREATE TABLE IF NOT EXISTS hermes_agui_runtime.graph_merge_decisions (
  ns text NOT NULL REFERENCES hermes_agui_runtime.graph_namespaces(id),
  decision_id text NOT NULL CHECK (length(decision_id) BETWEEN 1 AND 200),
  pair_key text NOT NULL CHECK (length(pair_key) BETWEEN 1 AND 512),
  left_subject_id text NOT NULL,
  right_subject_id text NOT NULL,
  winner_subject_id text,
  loser_subject_id text,
  left_revision text NOT NULL,
  right_revision text NOT NULL,
  decision text NOT NULL CHECK (decision IN ('same', 'different', 'uncertain')),
  status text NOT NULL CHECK (status IN ('dry_run', 'committed', 'reverted', 'failed', 'skipped')),
  score double precision NOT NULL,
  verifier_fingerprint text NOT NULL,
  data jsonb NOT NULL,
  created_at text NOT NULL,
  updated_at text NOT NULL,
  PRIMARY KEY (ns, decision_id),
  FOREIGN KEY (ns, left_subject_id) REFERENCES hermes_agui_runtime.graph_subjects(ns, subject_id),
  FOREIGN KEY (ns, right_subject_id) REFERENCES hermes_agui_runtime.graph_subjects(ns, subject_id)
);
CREATE INDEX IF NOT EXISTS graph_merge_decision_cache
  ON hermes_agui_runtime.graph_merge_decisions(ns, pair_key, left_revision, right_revision, verifier_fingerprint);

-- 5. Flat canonical subject redirect mapping (original member -> active canonical root).
CREATE TABLE IF NOT EXISTS hermes_agui_runtime.graph_subject_redirects (
  ns text NOT NULL REFERENCES hermes_agui_runtime.graph_namespaces(id),
  subject_id text NOT NULL,
  canonical_subject_id text NOT NULL,
  merge_decision_id text NOT NULL,
  active boolean NOT NULL DEFAULT true,
  updated_at text NOT NULL,
  PRIMARY KEY (ns, subject_id),
  CHECK (subject_id <> canonical_subject_id),
  FOREIGN KEY (ns, subject_id) REFERENCES hermes_agui_runtime.graph_subjects(ns, subject_id),
  FOREIGN KEY (ns, canonical_subject_id) REFERENCES hermes_agui_runtime.graph_subjects(ns, subject_id),
  FOREIGN KEY (ns, merge_decision_id) REFERENCES hermes_agui_runtime.graph_merge_decisions(ns, decision_id)
);
CREATE INDEX IF NOT EXISTS graph_subject_redirect_canonical
  ON hermes_agui_runtime.graph_subject_redirects(ns, canonical_subject_id, active);

-- 6. Wiki Identity Embeddings for Dreaming candidate search (reuses guard_graph_identity).
CREATE TABLE IF NOT EXISTS hermes_agui_runtime.graph_wiki_identity_embeddings (
  ns text NOT NULL REFERENCES hermes_agui_runtime.graph_namespaces(id),
  subject_id text NOT NULL,
  model text NOT NULL,
  dimension integer NOT NULL CHECK (dimension BETWEEN 1 AND 8192),
  vector jsonb NOT NULL,
  content_hash text NOT NULL CHECK (length(content_hash) = 64),
  revision text NOT NULL,
  indexed_at text NOT NULL,
  PRIMARY KEY (ns, subject_id, model),
  FOREIGN KEY (ns, subject_id) REFERENCES hermes_agui_runtime.graph_subjects(ns, subject_id)
);
CREATE TRIGGER embedding_identity BEFORE INSERT OR UPDATE ON hermes_agui_runtime.graph_wiki_identity_embeddings
  FOR EACH ROW EXECUTE FUNCTION hermes_agui_runtime.guard_graph_identity();

-- 7. Durable Dreaming queue / outbox jobs.
CREATE TABLE IF NOT EXISTS hermes_agui_runtime.graph_dreaming_jobs (
  ns text NOT NULL REFERENCES hermes_agui_runtime.graph_namespaces(id),
  job_key text NOT NULL CHECK (length(job_key) BETWEEN 1 AND 512),
  subject_id text NOT NULL,
  revision text NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'running', 'completed', 'failed')),
  attempts integer NOT NULL DEFAULT 0,
  lease_token text,
  lease_until text,
  next_attempt_at text NOT NULL,
  last_error text,
  created_at text NOT NULL,
  updated_at text NOT NULL,
  PRIMARY KEY (ns, job_key),
  FOREIGN KEY (ns, subject_id) REFERENCES hermes_agui_runtime.graph_subjects(ns, subject_id)
);
CREATE INDEX IF NOT EXISTS graph_dreaming_jobs_due
  ON hermes_agui_runtime.graph_dreaming_jobs(ns, status, next_attempt_at);

-- Update embedding_switch_status() to include wiki identity vectors.
CREATE OR REPLACE FUNCTION hermes_agui_runtime.embedding_switch_status() RETURNS text
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT CASE
  WHEN EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_embeddings)
    OR EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_edge_embeddings)
    OR EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_event_embeddings)
    OR EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_wiki_identity_embeddings) THEN 'Graph vectors already exist'
  WHEN EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_jobs WHERE state IN ('pending','running','needs_review')) THEN 'Graph jobs pending, running or awaiting review'
  ELSE NULL END
$$;

DO $$ BEGIN
  IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='hermes_runtime') THEN
    GRANT SELECT,INSERT,UPDATE,DELETE ON
      hermes_agui_runtime.graph_subject_state_evidence,
      hermes_agui_runtime.graph_event_memberships,
      hermes_agui_runtime.graph_merge_decisions,
      hermes_agui_runtime.graph_subject_redirects,
      hermes_agui_runtime.graph_wiki_identity_embeddings,
      hermes_agui_runtime.graph_dreaming_jobs
    TO hermes_runtime;
  END IF;
END $$;
COMMIT;
