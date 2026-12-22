import { BotError } from "../bots/types";
import { withGraphRelease } from "../llm/execution-release";
import { failure } from "../llm/validation/pipeline";
import { captureGeneration } from "../llm/generation";
import { compilerConfigHash } from "./compiler";
import type { MemoryEvolution } from "./evolution";
import { DocumentIngestor,type Job,type RawSource } from "./ingest-queue";
import { claimInspection,finishInspection } from "./ingest-inspector-store";
import { ingestStages, type IngestStage,type StageArtifact } from "./stage-artifact-store";
import { ingestStage,withStageArtifacts } from "./stage-runtime";
import { V5ParserLLMOutputSchema } from "../llm/schema/v5-parser";
import { validateV5ParserCandidate } from "./ingest-parser";
import type { Namespace } from "./types";
export interface EvidenceCorrection {path:string;startOffset:number;endOffset:number}
export async function ingestAction(evolution:MemoryEvolution,ns:Namespace,id:string,action:string,input:{expectedSourceVersion:number;artifactId?:string;stage?:IngestStage;corrections?:EvidenceCorrection[]},actor:string) {
 const queue=evolution.queue,prior=await queue.status(ns,id);
 if(action==="retry-embedding"){
  if(prior.state!=="completed"||prior.version!==input.expectedSourceVersion)throw new BotError(409,"Publication is required");
  await evolution.retryEmbedding(ns,id);return;
 }
 const job=await claimInspection(queue,ns,id,input.expectedSourceVersion);
 let next=prior.state,diagnostic:string|null=prior.error;
 try {
  const source=await queue.source(job),artifacts=await queue.artifacts.list(id,true);
  if(action==="resume"){
   if(artifacts.some(a=>a.status==="needs_review"))throw new BotError(409,"Revalidate or regenerate the review stage first");
   next="pending";return;
  }
  const {stage,last,start}=await actionableArtifact(queue,artifacts,input);
  if(last.sourceHash!==source.hash || last.sourceVersion!==source.version)throw new BotError(409,"Source changed");
  const supersede=async()=>{for(const a of artifacts.filter(a=>ingestStages.indexOf(a.stage)>=start)){const full=await queue.artifacts.get(id,a.id);if(full){full.status="superseded";await queue.artifacts.update(job,full);}}};
  if(action==="regenerate"){if(!(queue instanceof DocumentIngestor))await queue.repinForRegenerate(job);await supersede();next="pending";return;}
  if(action!=="revalidate"||stage!=="parser")throw new BotError(409,"Parser candidate required");
  if(!usableParserRaw(last))throw new BotError(409,"Parser contract incompatible; Regenerate required");
  const {value,corrections,effective}=evidenceCorrections(last,source,input.corrections??[]);
  await supersede();
  await revalidate(evolution,job,source,last,value,corrections,[...effective.values()],actor);
  next="pending";
 }catch(error){
  if(error instanceof BotError)throw error;
  const validation=failure("ingest-parser",error);next=validation.verdict==="needs_review"?"needs_review":"failed";diagnostic=JSON.stringify(validation);throw error;
 }finally{await finishInspection(queue,job,next,diagnostic);}
}

function resolveV5CorrectionTarget(value:any,path:string):{quote?:unknown}|undefined {
  const top=path.match(/^(wikis|narratives)\[(\d+)\]\.evidence$/);
  if(top)return value?.[top[1]]?.[Number(top[2])];
  const nested=path.match(/^wikis\[(\d+)\]\.(attributes|states)\[(\d+)\]\.evidence$/);
  if(nested)return value?.wikis?.[Number(nested[1])]?.[nested[2]]?.[Number(nested[3])];
  return undefined;
}

function evidenceCorrections(last:StageArtifact,source:RawSource,changes:EvidenceCorrection[]) {
  if(new Set(changes.map(c=>c.path)).size!==changes.length)throw new BotError(400,"Duplicate correction");
  const value=JSON.parse(last.rawOutput!),corrections:Record<string,number>={};
  const effective=new Map((last.operation?.corrections as EvidenceCorrection[]??[]).map(c=>[c.path,c]));
  for(const correction of changes)effective.set(correction.path,correction);
  for(const correction of effective.values()){
   const item=resolveV5CorrectionTarget(value,correction.path);
   if(!item||typeof item.quote!=="string"||correction.endOffset!==correction.startOffset+item.quote.length||source.content.slice(correction.startOffset,correction.endOffset)!==item.quote)throw new BotError(400,"Evidence does not match source quote");
   if(corrections[correction.path]!==undefined)throw new BotError(400,"Duplicate correction");
   corrections[correction.path]=correction.startOffset;
  }
  return {value,corrections,effective};
}

async function revalidate(evolution:MemoryEvolution,job:Job,source:RawSource,last:StageArtifact,value:unknown,corrections:Record<string,number>,effective:EvidenceCorrection[],actor:string) {
  const queue=evolution.queue;
  const validate=()=>withStageArtifacts(queue.artifacts,job,compilerConfigHash(evolution.worker.llm),async()=>{
   await ingestStage("source_admission",source,{classification:source.classification,referenceTime:source.referenceTime,compilerVersion:"v5"},async()=>({hash:source.hash}));
   await ingestStage("parser",source,{compilerVersion:"v5"},async()=>{
    await captureGeneration(last.rawOutput!,last.metadata??{provider:"unknown",model:"unknown",durationMs:0});
    return validateV5ParserCandidate(value,source,corrections);
   });
  },{actor,at:new Date().toISOString(),originalArtifactId:last.id,corrections:effective});
  const release=queue instanceof DocumentIngestor?undefined:await queue.releaseForJob(job);
  if(release)await withGraphRelease(release,validate);else await validate();
 }

async function actionableArtifact(queue:MemoryEvolution["queue"],artifacts:StageArtifact[],input:{stage?:IngestStage;artifactId?:string}){
 const stage=input.stage??"parser",summary=artifacts.filter(a=>a.stage===stage).at(-1);
 const last=summary?await queue.artifacts.get(summary.jobId,summary.id):undefined;
 if(!last||last.id!==input.artifactId||!["failed","needs_review"].includes(last.status))throw new BotError(409,"Artifact changed or is not actionable");
 const start=ingestStages.indexOf(stage);if(start<1||start>2)throw new BotError(409,"Only compiler stages can regenerate");return {stage,last,start};
}

function usableParserRaw(artifact:StageArtifact):boolean {
 if(["OUTPUT_TRUNCATED","OUTPUT_SIZE_LIMIT_EXCEEDED"].includes(artifact.errorCode??""))return false;
 let raw:unknown;
 try{raw=artifact.rawOutput===null?undefined:JSON.parse(artifact.rawOutput);}catch{return false;}
 return V5ParserLLMOutputSchema.safeParse(raw).success;
}
