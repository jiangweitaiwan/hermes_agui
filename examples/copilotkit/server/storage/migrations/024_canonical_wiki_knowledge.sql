BEGIN;
CREATE TABLE IF NOT EXISTS hermes_agui_runtime.graph_canonical_wiki_knowledge (
 ns text NOT NULL REFERENCES hermes_agui_runtime.graph_namespaces(id),
 canonical_subject_id text NOT NULL,
 revision text NOT NULL CHECK(length(revision)=64),
 evidence_fingerprint text NOT NULL CHECK(length(evidence_fingerprint)=64),
 data jsonb NOT NULL CHECK(jsonb_typeof(data)='object'),
 updated_at text NOT NULL,
 PRIMARY KEY(ns,canonical_subject_id),
 FOREIGN KEY(ns,canonical_subject_id) REFERENCES hermes_agui_runtime.graph_subjects(ns,subject_id)
);
COMMIT;
