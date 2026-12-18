import { createHash } from "node:crypto";
import { z } from "zod";
import { canonical, isOpenRouter, ModelRegistry, RegistryConfig, taskRegistry } from "./config";
import { baselineSystemPrompt as systemPrompt, legacyIngestSystemPrompt } from "./prompts/registry";
import { promptManifest, PromptEdits } from "./prompt-contract";
import { schemas, outputSchema } from "./schema/registry";

export const roles = ["agent_primary", "graph_parser", "graph_matcher", "graph_relations", "graph_query", "graph_story", "graph_embedding"] as const;
export const ControlSettings = z.object({
  mode: z.enum(["static", "managed"]).default("static"),
  scope: z.literal("deployment"),
  admins: z.array(z.string().min(1)).min(1).max(100),
  credentialSecret: z.string().regex(/^projects\/[a-zA-Z0-9-]+\/secrets\/[a-zA-Z0-9_-]+$/).optional(),
  approved: RegistryConfig,
  embeddingCandidates:z.array(z.object({provider:z.string().min(1).max(100),model:z.string().min(1).max(100),dimension:z.number().int().min(1).max(3072),version:z.string().min(1).max(100)}).strict()).max(16).optional(),
}).strict();
export type ControlPolicy = z.infer<typeof ControlSettings>;
export const hash = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
export class ControlError extends Error {
  constructor(readonly status: number, message: string) { super(message); }
}
export function taskManifest() {
  return Object.fromEntries(Object.entries(taskRegistry).map(([stage, contract]) =>
    [stage, { ...contract, prompt: systemPrompt(stage), schema: outputSchema(schemas[stage]) }]));
}
function v4TaskManifest(){
  return Object.fromEntries(Object.entries(taskManifest()).filter(([stage])=>!stage.startsWith("v5-")));
}
function v3TaskManifest(){
  return Object.fromEntries(Object.entries(v4TaskManifest()).filter(([stage])=>stage!=="v4-planner" && stage!=="v4-story"));
}
function legacyTaskManifest(){
  return Object.fromEntries(Object.entries(v3TaskManifest()).map(([stage,task])=>[stage,{...task,prompt:legacyIngestSystemPrompt(stage)}]));
}
/** Shipped code owns the finite compatibility list; deployment input cannot expand it. */
export function deployedTaskContract(){
  return {taskFingerprint:hash(taskManifest()),compatibleTaskFingerprints:[hash(v4TaskManifest()),hash(v3TaskManifest()),hash(legacyTaskManifest())]};
}
export const SnapshotSchema = z.object({
  version: z.literal(1), contract: z.enum(["management-part-2"]), llm: RegistryConfig,
  modelFingerprint: z.string().regex(/^[a-f0-9]{64}$/), taskFingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  tasks: z.record(z.unknown()), prompts: PromptEdits, codeTaskFingerprint:z.string().regex(/^[a-f0-9]{64}$/),
}).strict();
export type Snapshot = z.infer<typeof SnapshotSchema>;

/** Approval is deployment-owned. Drafts can select routes but cannot expand network/secret authority. */
export function candidate(raw: unknown, policy: ControlPolicy, prompts?: unknown): Snapshot {
  try{return buildCandidate(raw,policy,prompts);}
  catch(error){
    if(error instanceof ControlError)throw error;
    if(error instanceof z.ZodError) throw new ControlError(422,"Invalid release settings: "+error.issues.map(issue=>`${issue.path.join(".")}: ${issue.message}`).join("; "));
    throw new ControlError(422,error instanceof Error ? error.message : "Invalid registry configuration");
  }
}
function buildCandidate(raw:unknown,policy:ControlPolicy,edits?:unknown,manifest=taskManifest()):Snapshot{
  const registry = new ModelRegistry(raw), approved = new ModelRegistry(policy.approved);
  for (const role of roles) registry.model(role);
  for (const provider of registry.config.providers) {
    const allowed=approved.provider(provider.id);
    if (canonical({...provider,capabilities:[]}) !== canonical({...allowed,capabilities:[]}) || provider.capabilities.some(c=>!allowed.capabilities.includes(c))) throw new ControlError(422, "Provider is not approved");
    if (provider.driver === "openai-compatible") {
      const url = new URL(provider.baseUrl);
      if (url.protocol !== "https:" || url.hostname === "localhost" || url.hostname.includes(":") ||
          /^\d+(?:\.\d+){3}$/.test(url.hostname) || !url.hostname.includes(".")) {
        throw new ControlError(422, "HTTPS public provider required");
      }
    }
  }
  for (const model of registry.config.models) {
    if (!isOpenRouter(registry.provider(model.provider)) && !approved.config.models.some(m => m.provider === model.provider && m.model === model.model &&
        (m.alias === model.alias || (m.alias !== "graph_embedding" && model.alias !== "graph_embedding")))) {
      throw new ControlError(422, `Model is not approved: ${model.alias} (${model.provider}/${model.model})`);
    }
  }
  if (registry.model("agent_primary").fallback.length) throw new ControlError(422, "Native fallback must be empty");
  if (registry.model("agent_primary").dimension !== undefined) throw new ControlError(422,"Native primary requires a chat model");
  const embedding = registry.model("graph_embedding"), baseline = approved.model("graph_embedding");
  if (embedding.dimension !== baseline.dimension || embedding.version !== baseline.version) {
    throw new ControlError(422, "Embedding dimension/version is read only");
  }
  const prompts=PromptEdits.parse(edits ?? {}), tasks=promptManifest(manifest,prompts);
  return {version:1,contract:"management-part-2",llm:registry.config,modelFingerprint:registry.fingerprint,
    taskFingerprint:hash(tasks),tasks,prompts,codeTaskFingerprint:hash(manifest)};
}
export function verifySnapshot(raw: unknown, fingerprint: string, policy: ControlPolicy): Snapshot {
  try{
    const snapshot = SnapshotSchema.parse(raw);
    const current=candidate(snapshot.llm,policy,snapshot.prompts);
    const v4=()=>buildCandidate(snapshot.llm,policy,snapshot.prompts,v4TaskManifest());
    const v3=()=>buildCandidate(snapshot.llm,policy,snapshot.prompts,v3TaskManifest());
    const legacy=()=>buildCandidate(snapshot.llm,policy,snapshot.prompts,legacyTaskManifest());
    if (hash(snapshot) !== fingerprint || (canonical(current) !== canonical(snapshot) && canonical(v4()) !== canonical(snapshot) && canonical(v3()) !== canonical(snapshot) && canonical(legacy()) !== canonical(snapshot))) {
      throw new ControlError(503, "Release contract incompatible");
    }
    return snapshot;
  }catch{
    throw new ControlError(503, "Release contract incompatible");
  }
}
