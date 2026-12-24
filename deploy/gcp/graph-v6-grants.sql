-- Apply as schema owner only after 027_graph_memory_v6.sql succeeds.
-- Original source/evidence is immutable; projections are only written by atomic publication.
GRANT SELECT,INSERT ON
 hermes_agui_runtime.graph_evidence,hermes_agui_runtime.graph_event_evidence,
 hermes_agui_runtime.graph_event_subjects,hermes_agui_runtime.graph_fact_edges,
 hermes_agui_runtime.graph_attribute_claims,hermes_agui_runtime.graph_state_claims,
 hermes_agui_runtime.graph_claim_evidence TO hermes_runtime;
GRANT SELECT ON hermes_agui_runtime.graph_fact_evidence,
 hermes_agui_runtime.graph_event_fact_evidence,hermes_agui_runtime.graph_event_memberships,
 hermes_agui_runtime.graph_subject_attribute_evidence,
 hermes_agui_runtime.graph_subject_state_evidence TO hermes_runtime;
GRANT SELECT,INSERT,DELETE ON hermes_agui_runtime.graph_fact_tokens TO hermes_runtime;
