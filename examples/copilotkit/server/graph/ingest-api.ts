import { z } from "zod";
import { BotError } from "../bots/types";
import { sameOrigin } from "../bots/api";
import { boundedText } from "../http-body";
import type { createBotManagement } from "../bots/application";
import type { MemoryEvolution } from "./evolution";
import type { Namespace } from "./types";
import type { SessionAccess } from "./provenance-browser";
import { listIngestJobs } from "./ingest-inspector-store";
import { ingestAction } from "./ingest-actions";
import { ingestStages } from "./stage-artifact-store";
const Query=z.object({visibility:z.enum(["bot_private","project_shared"]).default("bot_private"),after:z.string().uuid().or(z.literal("")).default(""),limit:z.coerce.number().int().min(1).max(100).default(25),status:z.enum(["","pending","running","needs_review","failed","completed","cancelled"]).default(""),sourceType:z.enum(["","session","document"]).default(""),q:z.string().max(512).default("")}).strict();
const Action=z.object({expectedSourceVersion:z.number().int().positive(),artifactId:z.string().uuid().optional(),stage:z.enum(ingestStages).optional(),corrections:z.array(z.object({path:z.string().max(128),startOffset:z.number().int().nonnegative(),endOffset:z.number().int().nonnegative()}).strict()).max(256).optional()}).strict();
interface Options {management?:ReturnType<typeof createBotManagement>;evolution?:MemoryEvolution;retained:(ns:Namespace,bot:string)=>boolean;session?:SessionAccess}
export const isIngestRoute=(path:string)=>/^\/api\/graph\/[^/]+\/ingest(?:\/|$)/.test(path);
const json=(data:unknown,status=200)=>{
 const body=JSON.stringify(data);if(Buffer.byteLength(body)>8*1048576)throw new BotError(503,"Inspector response budget exceeded");
 return new Response(body,{status,headers:{"Cache-Control":"no-store","Content-Type":"application/json"}});
};
export function createIngestApi(options:Options) {
 return async(request:Request)=>{
  try {
   if(!options.management||!options.evolution)throw new BotError(503,"Ingest unavailable");
   if(!sameOrigin(request))throw new BotError(403,"Origin denied");
   const identity=options.management.auth.authenticate(request);if(!identity)throw new BotError(401,"Authentication required");
   const {botId,id,route,artifactOrStage,attempts,query}=ingestRoute(request);
   await options.management.manager.sync();
   const bot=options.management.manager.owned(botId,identity),memory=bot.runtime.memory;
   if(!memory||bot.record.status!=="active"||memory.principal!==identity.principal||memory.projectId!==identity.projectId)throw new BotError(404,"Unknown Bot");
   const ns:Namespace={principal:memory.principal,projectId:memory.projectId,botId,visibility:query.visibility};
   const check=()=>{options.management!.manager.owned(botId,identity);if(!options.retained(ns,botId))throw new BotError(404,"Unknown Bot");};check();
   const evolution=options.evolution,queue=evolution.queue;
   await evolution.reconcile();
   const authorize=async(jobId:string)=>{
    const job=await queue.status(ns,jobId),source=await queue.source(job);
    if(source.botId!==botId)throw new BotError(404,"Source unavailable");
    if(source.provenance && "threadId" in source.provenance && !(await options.session?.(ns,[source.provenance]))?.[0])throw new BotError(403,"Session source access denied");
    return {job,source};
   };
   let value:unknown;
   if(!id && request.method==="GET")value=await jobPage(queue,ns,query,authorize);
   else if(id){
    const {job,source}=await authorize(id);
    if(request.method==="GET")value=await readJob(queue,ns,job,source,route,artifactOrStage,!!attempts);
    else if(request.method==="POST"&&["revalidate","regenerate","resume","retry-embedding"].includes(route)){
     const input=await actionBody(request);
     await ingestAction(evolution,ns,id,route,input,identity.principal);value={status:"accepted"};
    }else throw new BotError(405,"Method not allowed");
    await authorize(id);
   }else throw new BotError(405,"Method not allowed");
   await options.management.manager.sync();check();return json(value,request.method==="POST"?202:200);
  }catch(error){return ingestError(error);
  }
 };
}

function ingestRoute(request:Request) {
   const url=new URL(request.url),match=url.pathname.match(/^\/api\/graph\/([a-z][a-z0-9_-]{0,63})\/ingest\/jobs(?:\/([a-f0-9-]{36})(?:\/(stages|artifacts|source|revalidate|regenerate|resume|retry-embedding)(?:\/([a-z_0-9-]+)(?:\/(attempts))?)?)?)?$/);
   if(!match)throw new BotError(400,"Invalid ingest route");
   const [,botId,id,route,artifactOrStage,attempts]=match;
   if(id)z.string().uuid().parse(id);
   if(new Set(url.searchParams.keys()).size!==[...url.searchParams].length)throw new BotError(400,"Duplicate query");
   const query=Query.parse(Object.fromEntries(url.searchParams));
   return {botId,id,route,artifactOrStage,attempts,query};
}

function ingestError(error:unknown) {
   if(error instanceof BotError)return json({error:error.message},error.status);
   if(error instanceof z.ZodError||error instanceof SyntaxError)return json({error:"Invalid ingest request"},400);
   const message=error instanceof Error?error.message:"";
   if(["Unknown job in namespace","Source outside owning scope"].includes(message))return json({error:"Job unavailable"},404);
   if(["Source revoked","Source unavailable","Lost job lease"].includes(message))return json({error:message},409);
   if(message.startsWith("needs_review:")||message.startsWith("rejected:"))return json({error:"Candidate validation failed; inspect latest attempt"},409);
   return json({error:"Ingest temporarily unavailable"},503);
}

async function actionBody(request:Request){
 if(!request.headers.get("content-type")?.startsWith("application/json"))throw new BotError(415,"JSON required");
 const text=await boundedText(request,65536,true);if(text===undefined)throw new BotError(413,"Request too large");return Action.parse(JSON.parse(text));
}
async function jobPage(queue:MemoryEvolution["queue"],ns:Namespace,query:z.infer<typeof Query>,authorize:(id:string)=>Promise<unknown>){
 const rows=await listIngestJobs(queue,ns,{...query,limit:query.limit+1}),page=rows.slice(0,query.limit),allowed=[];
 for(const row of page){try{await authorize(row.id);allowed.push(row);}catch(error){if(!(error instanceof BotError && [403,404].includes(error.status)))throw error;}}
 return {jobs:allowed,nextCursor:rows.length>query.limit?page.at(-1)?.id:undefined};
}
async function readJob(queue:MemoryEvolution["queue"],ns:Namespace,job:import("./ingest-queue").Job,source:import("./ingest-queue").RawSource,route:string,artifactOrStage:string,attempts:boolean){
 if(route==="source")return {content:source.content,title:source.title,version:source.version,threadId:source.provenance && "threadId" in source.provenance?source.provenance.threadId:undefined};
 if(route==="artifacts"){
  const artifact=await queue.artifacts.get(job.id,artifactOrStage);if(!artifact)throw new BotError(404,"Unknown artifact");const {checkpoint,...detail}=artifact;return detail;
 }
 const artifacts=await queue.artifacts.list(job.id,true);
 const stages=artifacts.filter(a=>!attempts||a.stage===artifactOrStage).map(({rawOutput,normalizedOutput,checkpoint,...a})=>a);
 return route==="stages"?{stages}:{job:{id:job.id,source:job.source,version:job.version,state:job.state,attempt:job.attempt,error:job.error,
   publication:(job as any).publication,embeddingStatus:(job as any).embedding_status,title:source.title,sourceType:source.provenance?"session":"document",visibility:ns.visibility},stages};
}
