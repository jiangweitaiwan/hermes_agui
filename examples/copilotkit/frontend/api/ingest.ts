import type { IngestJobSummary } from "../../server/graph/ingest-inspector-store";
import type { StageArtifact } from "../../server/graph/stage-artifact-store";
export type { IngestJobSummary,StageArtifact };
export async function ingest<T>(bot:string,path:string,visibility:string,signal?:AbortSignal,body?:unknown,query?:URLSearchParams):Promise<T> {
 const params=new URLSearchParams(query);params.set("visibility",visibility);
 const response=await fetch(`/api/graph/${encodeURIComponent(bot)}/ingest/jobs${path}?${params}`,{signal,cache:"no-store",method:body===undefined?"GET":"POST",headers:body===undefined?undefined:{"Content-Type":"application/json"},body:body===undefined?undefined:JSON.stringify(body)});
 const result=await response.json();if(!response.ok)throw new Error(`${response.status}: ${result.error??"Ingest unavailable"}`);return result;
}
