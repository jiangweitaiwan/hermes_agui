BEGIN;
ALTER TABLE hermes_agui_runtime.graph_jobs DROP CONSTRAINT graph_jobs_state_check;
ALTER TABLE hermes_agui_runtime.graph_jobs ADD CONSTRAINT graph_jobs_state_check CHECK(state IN ('pending','running','needs_review','completed','failed','cancelled'));
CREATE TABLE hermes_agui_runtime.graph_ingest_stage_artifacts (
 id uuid PRIMARY KEY, job_id uuid NOT NULL REFERENCES hermes_agui_runtime.graph_jobs(id) ON DELETE CASCADE,
 stage text NOT NULL, attempt integer NOT NULL CHECK(attempt>0), status text NOT NULL CHECK(status IN ('running','generated','accepted','needs_review','rejected','failed','superseded')),
 identity text NOT NULL, raw_output text, data jsonb NOT NULL, created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
 UNIQUE(job_id,stage,attempt)
);
CREATE INDEX graph_ingest_artifact_job_stage ON hermes_agui_runtime.graph_ingest_stage_artifacts(job_id,stage);
CREATE INDEX graph_ingest_artifact_created ON hermes_agui_runtime.graph_ingest_stage_artifacts(created_at);
CREATE TABLE hermes_agui_runtime.graph_ingest_call_budgets (
 job_id uuid REFERENCES hermes_agui_runtime.graph_jobs(id) ON DELETE CASCADE, identity text NOT NULL, calls integer NOT NULL CHECK(calls BETWEEN 1 AND 3), PRIMARY KEY(job_id,identity)
);
-- Publication completion is committed in the existing graph write transaction.
ALTER TABLE hermes_agui_runtime.graph_jobs ADD COLUMN publication jsonb;
ALTER TABLE hermes_agui_runtime.graph_jobs ADD COLUMN embedding_status text NOT NULL DEFAULT 'pending' CHECK(embedding_status IN ('pending','running','completed','failed'));
-- Only an explicit leased Regenerate operation may replace a release pin.
CREATE OR REPLACE FUNCTION hermes_agui_runtime.llm_job_pin_immutable() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF NEW.llm_scope IS DISTINCT FROM OLD.llm_scope THEN RAISE EXCEPTION 'immutable job release scope'; END IF;
  IF NEW.llm_release_id IS DISTINCT FROM OLD.llm_release_id AND NOT COALESCE((
    current_setting('hermes.ingest_regenerate',true)=NEW.id::text
    AND OLD.state IN ('failed','needs_review','cancelled') AND NEW.state=OLD.state AND OLD.token=NEW.token AND OLD.lease>clock_timestamp()
    AND OLD.publication IS NULL AND NEW.publication IS NULL
    AND EXISTS(SELECT 1 FROM hermes_agui_runtime.llm_active_release a WHERE a.scope=NEW.llm_scope AND a.release_id=NEW.llm_release_id)
  ),false) THEN RAISE EXCEPTION 'immutable job release pin'; END IF;
  IF NEW.llm_release_id IS NOT NULL AND NEW.state='running' AND NEW.token IS DISTINCT FROM OLD.token
    AND current_setting('hermes.llm_contract',true) IS DISTINCT FROM 'management-part-2' THEN RAISE EXCEPTION 'pinned job requires current reader'; END IF;
  IF NEW.llm_release_id IS NOT NULL AND NEW.state='completed' AND OLD.state<>'completed'
    AND current_setting('hermes.llm_release_id',true) IS DISTINCT FROM NEW.llm_release_id THEN RAISE EXCEPTION 'pinned job requires verified release publication'; END IF;
  RETURN NEW;
END $$;
-- Review checkpoints also pin the database-wide embedding identity.
CREATE OR REPLACE FUNCTION hermes_agui_runtime.embedding_switch_status() RETURNS text
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT CASE
 WHEN EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_embeddings)
   OR EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_edge_embeddings) THEN 'Graph vectors already exist'
 WHEN EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_jobs WHERE state IN ('pending','running','needs_review')) THEN 'Graph jobs pending, running or awaiting review'
 ELSE NULL END
$$;
COMMIT;
