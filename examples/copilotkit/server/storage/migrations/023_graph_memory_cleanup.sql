BEGIN;
-- Graph Memory Single Pipeline Cleanup:
-- Fail-fast if retired Graph tables or non-single-pipeline rows are non-empty.
-- Operators must run the controlled Graph-only reset tool under a closed maintenance fence first.
DO $$
BEGIN
  IF to_regclass('hermes_agui_runtime.graph_embeddings') IS NOT NULL
     AND EXISTS (SELECT 1 FROM hermes_agui_runtime.graph_embeddings LIMIT 1) THEN
    RAISE EXCEPTION 'Refusing cleanup migration: graph_embeddings is non-empty; run controlled Graph-only reset first';
  END IF;
  IF to_regclass('hermes_agui_runtime.graph_edge_embeddings') IS NOT NULL
     AND EXISTS (SELECT 1 FROM hermes_agui_runtime.graph_edge_embeddings LIMIT 1) THEN
    RAISE EXCEPTION 'Refusing cleanup migration: graph_edge_embeddings is non-empty; run controlled Graph-only reset first';
  END IF;
  IF to_regclass('hermes_agui_runtime.graph_compiler_namespaces') IS NOT NULL
     AND EXISTS (SELECT 1 FROM hermes_agui_runtime.graph_compiler_namespaces WHERE version IN ('v1', 'v2') LIMIT 1) THEN
    RAISE EXCEPTION 'Refusing cleanup migration: legacy v1/v2 compiler namespaces exist; run controlled Graph-only reset first';
  END IF;
  IF EXISTS (
    SELECT 1 FROM hermes_agui_runtime.graph_fact_edges
    WHERE fact_kind <> 'event' OR state_slot_key IS NOT NULL OR from_subject_id = to_subject_id
    LIMIT 1
  ) THEN
    RAISE EXCEPTION 'Refusing cleanup migration: state or self-loop fact edges exist; run controlled Graph-only reset first';
  END IF;
END $$;

-- Drop retired Wiki section embeddings, Fact Edge embeddings, and compiler generation dispatch table.
DROP TABLE IF EXISTS hermes_agui_runtime.graph_embeddings;
DROP TABLE IF EXISTS hermes_agui_runtime.graph_edge_embeddings;
DROP TABLE IF EXISTS hermes_agui_runtime.graph_compiler_namespaces;

-- Enforce single-pipeline fact edge invariant: cross-subject action/association edges only (no state edges, no self-loops).
DROP INDEX IF EXISTS hermes_agui_runtime.graph_fact_state;
ALTER TABLE hermes_agui_runtime.graph_fact_edges
  DROP CONSTRAINT IF EXISTS graph_fact_edges_fact_kind_check;
ALTER TABLE hermes_agui_runtime.graph_fact_edges
  DROP CONSTRAINT IF EXISTS graph_fact_edges_check;
ALTER TABLE hermes_agui_runtime.graph_fact_edges
  DROP CONSTRAINT IF EXISTS graph_fact_edges_no_state_or_self_check;
ALTER TABLE hermes_agui_runtime.graph_fact_edges
  ADD CONSTRAINT graph_fact_edges_no_state_or_self_check
  CHECK (fact_kind = 'event' AND state_slot_key IS NULL AND from_subject_id <> to_subject_id);

-- Update embedding_switch_status() to check only the two retained vector tables:
-- graph_event_embeddings and graph_wiki_identity_embeddings.
CREATE OR REPLACE FUNCTION hermes_agui_runtime.embedding_switch_status() RETURNS text
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
  SELECT CASE
  WHEN EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_event_embeddings)
    OR EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_wiki_identity_embeddings) THEN 'Graph vectors already exist'
  WHEN EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_jobs WHERE state IN ('pending','running','needs_review')) THEN 'Graph jobs pending, running or awaiting review'
  ELSE NULL END
$$;

COMMIT;
