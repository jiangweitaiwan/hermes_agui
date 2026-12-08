BEGIN;
CREATE TABLE IF NOT EXISTS hermes_agui_runtime.graph_event_edge_evidence (
 ns text NOT NULL,event_id text NOT NULL,edge_id text NOT NULL,source_id uuid NOT NULL,source_version integer NOT NULL,quote_hash text NOT NULL,
 PRIMARY KEY(ns,event_id,edge_id,source_id,source_version,quote_hash),
 FOREIGN KEY(ns,event_id) REFERENCES hermes_agui_runtime.graph_events(ns,event_id),
 FOREIGN KEY(ns,edge_id,source_id,source_version,quote_hash) REFERENCES hermes_agui_runtime.graph_edge_evidence(ns,edge_id,source_id,source_version,quote_hash));
CREATE INDEX IF NOT EXISTS graph_event_edge_lookup ON hermes_agui_runtime.graph_event_edge_evidence(ns,edge_id,event_id);
CREATE INDEX IF NOT EXISTS graph_attribute_subject ON hermes_agui_runtime.graph_subject_attribute_evidence(ns,subject_id,source_id,source_version);
-- Historical membership cannot be reconstructed after semantic deduplication.
-- Backfill only single-source edges with the stored event pointer. Mixed historical
-- evidence is ambiguous and stays available through edge/attribute sources only.
INSERT INTO hermes_agui_runtime.graph_event_edge_evidence
 SELECT e.ns,f.event_id,e.edge_id,e.source_id,e.source_version,e.quote_hash
 FROM hermes_agui_runtime.graph_edge_evidence e
 JOIN hermes_agui_runtime.graph_fact_edges f ON f.ns=e.ns AND f.edge_id=e.edge_id
 WHERE f.event_id IS NOT NULL AND NOT EXISTS (SELECT 1 FROM hermes_agui_runtime.graph_edge_evidence other
   WHERE other.ns=e.ns AND other.edge_id=e.edge_id AND (other.source_id<>e.source_id OR other.source_version<>e.source_version)) ON CONFLICT DO NOTHING;
COMMIT;
