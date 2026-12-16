import { EmbeddingBudgets } from "./budgets";
import { LegacyChatConfig, RoleConfig } from "../llm/client";
import { z } from "zod";
const QueryConfig=z.union([LegacyChatConfig.extend({model:z.string().min(1).max(200),
  timeoutMs:z.number().int().min(1).max(30000).default(2000),maxTokens:z.number().int().min(1).max(8192).default(2048)}),RoleConfig]);
const StoryConfig=z.union([LegacyChatConfig.extend({model:z.string().min(1).max(200),
  timeoutMs:z.number().int().min(1).max(5000).default(1500),maxTokens:z.number().int().min(1).max(4096).default(2048)}),RoleConfig]);
export const V4RetrievalSettings = z.object({
  matcherTopK: z.number().int().min(1).max(16).default(3),
  eventTopKPerSubject: z.number().int().min(1).max(16).default(3),
  eventActivationThreshold: z.number().min(0).max(1).default(0.70),
  maxExpansionDepth: z.number().int().min(1).max(8).default(3),
  maxActivatedEvents: z.number().int().min(1).max(64).default(20),
  maxSubjects: z.number().int().min(1).max(128).default(40),
  maxFactEdges: z.number().int().min(1).max(256).default(100),
}).strict();
export type V4RetrievalConfig = z.infer<typeof V4RetrievalSettings>;
export const RetrievalConfig = z.object({
  embeddingBudget: EmbeddingBudgets,
  retrievalMode:z.enum(["v2","v3","v4"]).default("v2"),
  runtimeDeadlineMs:z.number().int().min(100).max(15000).default(8000),
  planner:QueryConfig.optional(),
  storyteller:StoryConfig.optional(),
  queryParser:QueryConfig.optional(),
  v4:V4RetrievalSettings.optional(),
}).superRefine((v,ctx)=>{
  if(v.retrievalMode==="v3"&&!v.queryParser)ctx.addIssue({code:"custom",message:"V3 requires explicit queryParser model"});
  if(v.retrievalMode==="v4"&&!v.queryParser)ctx.addIssue({code:"custom",message:"V4 requires explicit queryParser model"});
});
