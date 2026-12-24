import { v6StorageSchema } from "./v6-storage-schema";
export const graphSqliteSchema = `CREATE TABLE IF NOT EXISTS graph_canonical_wiki_knowledge (
 ns text NOT NULL REFERENCES namespaces(id), canonical_subject_id text NOT NULL,
 revision text NOT NULL CHECK(length(revision)=64), evidence_fingerprint text NOT NULL CHECK(length(evidence_fingerprint)=64),
 data text NOT NULL CHECK(json_valid(data)), updated_at text NOT NULL, PRIMARY KEY(ns,canonical_subject_id),
 FOREIGN KEY(ns,canonical_subject_id) REFERENCES graph_subjects(ns,subject_id));
CREATE TABLE IF NOT EXISTS graph_subjects (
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
CREATE TABLE IF NOT EXISTS graph_source_times (
 ns text NOT NULL REFERENCES namespaces(id),source_id text NOT NULL,source_version integer NOT NULL,instant text NOT NULL,timezone text NOT NULL,
 PRIMARY KEY(ns,source_id,source_version),FOREIGN KEY(ns,source_id,source_version) REFERENCES document_sources(ns,id,version));
CREATE TABLE IF NOT EXISTS graph_fact_tokens (
 ns text NOT NULL,edge_id text NOT NULL,token text NOT NULL CHECK(length(token) BETWEEN 1 AND 1000),
 PRIMARY KEY(ns,token,edge_id),FOREIGN KEY(ns,edge_id) REFERENCES graph_fact_edges(ns,edge_id));
CREATE TABLE IF NOT EXISTS graph_event_embeddings (
 ns text NOT NULL REFERENCES namespaces(id),event_id text NOT NULL,model text NOT NULL,dimension integer NOT NULL CHECK(dimension BETWEEN 1 AND 8192),
 vector text NOT NULL CHECK(json_valid(vector) AND json_type(vector)='array' AND json_array_length(vector)=dimension),content_hash text NOT NULL CHECK(length(content_hash)=64),indexed_at text NOT NULL,
 PRIMARY KEY(ns,event_id,model),FOREIGN KEY(ns,event_id) REFERENCES graph_events(ns,event_id));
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
 dimension integer NOT NULL CHECK(dimension BETWEEN 1 AND 8192),vector text NOT NULL CHECK(json_valid(vector) AND json_type(vector)='array' AND json_array_length(vector)=dimension),
 content_hash text NOT NULL CHECK(length(content_hash)=64),revision text NOT NULL,indexed_at text NOT NULL,
 PRIMARY KEY(ns,subject_id,model),FOREIGN KEY(ns,subject_id) REFERENCES graph_subjects(ns,subject_id));
CREATE TABLE IF NOT EXISTS graph_dreaming_jobs (
 ns text NOT NULL REFERENCES namespaces(id),job_key text NOT NULL CHECK(length(job_key) BETWEEN 1 AND 512),
 subject_id text NOT NULL,revision text NOT NULL,status text NOT NULL CHECK(status IN ('pending','running','completed','failed')),
 attempts integer NOT NULL DEFAULT 0,lease_token text,lease_until text,next_attempt_at text NOT NULL,
 last_error text,created_at text NOT NULL,updated_at text NOT NULL,
 PRIMARY KEY(ns,job_key),FOREIGN KEY(ns,subject_id) REFERENCES graph_subjects(ns,subject_id));
CREATE INDEX IF NOT EXISTS graph_dreaming_jobs_due ON graph_dreaming_jobs(ns,status,next_attempt_at);
` + v6StorageSchema(true);
