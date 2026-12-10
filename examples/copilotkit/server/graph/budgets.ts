import { z } from "zod";

export const CompilerTimeout = z.number().int().positive().max(1800000).default(480000);
export const EmbeddingBudgets = z.object({
  ingestDeadlineMs: z.number().int().positive().max(120000).default(30000),
  retrieveDeadlineMs: z.number().int().positive().max(30000).default(750),
}).strict().default({});
export type EmbeddingBudgetValues = z.output<typeof EmbeddingBudgets>;
export function pipelineBudgets(graph?: { evolution?: { timeoutMs?: number }; embeddingBudget?: z.input<typeof EmbeddingBudgets> }) {
  const embedding = EmbeddingBudgets.parse(graph?.embeddingBudget);
  return { compilerTimeoutMs: CompilerTimeout.parse(graph?.evolution?.timeoutMs),
    ingestEmbeddingDeadlineMs: embedding.ingestDeadlineMs, retrieveEmbeddingDeadlineMs: embedding.retrieveDeadlineMs };
}
