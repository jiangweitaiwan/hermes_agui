BEGIN;
-- Retain all existing data and pins: unsupported populated V5 conversions fail before DDL.
-- No legacy quote, role, message ID or narrative is guessed. Use reviewed conversion/re-ingest.
DO $$ BEGIN
 IF EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_subjects LIMIT 1)
 OR EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_events LIMIT 1)
 OR EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_edge_evidence LIMIT 1)
 OR EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_subject_attribute_evidence LIMIT 1)
 OR EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_subject_state_evidence LIMIT 1)
 OR EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_event_memberships LIMIT 1)
 THEN RAISE EXCEPTION 'V6 migration blocked: existing Graph data requires reviewed lossless conversion or controlled re-ingest; data preserved'; END IF;
 IF EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_jobs WHERE state IN ('pending','running','needs_review','failed'))
 THEN RAISE EXCEPTION 'V6 migration blocked: drain V5 jobs or explicitly cancel/requeue with a V6 release; pins preserved'; END IF;
END $$;
DROP TABLE hermes_agui_runtime.graph_event_edge_evidence;
DROP TABLE hermes_agui_runtime.graph_fact_tokens;
DROP TABLE hermes_agui_runtime.graph_edge_evidence;
DROP TABLE hermes_agui_runtime.graph_event_memberships;
DROP TABLE hermes_agui_runtime.graph_subject_attribute_evidence;
DROP TABLE hermes_agui_runtime.graph_subject_state_evidence;
DROP TABLE hermes_agui_runtime.graph_fact_edges;

CREATE TABLE IF NOT EXISTS hermes_agui_runtime.graph_evidence (
 ns text NOT NULL REFERENCES hermes_agui_runtime.graph_namespaces(id), evidence_id text NOT NULL,source_id uuid NOT NULL,source_version integer NOT NULL,
 message_id text,position integer NOT NULL CHECK(position>=0),quote_hash text NOT NULL,data jsonb NOT NULL,
 PRIMARY KEY(ns,evidence_id),FOREIGN KEY(ns,source_id,source_version) REFERENCES hermes_agui_runtime.graph_sources(ns,id,version));
CREATE UNIQUE INDEX IF NOT EXISTS graph_evidence_span ON hermes_agui_runtime.graph_evidence(ns,source_id,source_version,coalesce(message_id,''),position,quote_hash);
CREATE INDEX IF NOT EXISTS graph_evidence_source ON hermes_agui_runtime.graph_evidence(ns,source_id,source_version);
CREATE TABLE IF NOT EXISTS hermes_agui_runtime.graph_event_evidence (
 ns text NOT NULL,event_id text NOT NULL,evidence_id text NOT NULL,PRIMARY KEY(ns,event_id,evidence_id),
 FOREIGN KEY(ns,event_id) REFERENCES hermes_agui_runtime.graph_events(ns,event_id),FOREIGN KEY(ns,evidence_id) REFERENCES hermes_agui_runtime.graph_evidence(ns,evidence_id));
CREATE TABLE IF NOT EXISTS hermes_agui_runtime.graph_event_subjects (
 ns text NOT NULL,event_id text NOT NULL,subject_id text NOT NULL,PRIMARY KEY(ns,event_id,subject_id),
 FOREIGN KEY(ns,event_id) REFERENCES hermes_agui_runtime.graph_events(ns,event_id),FOREIGN KEY(ns,subject_id) REFERENCES hermes_agui_runtime.graph_subjects(ns,subject_id));
CREATE INDEX IF NOT EXISTS graph_event_subject_lookup ON hermes_agui_runtime.graph_event_subjects(ns,subject_id,event_id);
CREATE TABLE IF NOT EXISTS hermes_agui_runtime.graph_fact_edges (
 ns text NOT NULL,edge_id text NOT NULL,event_id text NOT NULL,fact_ref text NOT NULL,from_subject_id text NOT NULL,to_subject_id text NOT NULL,
 relation text NOT NULL,occurred_from text,semantic_hash text NOT NULL,data jsonb NOT NULL,
 PRIMARY KEY(ns,edge_id),UNIQUE(ns,event_id,fact_ref),CHECK(from_subject_id<>to_subject_id),
 FOREIGN KEY(ns,event_id) REFERENCES hermes_agui_runtime.graph_events(ns,event_id),FOREIGN KEY(ns,from_subject_id) REFERENCES hermes_agui_runtime.graph_subjects(ns,subject_id),FOREIGN KEY(ns,to_subject_id) REFERENCES hermes_agui_runtime.graph_subjects(ns,subject_id));
CREATE INDEX IF NOT EXISTS graph_fact_from ON hermes_agui_runtime.graph_fact_edges(ns,from_subject_id);
CREATE INDEX IF NOT EXISTS graph_fact_to ON hermes_agui_runtime.graph_fact_edges(ns,to_subject_id);
CREATE INDEX IF NOT EXISTS graph_fact_event ON hermes_agui_runtime.graph_fact_edges(ns,event_id);
CREATE TABLE IF NOT EXISTS hermes_agui_runtime.graph_attribute_claims (
 ns text NOT NULL,attribute_id text NOT NULL,subject_id text NOT NULL,data jsonb NOT NULL,PRIMARY KEY(ns,attribute_id),FOREIGN KEY(ns,subject_id) REFERENCES hermes_agui_runtime.graph_subjects(ns,subject_id));
CREATE TABLE IF NOT EXISTS hermes_agui_runtime.graph_state_claims (
 ns text NOT NULL,state_id text NOT NULL,subject_id text NOT NULL,event_id text NOT NULL,property text NOT NULL,scope text NOT NULL,occurred_from text,data jsonb NOT NULL,
 PRIMARY KEY(ns,state_id),FOREIGN KEY(ns,subject_id) REFERENCES hermes_agui_runtime.graph_subjects(ns,subject_id),FOREIGN KEY(ns,event_id) REFERENCES hermes_agui_runtime.graph_events(ns,event_id));
CREATE TABLE IF NOT EXISTS hermes_agui_runtime.graph_claim_evidence (
 ns text NOT NULL,claim_id text NOT NULL,evidence_id text NOT NULL,PRIMARY KEY(ns,claim_id,evidence_id),FOREIGN KEY(ns,evidence_id) REFERENCES hermes_agui_runtime.graph_evidence(ns,evidence_id));
CREATE OR REPLACE VIEW hermes_agui_runtime.graph_fact_evidence AS
 SELECT f.ns,f.edge_id,e.source_id,e.source_version,e.quote_hash,e.evidence_id,e.data
 FROM hermes_agui_runtime.graph_fact_edges f JOIN hermes_agui_runtime.graph_events v ON v.ns=f.ns AND v.event_id=f.event_id
 CROSS JOIN jsonb_array_elements((v.data->'facts')) fact(value) CROSS JOIN jsonb_array_elements((fact.value->'evidenceRefs')) ref(value)
 JOIN hermes_agui_runtime.graph_evidence e ON e.ns=f.ns AND e.evidence_id=(ref.value #>> '{}')
 JOIN hermes_agui_runtime.graph_event_evidence ee ON ee.ns=e.ns AND ee.evidence_id=e.evidence_id AND ee.event_id=f.event_id
 WHERE (fact.value->>'factRef')=f.fact_ref;
CREATE OR REPLACE VIEW hermes_agui_runtime.graph_event_fact_evidence AS
 SELECT f.ns,f.event_id,f.edge_id,e.source_id,e.source_version,e.quote_hash,e.evidence_id
 FROM hermes_agui_runtime.graph_fact_edges f JOIN hermes_agui_runtime.graph_fact_evidence e ON e.ns=f.ns AND e.edge_id=f.edge_id;
CREATE OR REPLACE VIEW hermes_agui_runtime.graph_subject_attribute_evidence AS
 SELECT a.ns,a.attribute_id,a.subject_id,e.source_id,e.source_version,e.evidence_id,
 (a.data || jsonb_build_object('evidence',e.data)) AS data
 FROM hermes_agui_runtime.graph_attribute_claims a JOIN hermes_agui_runtime.graph_claim_evidence r ON r.ns=a.ns AND r.claim_id=a.attribute_id JOIN hermes_agui_runtime.graph_evidence e ON e.ns=r.ns AND e.evidence_id=r.evidence_id;
CREATE OR REPLACE VIEW hermes_agui_runtime.graph_subject_state_evidence AS
 SELECT a.ns,a.state_id,a.subject_id,a.property,a.scope,a.occurred_from,e.source_id,e.source_version,e.quote_hash,e.evidence_id,
 (a.data || jsonb_build_object('evidence',e.data)) AS data
 FROM hermes_agui_runtime.graph_state_claims a JOIN hermes_agui_runtime.graph_claim_evidence r ON r.ns=a.ns AND r.claim_id=a.state_id JOIN hermes_agui_runtime.graph_evidence e ON e.ns=r.ns AND e.evidence_id=r.evidence_id;
CREATE OR REPLACE VIEW hermes_agui_runtime.graph_event_memberships AS
 SELECT m.ns,m.event_id,m.subject_id,e.source_id,e.source_version,e.quote_hash,
 jsonb_build_object('eventId',m.event_id,'subjectId',m.subject_id,'narrativeText',(v.data->>'summary'),'time',(v.data->'time'),'evidence',e.data) AS data
 FROM hermes_agui_runtime.graph_event_subjects m JOIN hermes_agui_runtime.graph_events v ON v.ns=m.ns AND v.event_id=m.event_id
 JOIN hermes_agui_runtime.graph_event_evidence r ON r.ns=m.ns AND r.event_id=m.event_id JOIN hermes_agui_runtime.graph_evidence e ON e.ns=r.ns AND e.evidence_id=r.evidence_id;
CREATE TABLE hermes_agui_runtime.graph_fact_tokens (
 ns text NOT NULL,edge_id text NOT NULL,token text NOT NULL CHECK(length(token) BETWEEN 1 AND 1000),
 PRIMARY KEY(ns,token,edge_id),FOREIGN KEY(ns,edge_id) REFERENCES hermes_agui_runtime.graph_fact_edges(ns,edge_id));
COMMIT;
