import { MAX_OUTPUT_TOKENS } from "./generation-limits";
import { z } from "zod";
import type { ModelConfig, ProviderConfig } from "./config";
import { OPENROUTER_URL } from "./provider-endpoints";
export const ReasoningConfig=z.object({effort:z.enum(["none","minimal","low","medium","high"]).optional(),maxTokens:z.number().int().min(0).max(MAX_OUTPUT_TOKENS-1).optional()}).strict().refine(v=>(v.effort!==undefined)!==(v.maxTokens!==undefined),"Choose effort or token budget");
export function reasoningParameters(model:ModelConfig,provider:ProviderConfig):Record<string,unknown> {
  const config=model.reasoning;if(!config)return {};
  if(model.alias==="agent_primary")throw new Error("Native agent reasoning configuration is unsupported; use Provider Default");
  if(model.alias==="graph_embedding")throw new Error("Reasoning unsupported for embeddings");
  if(config.maxTokens!==undefined && config.maxTokens>=model.maxTokens)throw new Error("Reasoning budget must be smaller than output budget");
  if(provider.id==="openrouter" && provider.driver==="openai-compatible" && provider.baseUrl===OPENROUTER_URL)return {reasoning:{...config, ...(config.maxTokens!==undefined?{max_tokens:config.maxTokens,maxTokens:undefined}:{}),exclude:true}};
  if(provider.driver==="vertex" && /gemini-2\.5-(flash|pro)/.test(model.model)) {
    if(config.effort && config.effort!=="none")throw new Error("Vertex Gemini 2.5 requires a custom thinking token budget");
    if((config.effort==="none" || config.maxTokens===0) && /pro/.test(model.model))throw new Error("Vertex Gemini Pro cannot disable thinking");
    return {thinkingConfig:{thinkingBudget:config.maxTokens??0,includeThoughts:false}};
  }
  throw new Error("Reasoning configuration unsupported for this provider/model");
}
