import { randomUUID } from "node:crypto";
import { DocumentIngestor, type Job } from "./ingest-queue";
import type { PostgresDocumentIngestor } from "./postgres-ingest-queue";
import type { Namespace } from "./types";
import { namespaceKey } from "./wiki-store";
import { BotError } from "../bots/types";
export type InspectorQueue=DocumentIngestor|PostgresDocumentIngestor;
export interface IngestJobSummary {
 id:string; threadId?:string; source:string; version:number; title:string; sourceType:string; state:string; attempt:number;
 visibility:Namespace["visibility"]; error:string|null; errorMessage?:string; releaseId?:string; createdAt:string; updatedAt:string; currentStage?:string;
 publication?:unknown; embeddingStatus?:string;
}
export async function listIngestJobs(queue:InspectorQueue,ns:Namespace,query:{after:string;limit:number;status:string;sourceType:string;q:string}):Promise<IngestJobSummary[]> {
 const key=namespaceKey(ns),local=queue instanceof DocumentIngestor;
 const sql=local?`SELECT j.*,s.title,json_extract(o.provenance,'$.threadId') AS "threadId",CASE WHEN o.source IS NULL THEN 'document' ELSE 'session' END AS "sourceType",c.created AS "createdAt"
 FROM ingest_jobs j JOIN document_sources s ON s.ns=j.ns AND s.id=j.source AND s.version=j.version
 JOIN source_versions v ON v.ns=s.ns AND v.source=s.id AND v.version=s.version
 LEFT JOIN session_origins o ON o.ns=s.ns AND o.source=s.id LEFT JOIN completion_times c ON c.job=j.id
 WHERE j.ns=? AND v.bot=? AND s.deleted=0 AND j.id>? ORDER BY j.id`:
 `SELECT j.*,s.title,o.provenance->>'threadId' AS "threadId",CASE WHEN o.source IS NULL THEN 'document' ELSE 'session' END AS "sourceType",j.created AS "createdAt"
 FROM hermes_agui_runtime.graph_jobs j JOIN hermes_agui_runtime.graph_sources s ON s.ns=j.ns AND s.id=j.source AND s.version=j.version
 LEFT JOIN hermes_agui_runtime.graph_session_origins o ON o.ns=s.ns AND o.source=s.id
 WHERE j.ns=$1 AND s.bot=$2 AND NOT s.deleted AND j.id::text>$3
 AND ($4='' OR j.state=$4) AND ($5='' OR (CASE WHEN o.source IS NULL THEN 'document' ELSE 'session' END)=$5)
 AND ($6='' OR position(lower($6) in lower(s.title||' '||s.id::text||' '||COALESCE(o.provenance->>'threadId','')))>0) ORDER BY j.id LIMIT $7`;
 const rows=local?queue.store.db.prepare(sql).all(key,ns.botId,query.after):
 (await queue.store.pool.query(sql,[key,ns.botId,query.after,query.status,query.sourceType,query.q,query.limit])).rows;
 return Promise.all(rows.filter(r=>(!query.status||r.state===query.status)&&(!query.sourceType||r.sourceType===query.sourceType)&&(!query.q||`${r.title} ${r.source} ${r.threadId??""}`.toLowerCase().includes(query.q.toLowerCase()))).slice(0,query.limit).map(async r=>{
 const latest=(await queue.artifacts.list(r.id,true)).at(-1);
 let code=r.error,errorMessage:string|undefined;
 try{const parsed=JSON.parse(r.error);code=parsed.issues?.[0]?.code??parsed.code??r.error;errorMessage=typeof parsed.message==="string"?parsed.message:parsed.issues?.[0]?.details?.reason==="timeout"?"LLM request timed out before completing.":undefined;}catch{/* Legacy errors are already safe codes. */}
 return {
 id:r.id,threadId:r.threadId??undefined,source:r.source,version:r.version,title:r.title,sourceType:r.sourceType,state:r.state,attempt:r.attempt,error:code,errorMessage,releaseId:latest?.releaseId??r.llm_release_id??undefined,visibility:ns.visibility,
 createdAt:new Date(r.createdAt).toISOString(),updatedAt:latest?.finishedAt??latest?.startedAt??new Date(r.createdAt).toISOString(),currentStage:latest?.stage,publication:r.publication,embeddingStatus:r.embedding_status,
 };}));
}
/** Manual operations claim a private lease without putting the job on the dispatch queue. */
export async function claimInspection(queue:InspectorQueue,ns:Namespace,id:string,expected:number):Promise<Job> {
 const token=randomUUID(),key=namespaceKey(ns);
 if(queue instanceof DocumentIngestor){
  queue.store.transaction(()=>{
   const job=queue.status(ns,id);if((job.token && job.lease>Date.now())||job.version!==expected||!["failed","needs_review","cancelled"].includes(job.state))throw new BotError(409,"Job changed or is running");
   const source=queue.source(job);if(source.botId!==ns.botId||queue.latestSource(ns,job.source).version!==expected)throw new BotError(409,"Source changed");
   queue.store.db.prepare("UPDATE ingest_jobs SET token=?,lease=? WHERE id=?").run(token,Date.now()+30000,id);
  });
 }else{
  await queue.store.transaction(ns,async client=>{
   const fence=await client.query("SELECT hermes_agui_runtime.acquire_graph_delivery() AS allowed");if(!fence.rows[0]?.allowed)throw new BotError(409,"Deployment maintenance");
   await client.query("SELECT set_config('hermes.llm_contract','management-part-2',true)");
   const result=await client.query(`UPDATE hermes_agui_runtime.graph_jobs j SET token=$4,lease=clock_timestamp()+interval '30 seconds'
    WHERE ns=$1 AND id=$2 AND version=$3 AND state IN ('failed','needs_review','cancelled') AND publication IS NULL AND (token IS NULL OR lease<=clock_timestamp())
    AND EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_sources s WHERE s.ns=j.ns AND s.id=j.source AND s.version=j.version AND NOT s.deleted AND s.bot=$5)
    AND NOT EXISTS(SELECT 1 FROM hermes_agui_runtime.graph_sources s WHERE s.ns=j.ns AND s.id=j.source AND s.version>j.version) RETURNING id`,[key,id,expected,token,ns.botId]);
   if(!result.rowCount)throw new BotError(409,"Job changed, published, source changed or is running");
  });
 }
 return queue.status(ns,id);
}
export async function finishInspection(queue:InspectorQueue,job:Job,state:string,error:string|null=null) {
 if(queue instanceof DocumentIngestor){
  const result=queue.store.db.prepare("UPDATE ingest_jobs SET state=?,token=NULL,lease=0,attempt=0,available=0,error=? WHERE id=? AND token=? AND state IN ('failed','needs_review','cancelled') AND lease>?").run(state,error,job.id,job.token,Date.now());
  if(!result.changes)throw new BotError(409,"Lost inspection lease");
 }else{
  const result=await queue.store.pool.query(`WITH changed AS (UPDATE hermes_agui_runtime.graph_jobs SET state=$3,token=NULL,lease=NULL,attempt=0,available=clock_timestamp(),error=$4
   WHERE id=$1 AND token=$2 AND state IN ('failed','needs_review','cancelled') AND lease>clock_timestamp() RETURNING id) UPDATE hermes_agui_runtime.task_deliveries d SET next_delivery=CASE WHEN $3='pending' THEN clock_timestamp() ELSE d.next_delivery END FROM changed WHERE d.job=changed.id`,[job.id,job.token,state,error]);
  if(!result.rowCount)throw new BotError(409,"Lost inspection lease");
 }
}
