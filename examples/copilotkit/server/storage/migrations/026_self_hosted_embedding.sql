BEGIN;
CREATE EXTENSION IF NOT EXISTS vector WITH SCHEMA public;
-- Install the capability without changing the active schema or release at migration time.
CREATE FUNCTION hermes_agui_runtime.initialize_empty_1024() RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog AS $$
BEGIN
PERFORM pg_advisory_xact_lock(92017012);
LOCK TABLE hermes_agui_runtime.deployment_fence IN SHARE MODE;
LOCK TABLE hermes_agui_runtime.graph_event_embeddings, hermes_agui_runtime.graph_wiki_identity_embeddings,
 hermes_agui_runtime.graph_jobs, hermes_agui_runtime.graph_dreaming_jobs IN ACCESS EXCLUSIVE MODE;
 IF NOT EXISTS(SELECT 1 FROM hermes_agui_runtime.deployment_fence WHERE singleton AND closed AND jobs_closed) THEN
   RAISE EXCEPTION 'Close deployment and job admission before empty-space migration';
 END IF;
 IF EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_event_embeddings)
 OR EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_wiki_identity_embeddings)
 OR EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_jobs WHERE state NOT IN ('cancelled'))
 OR EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_dreaming_jobs WHERE status <> 'completed') THEN
   RAISE EXCEPTION 'Empty-space migration blocked: preserve vectors and reconcile jobs (including completed embedding retries)';
 END IF;
IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='hermes_agui_runtime.graph_event_embeddings'::regclass AND conname='graph_event_dimension_1024') THEN
ALTER TABLE hermes_agui_runtime.graph_event_embeddings
 ALTER COLUMN vector TYPE public.vector(1024) USING vector::text::public.vector(1024),
 ADD CONSTRAINT graph_event_dimension_1024 CHECK(dimension=1024);
END IF;
IF NOT EXISTS(SELECT 1 FROM pg_constraint WHERE conrelid='hermes_agui_runtime.graph_wiki_identity_embeddings'::regclass AND conname='graph_identity_dimension_1024') THEN
ALTER TABLE hermes_agui_runtime.graph_wiki_identity_embeddings
 ALTER COLUMN vector TYPE public.vector(1024) USING vector::text::public.vector(1024),
 ADD CONSTRAINT graph_identity_dimension_1024 CHECK(dimension=1024);
END IF;
END $$;
REVOKE ALL ON FUNCTION hermes_agui_runtime.initialize_empty_1024() FROM PUBLIC;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='hermes_llm_admin') THEN
   GRANT EXECUTE ON FUNCTION hermes_agui_runtime.initialize_empty_1024() TO hermes_llm_admin;
 END IF;
END $$;
-- Retain exact application cosine and all provenance/ACL indexes. No ANN change.
CREATE OR REPLACE FUNCTION hermes_agui_runtime.embedding_switch_status() RETURNS text
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT CASE
 WHEN EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_event_embeddings)
   OR EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_wiki_identity_embeddings) THEN 'Graph vectors already exist'
 WHEN EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_jobs WHERE state <> 'cancelled') THEN 'Graph jobs or historical retry pins require reconcile'
 WHEN EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_dreaming_jobs WHERE status <> 'completed') THEN 'Dreaming jobs require reconcile'
 ELSE NULL END
$$;
CREATE OR REPLACE FUNCTION hermes_agui_runtime.guard_graph_identity() RETURNS trigger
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
   IF p->>'driver'='self-hosted' THEN
     fp := jsonb_build_array('self-hosted',p->>'id',p->>'baseUrl',p->>'audience',m->>'model',p->>'modelRevision',p->>'inferenceRevision',m->'dimension',m->>'version','cls','normalize:true','truncate:false','utf8-unmodified-v1');
   ELSIF p->>'driver'='vertex' THEN
     fp := jsonb_build_array('vertex',p->>'id',p->>'project',p->>'location',m->>'model',m->'dimension',m->>'version','SEMANTIC_SIMILARITY','autoTruncate:false');
   ELSE
     fp := jsonb_build_array(p->>'driver',p->>'id',rtrim(p->>'baseUrl','/'),m->>'model',m->'dimension',m->>'version','symmetric','raw');
   END IF;
   IF ((NEW.model::jsonb)->>0)::jsonb IS DISTINCT FROM fp THEN RAISE EXCEPTION 'Incompatible Graph vector embedding identity'; END IF;
 END IF;
 RETURN NEW;
END $$;
CREATE FUNCTION hermes_agui_runtime.embedding_preflight_1024() RETURNS jsonb
LANGUAGE sql SECURITY DEFINER SET search_path=pg_catalog AS $$
 SELECT jsonb_build_object(
 'eventVectors',(SELECT count(*) FROM hermes_agui_runtime.graph_event_embeddings),
 'wikiIdentityVectors',(SELECT count(*) FROM hermes_agui_runtime.graph_wiki_identity_embeddings),
 'events',(SELECT count(*) FROM hermes_agui_runtime.graph_events),
 'subjects',(SELECT count(*) FROM hermes_agui_runtime.graph_subjects),
 'graphJobs',(SELECT COALESCE(jsonb_object_agg(state,n),'{}'::jsonb) FROM (SELECT state,count(*) n FROM hermes_agui_runtime.graph_jobs GROUP BY state) c),
 'dreamingJobs',(SELECT COALESCE(jsonb_object_agg(status,n),'{}'::jsonb) FROM (SELECT status,count(*) n FROM hermes_agui_runtime.graph_dreaming_jobs GROUP BY status) c),
 'liveGraphLeases',(SELECT count(*) FROM hermes_agui_runtime.graph_jobs WHERE lease>clock_timestamp()),
 'liveDreamingLeases',(SELECT count(*) FROM hermes_agui_runtime.graph_dreaming_jobs WHERE lease_until IS NOT NULL AND lease_until::timestamptz>clock_timestamp()),
 'indexes',(SELECT jsonb_agg(jsonb_build_object('table',tablename,'name',indexname,'definition',indexdef)) FROM pg_indexes
   WHERE schemaname='hermes_agui_runtime' AND tablename IN ('graph_event_embeddings','graph_wiki_identity_embeddings')),
 'constraints',(SELECT jsonb_agg(jsonb_build_object('table',conrelid::regclass::text,'name',conname,'definition',pg_get_constraintdef(oid))) FROM pg_constraint
   WHERE conrelid IN ('hermes_agui_runtime.graph_event_embeddings'::regclass,'hermes_agui_runtime.graph_wiki_identity_embeddings'::regclass)),
 'historicalRunPins',(SELECT count(*) FROM hermes_agui_runtime.llm_run_pins),
 'fence',(SELECT jsonb_build_object('closed',closed,'jobsClosed',jobs_closed) FROM hermes_agui_runtime.deployment_fence WHERE singleton),
 'switchBlocker',hermes_agui_runtime.embedding_switch_status(),
 'graphExecutionIdle',pg_try_advisory_xact_lock(92017012),
 'columns',(SELECT jsonb_object_agg(c.relname,format_type(a.atttypid,a.atttypmod)) FROM pg_attribute a JOIN pg_class c ON c.oid=a.attrelid
   WHERE a.attrelid IN ('hermes_agui_runtime.graph_event_embeddings'::regclass,'hermes_agui_runtime.graph_wiki_identity_embeddings'::regclass) AND a.attname='vector'),
 'active',(SELECT jsonb_build_object('releaseId',a.release_id,'fingerprint',r.release_fingerprint,'embeddingIdentity',hermes_agui_runtime.embedding_identity(r.snapshot))
 FROM hermes_agui_runtime.llm_active_release a JOIN hermes_agui_runtime.llm_releases r USING(scope,release_id) WHERE a.scope='deployment'),
 'draftConflicts',(SELECT d.config IS DISTINCT FROM r.snapshot->'llm' OR COALESCE(d.prompts,'{}'::jsonb) IS DISTINCT FROM COALESCE(r.snapshot->'prompts','{}'::jsonb)
 FROM hermes_agui_runtime.llm_drafts d JOIN hermes_agui_runtime.llm_active_release a USING(scope) JOIN hermes_agui_runtime.llm_releases r USING(scope,release_id) WHERE d.scope='deployment'))
$$;
REVOKE ALL ON FUNCTION hermes_agui_runtime.embedding_preflight_1024() FROM PUBLIC;
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM pg_roles WHERE rolname='hermes_llm_admin') THEN
 GRANT EXECUTE ON FUNCTION hermes_agui_runtime.embedding_preflight_1024() TO hermes_llm_admin;
 END IF;
END $$;
COMMIT;
