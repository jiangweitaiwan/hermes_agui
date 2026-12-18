export const v2SqliteSchema = `CREATE TABLE IF NOT EXISTS graph_subjects (
 ns text NOT NULL REFERENCES namespaces(id), subject_id text NOT NULL CHECK(length(subject_id) BETWEEN 1 AND 200),
 identity_key text NOT NULL CHECK(length(identity_key) BETWEEN 1 AND 512), wiki_page_id text NOT NULL,
 parent_subject_id text, section_key text NOT NULL, data text NOT NULL,
 canonical_name text NOT NULL CHECK(length(canonical_name) BETWEEN 1 AND 1000),
 subject_type text NOT NULL CHECK(subject_type IN ('person','system','component','concept','role','document','value')),
 created_at text NOT NULL,updated_at text NOT NULL,
 PRIMARY KEY(ns,subject_id), UNIQUE(ns,identity_key), UNIQUE(ns,wiki_page_id,section_key),
 FOREIGN KEY(ns,parent_subject_id) REFERENCES graph_subjects(ns,subject_id));
CREATE TABLE IF NOT EXISTS graph_subject_aliases (
 ns text NOT NULL REFERENCES namespaces(id), subject_id text NOT NULL, alias_normalized text NOT NULL, source_id text NOT NULL, source_version integer NOT NULL,
 PRIMARY KEY(ns,subject_id,alias_normalized,source_id,source_version),
 FOREIGN KEY(ns,subject_id) REFERENCES graph_subjects(ns,subject_id),
 FOREIGN KEY(ns,source_id,source_version) REFERENCES document_sources(ns,id,version));
CREATE INDEX IF NOT EXISTS graph_subject_alias_lookup ON graph_subject_aliases(ns,alias_normalized);
CREATE TABLE IF NOT EXISTS graph_events (
 ns text NOT NULL REFERENCES namespaces(id),event_id text NOT NULL,data text NOT NULL, PRIMARY KEY(ns,event_id));
CREATE TABLE IF NOT EXISTS graph_fact_edges (
 ns text NOT NULL REFERENCES namespaces(id),edge_id text NOT NULL,event_id text,from_subject_id text NOT NULL,to_subject_id text NOT NULL,
 relation text NOT NULL CHECK(relation IN ('reported_issue','caused_degradation','rolled_back','restored','drafted','delivered_to','deployed_version','related_to')),
 fact_kind text NOT NULL CHECK(fact_kind IN ('event','state')),state_slot_key text,occurred_from text,
 semantic_hash text NOT NULL CHECK(length(semantic_hash)=64),data text NOT NULL,
 PRIMARY KEY(ns,edge_id),UNIQUE(ns,semantic_hash),
 CHECK((fact_kind='state' AND state_slot_key IS NOT NULL) OR (fact_kind='event' AND state_slot_key IS NULL)),
 FOREIGN KEY(ns,event_id) REFERENCES graph_events(ns,event_id),
 FOREIGN KEY(ns,from_subject_id) REFERENCES graph_subjects(ns,subject_id),
 FOREIGN KEY(ns,to_subject_id) REFERENCES graph_subjects(ns,subject_id));
CREATE INDEX IF NOT EXISTS graph_fact_from ON graph_fact_edges(ns,from_subject_id);
CREATE INDEX IF NOT EXISTS graph_fact_to ON graph_fact_edges(ns,to_subject_id);
CREATE INDEX IF NOT EXISTS graph_fact_event ON graph_fact_edges(ns,event_id);
CREATE INDEX IF NOT EXISTS graph_fact_state ON graph_fact_edges(ns,fact_kind,state_slot_key,occurred_from);
CREATE TABLE IF NOT EXISTS graph_edge_evidence (
 ns text NOT NULL REFERENCES namespaces(id),edge_id text NOT NULL,source_id text NOT NULL,source_version integer NOT NULL,
 quote_hash text NOT NULL CHECK(length(quote_hash)=64),data text NOT NULL,
 PRIMARY KEY(ns,edge_id,source_id,source_version,quote_hash),
 FOREIGN KEY(ns,edge_id) REFERENCES graph_fact_edges(ns,edge_id),
 FOREIGN KEY(ns,source_id,source_version) REFERENCES document_sources(ns,id,version));
CREATE INDEX IF NOT EXISTS graph_edge_evidence_source ON graph_edge_evidence(ns,source_id,source_version);
CREATE TABLE IF NOT EXISTS graph_subject_attribute_evidence (
 ns text NOT NULL REFERENCES namespaces(id),attribute_id text NOT NULL,subject_id text NOT NULL,source_id text NOT NULL,source_version integer NOT NULL,data text NOT NULL,
 PRIMARY KEY(ns,attribute_id,source_id,source_version),
 FOREIGN KEY(ns,subject_id) REFERENCES graph_subjects(ns,subject_id),
 FOREIGN KEY(ns,source_id,source_version) REFERENCES document_sources(ns,id,version));
CREATE INDEX IF NOT EXISTS graph_attribute_source ON graph_subject_attribute_evidence(ns,source_id,source_version);
CREATE TABLE IF NOT EXISTS graph_edge_embeddings (
 ns text NOT NULL REFERENCES namespaces(id),edge_id text NOT NULL,model text NOT NULL,dimension integer NOT NULL CHECK(dimension BETWEEN 1 AND 8192),
 vector text NOT NULL,content_hash text NOT NULL CHECK(length(content_hash)=64),indexed_at text NOT NULL,
 PRIMARY KEY(ns,edge_id,model),FOREIGN KEY(ns,edge_id) REFERENCES graph_fact_edges(ns,edge_id));
CREATE TABLE IF NOT EXISTS graph_compiler_namespaces (ns text PRIMARY KEY REFERENCES namespaces(id),version text NOT NULL CHECK(version IN ('v1','v2','v5')));
CREATE TABLE IF NOT EXISTS graph_source_times (
 ns text NOT NULL REFERENCES namespaces(id),source_id text NOT NULL,source_version integer NOT NULL,instant text NOT NULL,timezone text NOT NULL,
 PRIMARY KEY(ns,source_id,source_version),FOREIGN KEY(ns,source_id,source_version) REFERENCES document_sources(ns,id,version));
CREATE TABLE IF NOT EXISTS graph_fact_tokens (
 ns text NOT NULL,edge_id text NOT NULL,token text NOT NULL CHECK(length(token) BETWEEN 1 AND 1000),
 PRIMARY KEY(ns,token,edge_id),FOREIGN KEY(ns,edge_id) REFERENCES graph_fact_edges(ns,edge_id));
CREATE TABLE IF NOT EXISTS graph_event_edge_evidence (
 ns text NOT NULL,event_id text NOT NULL,edge_id text NOT NULL,source_id text NOT NULL,source_version integer NOT NULL,quote_hash text NOT NULL,
 PRIMARY KEY(ns,event_id,edge_id,source_id,source_version,quote_hash),
 FOREIGN KEY(ns,event_id) REFERENCES graph_events(ns,event_id),
 FOREIGN KEY(ns,edge_id,source_id,source_version,quote_hash) REFERENCES graph_edge_evidence(ns,edge_id,source_id,source_version,quote_hash));
CREATE INDEX IF NOT EXISTS graph_event_edge_lookup ON graph_event_edge_evidence(ns,edge_id,event_id);
CREATE INDEX IF NOT EXISTS graph_event_edge_member ON graph_event_edge_evidence(ns,event_id,edge_id);
CREATE TABLE IF NOT EXISTS graph_event_embeddings (
 ns text NOT NULL REFERENCES namespaces(id),event_id text NOT NULL,model text NOT NULL,dimension integer NOT NULL CHECK(dimension BETWEEN 1 AND 8192),
 vector text NOT NULL,content_hash text NOT NULL CHECK(length(content_hash)=64),indexed_at text NOT NULL,
 PRIMARY KEY(ns,event_id,model),FOREIGN KEY(ns,event_id) REFERENCES graph_events(ns,event_id));
CREATE INDEX IF NOT EXISTS graph_attribute_subject ON graph_subject_attribute_evidence(ns,subject_id,source_id,source_version);
CREATE TABLE IF NOT EXISTS graph_subject_state_evidence (
 ns text NOT NULL REFERENCES namespaces(id),state_id text NOT NULL CHECK(length(state_id) BETWEEN 1 AND 200),
 subject_id text NOT NULL,property text NOT NULL CHECK(length(property) BETWEEN 1 AND 120),
 scope text NOT NULL DEFAULT '',source_id text NOT NULL,source_version integer NOT NULL,
 quote_hash text NOT NULL CHECK(length(quote_hash)=64),occurred_from text,data text NOT NULL,
 PRIMARY KEY(ns,state_id,source_id,source_version,quote_hash),
 FOREIGN KEY(ns,subject_id) REFERENCES graph_subjects(ns,subject_id),
 FOREIGN KEY(ns,source_id,source_version) REFERENCES document_sources(ns,id,version));
CREATE INDEX IF NOT EXISTS graph_state_subject_prop ON graph_subject_state_evidence(ns,subject_id,property,scope);
CREATE INDEX IF NOT EXISTS graph_state_source ON graph_subject_state_evidence(ns,source_id,source_version);
CREATE TABLE IF NOT EXISTS graph_event_memberships (
 ns text NOT NULL REFERENCES namespaces(id),event_id text NOT NULL,subject_id text NOT NULL,
 source_id text NOT NULL,source_version integer NOT NULL,quote_hash text NOT NULL CHECK(length(quote_hash)=64),data text NOT NULL,
 PRIMARY KEY(ns,event_id,subject_id,source_id,source_version,quote_hash),
 FOREIGN KEY(ns,event_id) REFERENCES graph_events(ns,event_id),
 FOREIGN KEY(ns,subject_id) REFERENCES graph_subjects(ns,subject_id),
 FOREIGN KEY(ns,source_id,source_version) REFERENCES document_sources(ns,id,version));
CREATE INDEX IF NOT EXISTS graph_event_membership_subject ON graph_event_memberships(ns,subject_id,event_id);
CREATE INDEX IF NOT EXISTS graph_event_membership_source ON graph_event_memberships(ns,source_id,source_version);
CREATE TABLE IF NOT EXISTS graph_merge_decisions (
 ns text NOT NULL REFERENCES namespaces(id),decision_id text NOT NULL CHECK(length(decision_id) BETWEEN 1 AND 200),
 pair_key text NOT NULL CHECK(length(pair_key) BETWEEN 1 AND 512),left_subject_id text NOT NULL,right_subject_id text NOT NULL,
 winner_subject_id text,loser_subject_id text,left_revision text NOT NULL,right_revision text NOT NULL,
 decision text NOT NULL CHECK(decision IN ('same','different','uncertain')),
 status text NOT NULL CHECK(status IN ('dry_run','committed','reverted','failed','skipped')),
 score real NOT NULL,verifier_fingerprint text NOT NULL,data text NOT NULL,created_at text NOT NULL,updated_at text NOT NULL,
 PRIMARY KEY(ns,decision_id),
 FOREIGN KEY(ns,left_subject_id) REFERENCES graph_subjects(ns,subject_id),
 FOREIGN KEY(ns,right_subject_id) REFERENCES graph_subjects(ns,subject_id));
CREATE INDEX IF NOT EXISTS graph_merge_decision_cache ON graph_merge_decisions(ns,pair_key,left_revision,right_revision,verifier_fingerprint);
CREATE TABLE IF NOT EXISTS graph_subject_redirects (
 ns text NOT NULL REFERENCES namespaces(id),subject_id text NOT NULL,canonical_subject_id text NOT NULL,
 merge_decision_id text NOT NULL,active integer NOT NULL DEFAULT 1,updated_at text NOT NULL,
 PRIMARY KEY(ns,subject_id),CHECK(subject_id <> canonical_subject_id),
 FOREIGN KEY(ns,subject_id) REFERENCES graph_subjects(ns,subject_id),
 FOREIGN KEY(ns,canonical_subject_id) REFERENCES graph_subjects(ns,subject_id),
 FOREIGN KEY(ns,merge_decision_id) REFERENCES graph_merge_decisions(ns,decision_id));
CREATE INDEX IF NOT EXISTS graph_subject_redirect_canonical ON graph_subject_redirects(ns,canonical_subject_id,active);
CREATE TABLE IF NOT EXISTS graph_wiki_identity_embeddings (
 ns text NOT NULL REFERENCES namespaces(id),subject_id text NOT NULL,model text NOT NULL,
 dimension integer NOT NULL CHECK(dimension BETWEEN 1 AND 8192),vector text NOT NULL,
 content_hash text NOT NULL CHECK(length(content_hash)=64),revision text NOT NULL,indexed_at text NOT NULL,
 PRIMARY KEY(ns,subject_id,model),FOREIGN KEY(ns,subject_id) REFERENCES graph_subjects(ns,subject_id));
CREATE TABLE IF NOT EXISTS graph_dreaming_jobs (
 ns text NOT NULL REFERENCES namespaces(id),job_key text NOT NULL CHECK(length(job_key) BETWEEN 1 AND 512),
 subject_id text NOT NULL,revision text NOT NULL,status text NOT NULL CHECK(status IN ('pending','running','completed','failed')),
 attempts integer NOT NULL DEFAULT 0,lease_token text,lease_until text,next_attempt_at text NOT NULL,
 last_error text,created_at text NOT NULL,updated_at text NOT NULL,
 PRIMARY KEY(ns,job_key),FOREIGN KEY(ns,subject_id) REFERENCES graph_subjects(ns,subject_id));
CREATE INDEX IF NOT EXISTS graph_dreaming_jobs_due ON graph_dreaming_jobs(ns,status,next_attempt_at);
`;
export const eventMembershipBackfill = `INSERT OR IGNORE INTO graph_event_edge_evidence
 SELECT e.ns,f.event_id,e.edge_id,e.source_id,e.source_version,e.quote_hash FROM graph_edge_evidence e
 JOIN graph_fact_edges f ON f.ns=e.ns AND f.edge_id=e.edge_id
 WHERE f.event_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM graph_edge_evidence other
   WHERE other.ns=e.ns AND other.edge_id=e.edge_id AND (other.source_id<>e.source_id OR other.source_version<>e.source_version)) AND NOT EXISTS (SELECT 1 FROM graph_event_edge_evidence m WHERE m.ns=e.ns AND m.edge_id=e.edge_id);
`;
