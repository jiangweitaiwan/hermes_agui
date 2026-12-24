-- Additive grants after Host 010 and Runtime 028; historical grants remain immutable.
GRANT SELECT,INSERT,UPDATE ON hermes_agui_host.session_activity TO hermes_host;
GRANT SELECT,INSERT ON hermes_agui_host.session_transcript TO hermes_host;
GRANT SELECT,INSERT,UPDATE ON hermes_agui_runtime.graph_session_snapshots,
  hermes_agui_runtime.graph_session_heads TO hermes_runtime;
GRANT SELECT,INSERT,UPDATE,DELETE ON hermes_agui_runtime.graph_snapshot_repairs TO hermes_runtime;
