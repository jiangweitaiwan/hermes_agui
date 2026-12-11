import { expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PostgresWikiStore } from "../server/graph/postgres-wiki-store";
import { PostgresDocumentIngestor } from "../server/graph/postgres-ingest-queue";
import { FilesystemGraphObjects } from "../server/graph/objects";
import { WikiCompiler } from "../server/graph/compiler";
import { compileV2 } from "../server/graph/compiler-v2";
import { activeEdges, postgresGraphConnection } from "../server/graph/v2-store";
import { namespaceKey } from "../server/graph/wiki-store";
import { profile, meeting, fixtureModel } from "./fixtures/graph-v2/model";
const url=process.env.HERMES_AGUI_TEST_RUNTIME_DATABASE_URL;
async function fixture(){
 const root=mkdtempSync(join(realpathSync(tmpdir()),"graph-v2-objects-"));
 const objects=new FilesystemGraphObjects(root),store=new PostgresWikiStore(url!,objects),other=new PostgresWikiStore(url!,objects);
 const queue=new PostgresDocumentIngestor(store),second=new PostgresDocumentIngestor(other);
 const ns={principal:randomUUID(),projectId:"test",botId:"a",visibility:"bot_private" as const};
 await queue.ready();
 const add=(content:string,key:string)=>queue.enqueue(ns,{title:key,content,mime:"text/plain",idempotencyKey:key},
  {provenance:{botId:"a",threadId:key,runId:key},classification:"user-stated",referenceTime:{instant:"2026-11-03T08:00:00.000Z",timezone:"Asia/Taipei"},evidence:{user:content,confirmed:false,assistants:[]}});
 return {root,objects,store,other,queue,second,ns,add,close:async()=>{await Promise.all([store.close(),other.close()]);rmSync(root,{recursive:true,force:true});}};
}
test.skipIf(!url)("PG + immutable mock GCS: concurrent subject creation/CAS retry, edge-only jobs, source revoke, tenant isolation",async()=>{
 const f=await fixture();try{
  const {ns,queue,second}=f,model=fixtureModel();const a=await f.add(profile,"a"),b=await f.add(profile,"b");
  const ja=(await queue.claim(ns,undefined,undefined,a))!,jb=(await second.claim(ns,undefined,undefined,b))!;
  const [pa,pb]=await Promise.all([compileV2(queue,model,ns,await queue.source(ja),new AbortController().signal),compileV2(second,model,ns,await second.source(jb),new AbortController().signal)]);
  const outcomes=await Promise.allSettled([queue.publish(ns,ja,pa,()=>{}),second.publish(ns,jb,pb,()=>{})]);
  expect(outcomes.filter(o=>o.status==="fulfilled")).toHaveLength(1);
  const failed=outcomes[0].status==="rejected"?ja:jb;
  const reload=await compileV2(queue,model,ns,await queue.source(failed),new AbortController().signal);expect(reload.pages).toHaveLength(0);
  await queue.publish(ns,failed,reload,()=>{});expect(await queue.graphSubjects(ns)).toHaveLength(3);
  const m=await f.add(meeting,"meeting");await new WikiCompiler(queue,model,120000,"v2").processJob(ns,m);expect((await queue.status(ns,m)).state).toBe("completed");
  const bob=(await queue.graphSubjects(ns)).find(s=>s.canonicalName==="Bob")!;
  const client=await f.store.pool.connect();try{
   expect(await activeEdges(postgresGraphConnection(client),namespaceKey(ns),bob.subjectId)).toHaveLength(1);
   expect(await activeEdges(postgresGraphConnection(client),namespaceKey({...ns,botId:"b"}),bob.subjectId)).toEqual([]);
   await queue.revoke(ns,(await queue.status(ns,m)).source);
   expect(await activeEdges(postgresGraphConnection(client),namespaceKey(ns),bob.subjectId)).toEqual([]);
  }finally{client.release();}
  const hub=(await queue.graphSubjects(ns)).find(s=>s.canonicalName==="FeatureHub")!;
  await queue.revoke(ns,(await queue.status(ns,a)).source);expect(await queue.current(ns,hub.wikiPageId)).toBeUndefined();
  await new WikiCompiler(queue,model,120000,"v2").processJob(ns,b);expect((await queue.current(ns,hub.wikiPageId))?.page.body).toContain("TTL");
 }finally{await f.close();}
});
test.skipIf(!url)("PG: object upload succeeds then DB lease validation fails; all graph rows and pointers roll back",async()=>{
 const f=await fixture();try{
  const id=await f.add(profile,"fault"),job=(await f.queue.claim(f.ns))!;
  const publication=await compileV2(f.queue,fixtureModel(),f.ns,await f.queue.source(job),new AbortController().signal);
  await f.store.pool.query("UPDATE hermes_agui_runtime.graph_jobs SET lease=clock_timestamp()-interval '1 second' WHERE id=$1",[id]);
  await expect(f.queue.publish(f.ns,job,publication,()=>{})).rejects.toThrow("lease");
  expect(await f.queue.graphSubjects(f.ns)).toEqual([]);expect(await f.queue.current(f.ns,publication.subjects[0].wikiPageId)).toBeUndefined();
  const retry=(await f.second.claim(f.ns))!;await f.second.publish(f.ns,retry,publication,()=>{});expect((await f.queue.status(f.ns,id)).state).toBe("completed");
 }finally{await f.close();}
});
test.skipIf(!url)("PG retrieval V2 + mock GCS: lexical, semantic, temporal and revoked evidence match SQLite contracts",async()=>{
 const f=await fixture();try{
  const {WikiGraphProvider}=await import("../server/graph/provider"),{EdgeVectorIndex}=await import("../server/graph/edge-embedding");
  const provider=new WikiGraphProvider(f.store,10000),scope={principal:f.ns.principal,projectId:f.ns.projectId,botId:f.ns.botId,threadId:"query",runId:"query"};
  const m=await f.add(meeting,"meeting");await new WikiCompiler(f.queue,fixtureModel(),120000,"v2").processJob(f.ns,m);
  const read=async(text:string)=>{const result=await provider.query(scope,{text,limit:20},new AbortController().signal);expect(result.status).toBe("ok");if(result.status!=="ok")throw new Error("No hits");return result.hits.filter(h=>h.recordId.startsWith("fact:")).map(h=>JSON.parse(h.content));};
  expect(await read("Bob 如何處理搜尋推薦服務延遲？")).toHaveLength(5);
  const vectors=new EdgeVectorIndex(provider.facts,{model:"mock",dimension:2048,version:"1",async embed(texts:string[]){return texts.map(()=>[1,...Array(2047).fill(0)]);}});
  await vectors.update(f.ns,new AbortController().signal);expect(vectors.metrics.indexed).toBe(5);
  expect(await vectors.search(f.ns,"semantic",new AbortController().signal)).toHaveLength(5);
  const {stateText,stateModel}=await import("./fixtures/graph-v2/state-model");const c=await f.add(stateText,"state");await new WikiCompiler(f.queue,stateModel,120000,"v2").processJob(f.ns,c);
  const current=await read("FeatureHub 目前版本");expect(current.filter(h=>h.factKind==="state")).toMatchObject([{description:"FeatureHub 目前部署 v2",view:"latest"}]);
  expect((await read("FeatureHub history")).filter(h=>h.factKind==="state")).toHaveLength(2);
  expect(await provider.query({...scope,botId:"b"},{text:"Bob",limit:10},new AbortController().signal)).toEqual({status:"ok",hits:[]});
  await f.queue.revoke(f.ns,(await f.queue.status(f.ns,m)).source);expect(await read("Bob")).toEqual([]);
  expect(await vectors.search(f.ns,"semantic",new AbortController().signal)).toEqual([]);
 }finally{await f.close();}
});
test.skipIf(!url)("Cloud Tasks reconciliation retries completed jobs with missing edge indexes",async()=>{
 const f=await fixture();const env="GRAPH_V2_TASK_FIXTURE_KEY";process.env[env]="fixture-worker-token-01234567890123456789";
 try{
  const {CloudTasksDelivery}=await import("../server/graph/tasks");
  const {WikiGraphProvider}=await import("../server/graph/provider"),{EdgeVectorIndex}=await import("../server/graph/edge-embedding");
  const id=await f.add(meeting,"task-retry");await new WikiCompiler(f.queue,fixtureModel(),120000,"v2").processJob(f.ns,id);
  const provider=new WikiGraphProvider(f.store),vectors=new EdgeVectorIndex(provider.facts,{model:"mock",dimension:2048,version:"1",async embed(texts:string[]){return texts.map(()=>[1,...Array(2047).fill(0)]);}});
  const tasks=new CloudTasksDelivery(f.store.pool,{project:"fixture-project",location:"local",queue:"fixture",workerUrl:"https://worker.example",serviceAccount:"fixture@example.com",tokenEnv:env,deadlineSeconds:600});
  const queued:string[]=[];tasks.enqueue=async job=>{queued.push(job);};
  await tasks.reconcile(vectors.key);expect(queued).toContain(id);
  const {MemoryEvolution}=await import("../server/graph/evolution");
  Object.defineProperty(provider,"edgeVectors",{value:vectors});
  const evolution=new MemoryEvolution({provider,compiler:fixtureModel(),graphCompilerVersion:"v2"},()=>true,()=>true);
  try{await evolution.retryEmbedding(f.ns,id);}finally{await evolution.close();}queued.length=0;
  await tasks.reconcile(vectors.key);expect(queued).not.toContain(id);
 }finally{delete process.env[env];await f.close();}
});
test.skipIf(!url)("PG provenance: separate runs, event membership, scoped evidence, bounded metadata and revoke",async()=>{
 const f=await fixture();try {
  const {writeGraph}=await import("../server/graph/v2-store");
  const {V2RetrievalStore}=await import("../server/graph/v2-retrieval-store");
  const {ProvenanceBrowser}=await import("../server/graph/provenance-browser");
  const {parseQuery}=await import("../server/graph/browser-query");
  const retrieval=new V2RetrievalStore(f.store),jobs:string[]=[];
  for(const run of ["a","b"]) {
   const input={title:"Session",content:meeting,mime:"text/plain",idempotencyKey:run};
   const origin={provenance:{botId:"a",threadId:"thread",runId:run},classification:"user-stated",knowledgeHash:"same",
    referenceTime:{instant:"2026-11-03T08:00:00.000Z",timezone:"Asia/Taipei"},evidence:{user:meeting,confirmed:false,assistants:[]}};
   const id=await f.queue.enqueue(f.ns,input,origin);jobs.push(id);expect(await f.queue.enqueue(f.ns,input,origin)).toBe(id);
   const source=await f.queue.source(await f.queue.status(f.ns,id));
   const pub=await compileV2(f.queue,fixtureModel(),f.ns,source,new AbortController().signal),eventId=`event_${run}`;
   await f.store.transaction(f.ns,client=>writeGraph(postgresGraphConnection(client),namespaceKey(f.ns),
    {...pub,events:pub.events.map(e=>({...e,eventId})),edges:pub.edges.map(e=>({...e,eventId}))},source));
  }
  expect(jobs[0]).not.toBe(jobs[1]);
  const a=await retrieval.related(f.ns,{factKind:"event",eventId:"event_a"}),b=await retrieval.related(f.ns,{factKind:"event",eventId:"event_b"});
  const edge=a.find(id=>b.includes(id))!;expect(edge).toBeTruthy();
  expect((await retrieval.read(f.ns,edge,"event_b"))?.sources).toEqual([{botId:"a",threadId:"thread",runId:"b"}]);
  const browser=(endpoint:string,params:string)=>new ProvenanceBrowser(retrieval,[f.ns],parseQuery(new URL(`http://local/?${params}`),endpoint),()=>true,async(_,sources)=>sources.map(()=>"browser-thread"));
  const first=await browser("sources",`edgeId=${edge}&limit=1`).sources("pg");expect(first.nextCursor).toBeTruthy();
  const second=await browser("sources",`edgeId=${edge}&limit=1&cursor=${first.nextCursor}`).sources("pg");
  expect(second.sources[0].sourceId).not.toBe(first.sources[0].sourceId);
  expect((await browser("sources","eventId=event_a").sources("event")).sources[0].provenance).toMatchObject({runId:"a"});
  expect((await browser("events",`edgeId=${edge}`).events("events")).events).toHaveLength(2);
  await f.queue.revoke(f.ns,(await f.queue.status(f.ns,jobs[0])).source);
  expect((await browser("sources","eventId=event_a").sources("revoked")).sources).toEqual([]);
  expect(await f.queue.enqueue(f.ns,{title:"Session",content:meeting,mime:"text/plain",idempotencyKey:"a"},
   {provenance:{botId:"a",threadId:"thread",runId:"a"},classification:"user-stated",knowledgeHash:"same",referenceTime:{instant:"2026-11-03T08:00:00.000Z",timezone:"Asia/Taipei"},evidence:{user:meeting,confirmed:false,assistants:[]}})).toBe(jobs[0]);
 }finally{await f.close();}
});

test.skipIf(!url)("PG thread mapping batch translates host IDs without creating or crossing tenant mappings",async()=>{
 const f=await fixture();const {PostgresThreadMappings}=await import("../server/storage/thread-mappings");
 const mapping=new PostgresThreadMappings(url!);
 try {
  await f.store.pool.query(`INSERT INTO hermes_agui_runtime.thread_mappings(project,principal,bot,browser_thread,host_thread)
   VALUES ($1,$2,'a','browser-a','host-a'),($3,$4,'b','browser-b','host-b')`,[f.ns.projectId,f.ns.principal,f.ns.projectId,f.ns.principal]);
  const requested=[{botId:"a",threadId:"host-a"},{botId:"b",threadId:"host-b"},{botId:"a",threadId:"host-b"},{botId:"b",threadId:"missing"}];
  expect(await mapping.hostThread(f.ns,"browser-a")).toBe("host-a");
  expect(await mapping.hostThread({...f.ns,principal:"other"},"browser-a")).toBeUndefined();
  expect(await mapping.hostThread(f.ns,"missing")).toBeUndefined();
  expect(await mapping.browserThreads(f.ns,requested)).toEqual(["browser-a","browser-b",undefined,undefined]);
  expect(await mapping.browserThreads({...f.ns,principal:"other"},requested)).toEqual([undefined,undefined,undefined,undefined]);
 }finally{await mapping.close();await f.close();}
});
