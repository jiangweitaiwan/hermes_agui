export interface PipelineBudgetValues {compilerTimeoutMs:number;ingestEmbeddingDeadlineMs:number;retrieveEmbeddingDeadlineMs:number}
interface PipelineBudgetsProps {visible:boolean;budgets?:PipelineBudgetValues}
export function PipelineBudgets({visible,budgets}:PipelineBudgetsProps) {
  if(!visible || !budgets)return null;
  return <section aria-label="Pipeline Budgets">
    <h3>Pipeline Budgets · Read-only</h3>
    <dl><dt>Compiler Job Timeout</dt><dd>{budgets.compilerTimeoutMs} ms</dd>
      <dt>Ingest Embedding Deadline</dt><dd>{budgets.ingestEmbeddingDeadlineMs} ms</dd>
      <dt>Retrieve Embedding Deadline</dt><dd>{budgets.retrieveEmbeddingDeadlineMs} ms</dd></dl>
    <p>Managed by Runtime Config. Changes require runtime configuration reload.</p>
    <p>Values loaded by this Runtime; Worker configuration must be kept in sync.</p>
  </section>;
}
