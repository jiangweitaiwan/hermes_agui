-- Additive Runtime 025 invocation receipts. Execute as schema owner after migrations.
GRANT SELECT,INSERT,DELETE ON hermes_agui_runtime.runtime_tool_runs TO hermes_runtime;
GRANT SELECT,INSERT,UPDATE ON hermes_agui_runtime.runtime_tool_receipts TO hermes_runtime;
