BEGIN;
-- One database-wide vector space; secrets and request tuning are not its identity.
CREATE FUNCTION hermes_agui_runtime.embedding_identity(snapshot jsonb) RETURNS jsonb
LANGUAGE sql IMMUTABLE STRICT SET search_path=pg_catalog AS $$
 SELECT jsonb_build_array(p - 'capabilities' - 'keyEnv',m->'model',m->'dimension',m->'version')
 FROM jsonb_array_elements(snapshot->'llm'->'models') m,
      jsonb_array_elements(snapshot->'llm'->'providers') p
 WHERE m->>'alias'='graph_embedding' AND p->>'id'=m->>'provider'
$$;
CREATE FUNCTION hermes_agui_runtime.embedding_switch_status() RETURNS text
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT CASE
 WHEN EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_embeddings)
   OR EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_edge_embeddings) THEN 'Graph vectors already exist'
 WHEN EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_jobs WHERE state IN ('pending','running')) THEN 'Graph jobs pending or running'
 ELSE NULL END
$$;
CREATE FUNCTION hermes_agui_runtime.guard_embedding_switch() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE prior jsonb; target jsonb; reason text;
BEGIN
 SELECT snapshot INTO prior FROM hermes_agui_runtime.llm_releases WHERE scope=OLD.scope AND release_id=OLD.release_id;
 SELECT snapshot INTO target FROM hermes_agui_runtime.llm_releases WHERE scope=NEW.scope AND release_id=NEW.release_id;
 IF hermes_agui_runtime.embedding_identity(prior) IS NOT DISTINCT FROM hermes_agui_runtime.embedding_identity(target) THEN RETURN NEW; END IF;
 -- Do not wait on long-running external requests or deadlock a publication.
 IF NOT pg_try_advisory_xact_lock(92017012) THEN RAISE EXCEPTION 'Graph execution running; embedding locked'; END IF;
 reason := hermes_agui_runtime.embedding_switch_status();
 IF reason IS NOT NULL THEN RAISE EXCEPTION 'Embedding locked: %',reason; END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER embedding_switch BEFORE UPDATE ON hermes_agui_runtime.llm_active_release
 FOR EACH ROW EXECUTE FUNCTION hermes_agui_runtime.guard_embedding_switch();
CREATE FUNCTION hermes_agui_runtime.guard_graph_identity() RETURNS trigger
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
DECLARE active jsonb; pinned jsonb; identity jsonb; p jsonb; m jsonb; fp jsonb;
BEGIN
 PERFORM pg_advisory_xact_lock_shared(92017012);
 SELECT r.snapshot INTO active FROM hermes_agui_runtime.llm_active_release a
 JOIN hermes_agui_runtime.llm_releases r USING(scope,release_id) WHERE a.scope='deployment';
 IF active IS NULL THEN RETURN NEW; END IF;
 identity := hermes_agui_runtime.embedding_identity(active);
 IF TG_TABLE_NAME='graph_jobs' THEN
   IF NEW.state NOT IN ('pending','running','completed') THEN RETURN NEW; END IF;
   SELECT snapshot INTO pinned FROM hermes_agui_runtime.llm_releases WHERE scope=NEW.llm_scope AND release_id=NEW.llm_release_id;
   IF hermes_agui_runtime.embedding_identity(pinned) IS DISTINCT FROM identity THEN RAISE EXCEPTION 'Incompatible Graph job embedding identity'; END IF;
 ELSE
   p := identity->0;
   SELECT value INTO m FROM jsonb_array_elements(active->'llm'->'models') WHERE value->>'alias'='graph_embedding';
   IF p->>'driver'='vertex' THEN
     fp := jsonb_build_array('vertex',p->>'id',p->>'project',p->>'location',m->>'model',m->'dimension',m->>'version','SEMANTIC_SIMILARITY','autoTruncate:false');
   ELSE
     fp := jsonb_build_array(p->>'driver',p->>'id',rtrim(p->>'baseUrl','/'),m->>'model',m->'dimension',m->>'version','symmetric','raw');
   END IF;
   IF ((NEW.model::jsonb)->>0)::jsonb IS DISTINCT FROM fp THEN RAISE EXCEPTION 'Incompatible Graph vector embedding identity'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE TRIGGER embedding_identity BEFORE INSERT OR UPDATE ON hermes_agui_runtime.graph_jobs
 FOR EACH ROW EXECUTE FUNCTION hermes_agui_runtime.guard_graph_identity();
CREATE TRIGGER embedding_identity BEFORE INSERT OR UPDATE ON hermes_agui_runtime.graph_embeddings
 FOR EACH ROW EXECUTE FUNCTION hermes_agui_runtime.guard_graph_identity();
CREATE TRIGGER embedding_identity BEFORE INSERT OR UPDATE ON hermes_agui_runtime.graph_edge_embeddings
 FOR EACH ROW EXECUTE FUNCTION hermes_agui_runtime.guard_graph_identity();
REVOKE ALL ON FUNCTION hermes_agui_runtime.embedding_switch_status() FROM PUBLIC;
REVOKE ALL ON FUNCTION hermes_agui_runtime.guard_embedding_switch() FROM PUBLIC;
REVOKE ALL ON FUNCTION hermes_agui_runtime.guard_graph_identity() FROM PUBLIC;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='hermes_llm_admin') THEN
 GRANT EXECUTE ON FUNCTION hermes_agui_runtime.embedding_switch_status() TO hermes_llm_admin;
 END IF;
END $$;
COMMIT;
