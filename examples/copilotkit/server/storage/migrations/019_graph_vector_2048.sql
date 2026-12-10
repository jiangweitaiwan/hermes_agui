BEGIN;
-- Do not convert, erase, or reinterpret existing vector spaces.
LOCK TABLE hermes_agui_runtime.graph_embeddings, hermes_agui_runtime.graph_edge_embeddings IN ACCESS EXCLUSIVE MODE;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_embeddings)
 OR EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_edge_embeddings) THEN
   RAISE EXCEPTION '2048 dimension migration requires empty Graph vector tables; preserve existing data and stop deployment';
 END IF;
 IF EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_jobs WHERE state IN ('pending','running')) THEN
   RAISE EXCEPTION 'Drain Graph jobs before 2048 dimension migration';
 END IF;
END $$;
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;
ALTER TABLE hermes_agui_runtime.graph_embeddings
 ALTER COLUMN vector TYPE public.vector(2048) USING vector::public.vector(2048);
ALTER TABLE hermes_agui_runtime.graph_edge_embeddings
 ALTER COLUMN vector TYPE public.vector(2048) USING vector::text::public.vector(2048),
 ADD CONSTRAINT graph_edge_dimension_2048 CHECK (dimension = 2048);
-- Exact search remains in the existing retrievers. No HNSW/IVFFlat index:
-- standard vector ANN indexes support at most 2000 dimensions.
COMMIT;
