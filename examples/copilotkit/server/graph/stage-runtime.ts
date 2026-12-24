import { systemPrompt } from "../llm/prompts/registry";
import { AsyncLocalStorage } from "node:async_hooks";
import { canonical } from "../llm/config";
import { executionRelease } from "../llm/execution-release";
import { withGenerationCapture } from "../llm/generation";
import { failure, result, validatorVersion } from "../llm/validation/pipeline";
import { digest } from "./wiki-store";
import type { Job, RawSource } from "./ingest-queue";
import type { IngestStage, StageArtifactStore } from "./stage-artifact-store";
interface Context { store:StageArtifactStore; job:Job; configHash:string; upstream:string[]; operation?: import("./stage-artifact-store").StageArtifact["operation"] }
const context=new AsyncLocalStorage<Context>();
export const withStageArtifacts=<T>(store:StageArtifactStore|undefined,job:Job,configHash:string,run:()=>Promise<T>,operation?:import("./stage-artifact-store").StageArtifact["operation"])=>store?context.run({store,job,configHash,upstream:[],operation},run):run();
export async function stageCandidate(value:unknown) {
  const active=candidate.getStore();if(active){active.artifact.normalizedOutput=value;await active.context.store.update(active.context.job,active.artifact);}
}
export async function stageDiagnostics(diagnostics: import("../llm/validation/pipeline").QuoteDiagnostic[]) {
  const active=candidate.getStore();
  const evidenceCounts: NonNullable<import("../llm/validation/pipeline").ValidationResult["evidenceCounts"]> = {};
  for (const d of diagnostics) {
    const counts = evidenceCounts[d.category] ??= {exact:0,normalized:0,excluded:0};
    counts[d.disposition]++;
  }
  if(active){active.artifact.validation={...result(active.artifact.stage),diagnostics,evidenceCounts};await active.context.store.update(active.context.job,active.artifact);}
}
const candidate=new AsyncLocalStorage<{context:Context;artifact:import("./stage-artifact-store").StageArtifact}>();
export async function ingestStage<T>(stage:IngestStage,source:RawSource,input:unknown,run:()=>Promise<T>,reuse=true):Promise<T> {
  const c=context.getStore();if(!c)return run();
  const upstream=[...c.upstream];
  const history=await c.store.list(c.job.id,true);
  const superseded=history.filter(a=>a.stage===stage && a.status==="superseded").at(-1)?.id;
  let taskConfig:unknown=c.configHash;
  try { const config=JSON.parse(c.configHash);taskConfig=config[stage]??(config.parser?"deterministic":config); }catch { /* Injected clients use an opaque fingerprint. */ }
  const taskId=({parser:"ingest-parser",} as Partial<Record<IngestStage,string>>)[stage];
  const promptHash=taskId?digest(systemPrompt(taskId)):undefined;
  const identity=digest(canonical({stage,superseded,sourceHash:source.hash,sourceVersion:source.version,input,upstream,configHash:taskConfig,
    promptHash,schema:"v6-session-snapshot-2",quoteResolver:"message-boundary-1",validator:validatorVersion,ns:c.job.ns}));
  const latest=history.filter(a=>a.stage===stage).at(-1);
  const prior=latest?.status==="accepted"?await c.store.get(c.job.id,latest.id):latest;
  if(reuse && prior?.status==="accepted" && prior.identity===identity && prior.checkpoint!==undefined){
    prior.reused=true;await c.store.update(c.job,prior);c.upstream.push(prior.id);return prior.checkpoint as T;
  }
  let a=await c.store.start(c.job,{stage,identity,sourceVersion:source.version,sourceHash:source.hash,upstreamArtifactIds:upstream,operation:c.operation,releaseId:executionRelease()?.release_id,promptHash,schemaVersion:"v6-session-snapshot-2",validatorVersion,taskConfigHash:digest(canonical(taskConfig))});
  let calls=0;
  try {
    const value=await candidate.run({context:c,artifact:a},()=>withGenerationCapture({
      reserve:async(metadata)=>{
        // Each provider attempt has its own immutable output, including transient failures.
        if(calls++>0){a.status="failed";a.finishedAt=new Date().toISOString();await c.store.update(c.job,a);a=await c.store.start(c.job,{stage,identity,sourceVersion:source.version,sourceHash:source.hash,upstreamArtifactIds:upstream,operation:c.operation,releaseId:executionRelease()?.release_id,promptHash,schemaVersion:"v6-session-snapshot-2",validatorVersion,taskConfigHash:digest(canonical(taskConfig))});candidate.getStore()!.artifact=a;}
        await c.store.reserve(c.job,identity);
        if(metadata){a.metadata=metadata;await c.store.update(c.job,a);}
      },
      fail:async(error)=>{
        a.validation={...failure(stage,error),diagnostics:a.validation?.diagnostics,evidenceCounts:a.validation?.evidenceCounts};a.errorCode=a.validation.issues[0]?.code;a.status="failed";a.finishedAt=new Date().toISOString();
        if(a.metadata && a.rawOutput===null)a.metadata.durationMs=Date.now()-Date.parse(a.startedAt);
        await c.store.update(c.job,a);
      },
      save:async(raw,metadata)=>{a.rawOutput=raw;a.metadata={...a.metadata,...metadata,provider:metadata.provider==="unknown"?a.metadata?.provider??metadata.provider:metadata.provider,model:metadata.model==="unknown"?a.metadata?.model??metadata.model:metadata.model};a.status="generated";await c.store.update(c.job,a);},
    },run));
    a.checkpoint=value;a.normalizedOutput??=value;a.validation={...result(stage),diagnostics:a.validation?.diagnostics,evidenceCounts:a.validation?.evidenceCounts};a.status="accepted";a.finishedAt=new Date().toISOString();await c.store.update(c.job,a);
    c.upstream.push(a.id);return value;
  }catch(error){
    a.validation={...failure(stage,error),diagnostics:a.validation?.diagnostics,evidenceCounts:a.validation?.evidenceCounts};a.status=a.validation.verdict==="needs_review"?"needs_review":"failed";
    a.errorCode=a.validation.issues[0]?.code;a.finishedAt=new Date().toISOString();await c.store.update(c.job,a);throw error;
  }
}

export const sourceAdmissionInput=(source:RawSource)=>({compilerVersion:"v6-session-snapshot-2",snapshot:source.snapshot,classification:source.classification,referenceTime:source.referenceTime,messageCount:source.evidence?.messages?.length??0});
