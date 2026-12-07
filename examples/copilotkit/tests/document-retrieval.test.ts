import { expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { WikiStore } from "../server/graph/wiki-store";
import { DocumentIngestor } from "../server/graph/ingest-queue";
import { PostgresWikiStore } from "../server/graph/postgres-wiki-store";
import { PostgresDocumentIngestor } from "../server/graph/postgres-ingest-queue";
import { FilesystemGraphObjects } from "../server/graph/objects";
import { WikiCompiler, type CompilerLLM } from "../server/graph/compiler";
import { WikiGraphProvider } from "../server/graph/provider";
import { ContextAssembler } from "../server/memory/assembler";
const database=process.env.HERMES_AGUI_TEST_RUNTIME_DATABASE_URL;
const model:CompilerLLM={async json(stage,data:any){
  if(stage==="v2-subject-disambiguation")return {decisions:data.subjects.map((s:any)=>{const e=data.candidates.find((e:any)=>e.name===s.name&&e.type===s.type);return e?{ref:s.ref,action:"matched",subjectId:e.subjectId}:{ref:s.ref,action:"create"};})};
 if(stage==="v2-parser") {
    const raw:string=data.content,v=raw.includes("v2")?"v2":"v1",quote=raw.slice(0,-1);
    return {subjects:[{ref:"hub",name:"FeatureHub",type:"system",identity:"FeatureHub",aliases:[],quote},{ref:v,name:v,type:"value",identity:v,aliases:[],quote:v}],stableAttributes:[],narratives:[{ref:"state",text:quote,quote,subjectRefs:["hub",v],timeText:v==="v1"?"2026-11-05":"2026-11-12",eventRef:"deployment"}]};
  }
  return {edges:[{narrativeRef:"state",fromRef:"hub",toRef:data.narratives[0].subjectRefs[1],relationLabel:"deployed_version",description:data.narratives[0].text.slice(11),factKind:"state",stateProperty:"deployed_version",certainty:"reported"}]};
}};
for(const postgres of [false,true]) test.skipIf(postgres&&!database)(`${postgres?"PostgreSQL":"SQLite"} document V2 publication preserves conflicting versions; direct retrieval proves private/shared/revoke ACL`,async()=>{
  const root=mkdtempSync(join(tmpdir(),"document-read-"));
  const store=postgres?new PostgresWikiStore(database!,new FilesystemGraphObjects(root)):new WikiStore(root);
  const queue=store instanceof WikiStore?new DocumentIngestor(store):new PostgresDocumentIngestor(store),provider=new WikiGraphProvider(store,10000);
  const ns={principal:randomUUID(),projectId:"project",botId:"a",visibility:"bot_private" as const};
  const worker=new WikiCompiler(queue,model,120000,"v2");
  const upload=(content:string,sourceId?:string)=>({title:"State.md",content,mime:"text/markdown",idempotencyKey:randomUUID(),...(sourceId?{sourceId}:{})});
  const read=async(botId="a",text="FeatureHub history",other={})=>{
    const result=await provider.query({...ns,botId,threadId:"other-thread",runId:"r",...other},{text,limit:20},new AbortController().signal);
    expect(result.status).toBe("ok");if(result.status!=="ok")throw new Error("Unavailable");return result.hits;
  };
  try {
    const first=await queue.enqueue(ns,upload("2026-11-05 FeatureHub 目前部署 v1。"));await worker.processJob(ns,first);expect((await queue.status(ns,first)).state).toBe("completed");
    const source=(await queue.status(ns,first)).source;
    const second=await queue.enqueue(ns,upload("2026-11-12 FeatureHub 目前部署 v2。",source));await worker.processJob(ns,second);expect((await queue.status(ns,second)).state).toBe("completed");
    const history=(await read()).filter(h=>h.recordId.startsWith("fact:")).map(h=>JSON.parse(h.content));
    expect(history.map(e=>e.description)).toEqual(expect.arrayContaining(["FeatureHub 目前部署 v1","FeatureHub 目前部署 v2"]));
    const current=(await read("a","FeatureHub 目前版本")).filter(h=>h.recordId.startsWith("fact:")).map(h=>JSON.parse(h.content));expect(current).toMatchObject([{description:"FeatureHub 目前部署 v2",view:"latest"}]);
    const context=new ContextAssembler().assemble(await read());expect(context.records.length).toBeGreaterThan(0);
    expect(await read("b")).toEqual([]);expect(await read("a",undefined,{projectId:"other"})).toEqual([]);expect(await read("a",undefined,{principal:"other"})).toEqual([]);
    const shared={...ns,visibility:"project_shared" as const},job=await queue.enqueue(shared,upload("2026-11-12 FeatureHub 目前部署 v2。"));await worker.processJob(shared,job);
    expect((await read("b")).some(h=>h.visibility==="project_shared")).toBe(true);
    await queue.revoke(shared,(await queue.status(shared,job)).source,true);expect(await read("b")).toEqual([]);
    await queue.revoke(ns,source,true);expect(await read()).toEqual([]);
  } finally {await store.close();rmSync(root,{recursive:true,force:true});}
});
