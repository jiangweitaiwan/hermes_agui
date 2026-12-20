-- Run-scoped invocation receipts, not Session knowledge storage. Admission survives instance loss.
CREATE TABLE hermes_agui_runtime.runtime_tool_runs (
  key text PRIMARY KEY,
  bot text NOT NULL, thread text NOT NULL, run text NOT NULL,
  binding jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT clock_timestamp(),
  UNIQUE(bot,thread,run)
);
CREATE INDEX runtime_tool_runs_created_at ON hermes_agui_runtime.runtime_tool_runs(created_at);
CREATE TABLE hermes_agui_runtime.runtime_tool_receipts (
  key text NOT NULL REFERENCES hermes_agui_runtime.runtime_tool_runs(key) ON DELETE CASCADE,
  call text NOT NULL, fingerprint text NOT NULL, result jsonb,
  PRIMARY KEY(key,call)
);
