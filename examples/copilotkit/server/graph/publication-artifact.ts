import { randomUUID } from "node:crypto";
import type { IngestStore } from "./ingest-store";
import type { Job,RawSource } from "./ingest-queue";
import type { GraphPublication } from "./graph-types";
import type { Namespace } from "./types";
import type { StageArtifact } from "./stage-artifact-store";
import { result,failure,domainStage } from "../llm/validation/pipeline";
import { validatePersistence } from "../llm/validation/persistence";
import { executionRelease } from "../llm/execution-release";
export function publicationArtifact(job:Job,sourceHash:string,publication:GraphPublication|unknown[],prior?:StageArtifact):StageArtifact {
 const now=new Date().toISOString(),summary={status:"published",jobId:job.id,sourceVersion:job.version,publishedAt:now,
  publishedWikiCount:Array.isArray(publication)?0:publication.pages.length,publishedEventCount:Array.isArray(publication)?0:publication.events.length,publishedEvidenceCount:Array.isArray(publication)?0:publication.evidence.length,
  publishedNodeCount:Array.isArray(publication)?0:publication.subjects.length,publishedEdgeCount:Array.isArray(publication)?0:publication.edges.length};
 return {...prior,id:prior?.id??randomUUID(),jobId:job.id,stage:"publication",attempt:prior?.attempt??1,status:"accepted",identity:`${job.source}:${job.version}`,
  sourceVersion:job.version,sourceHash,upstreamArtifactIds:prior?.upstreamArtifactIds??[],rawOutput:null,startedAt:prior?.startedAt??now,finishedAt:now,
  releaseId:executionRelease()?.release_id,validation:result("publication",[],["persistence"]),checkpoint:summary,normalizedOutput:summary};
}
export async function publishWithArtifact(queue:IngestStore,ns:Namespace,job:Job,source:RawSource,publication:GraphPublication,signal:AbortSignal){
 const history=await queue.artifacts?.list(job.id,true);
 const artifact=await queue.artifacts?.start(job,{stage:"publication",identity:`${job.source}:${job.version}`,sourceHash:source.hash,sourceVersion:source.version,
  upstreamArtifactIds:history?.filter(a=>a.status==="accepted").map(a=>a.id)??[],releaseId:executionRelease()?.release_id});
 try {
  await validatePersistence(queue,ns,job,source);signal.throwIfAborted();
  await domainStage("graph_assembly","PERSISTENCE_CONFLICT",()=>Promise.resolve(queue.publish(ns,job,publication,()=>signal.throwIfAborted())),"persistence");
 }catch(error){
  const current=await queue.status(ns,job.id);
  if(artifact && current.state==="running" && current.token===job.token){
   artifact.status="failed";artifact.validation=failure("publication",error,signal.aborted);artifact.errorCode=artifact.validation.issues[0]?.code;artifact.finishedAt=new Date().toISOString();await queue.artifacts!.update(job,artifact);
  }
  throw error;
 }
}
