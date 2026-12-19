-- Additive runtime 024 grants; run as schema owner after migrations.
GRANT SELECT,INSERT,UPDATE,DELETE ON hermes_agui_runtime.graph_canonical_wiki_knowledge TO hermes_runtime;
