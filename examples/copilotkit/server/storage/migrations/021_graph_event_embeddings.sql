BEGIN;
-- Event-based retrieval (v4): one replaceable vector per Event narrative and embedding space.
-- Additive only: events, edges, evidence and edge vectors are untouched.
CREATE TABLE IF NOT EXISTS hermes_agui_runtime.graph_event_embeddings (
 ns text NOT NULL REFERENCES hermes_agui_runtime.graph_namespaces(id),event_id text NOT NULL,model text NOT NULL,
 dimension integer NOT NULL CHECK(dimension BETWEEN 1 AND 8192),vector jsonb NOT NULL,
 content_hash text NOT NULL CHECK(length(content_hash)=64),indexed_at text NOT NULL,
 PRIMARY KEY(ns,event_id,model),FOREIGN KEY(ns,event_id) REFERENCES hermes_agui_runtime.graph_events(ns,event_id));
-- Subject -> incident edges -> event membership lookup.
CREATE INDEX IF NOT EXISTS graph_event_edge_member ON hermes_agui_runtime.graph_event_edge_evidence(ns,event_id,edge_id);
-- Same database-wide vector identity rule as Graph edge/section vectors.
CREATE TRIGGER embedding_identity BEFORE INSERT OR UPDATE ON hermes_agui_runtime.graph_event_embeddings
 FOR EACH ROW EXECUTE FUNCTION hermes_agui_runtime.guard_graph_identity();
CREATE OR REPLACE FUNCTION hermes_agui_runtime.embedding_switch_status() RETURNS text
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT CASE
 WHEN EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_embeddings)
   OR EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_edge_embeddings)
   OR EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_event_embeddings) THEN 'Graph vectors already exist'
 WHEN EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_jobs WHERE state IN ('pending','running','needs_review')) THEN 'Graph jobs pending, running or awaiting review'
 ELSE NULL END
$$;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='hermes_runtime') THEN
   GRANT SELECT,INSERT,UPDATE,DELETE ON hermes_agui_runtime.graph_event_embeddings TO hermes_runtime;
 END IF;
END $$;
COMMIT;
