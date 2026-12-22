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
import { EventExpander } from "../server/graph/event-expander";
import { QueryParser } from "../server/graph/query-parser";
const database=process.env.HERMES_AGUI_TEST_RUNTIME_DATABASE_URL;
const model:CompilerLLM={async json(stage,data:any){
 if(stage==="ingest-parser") {
    const raw:string=data.content,v=raw.includes("v2")?"v2":"v1",quote=raw.slice(0,-1);
    return {events:[{ref:"deployment",title:"Deployment observation",summary:quote}],
      wikis:[
        {ref:"hub",name:"FeatureHub",type:"system",identity:"FeatureHub",aliases:[],quote,attributes:[],states:[{property:"deployed_version",value:v,timeText:v==="v1"?"2026-11-05":"2026-11-12",quote,certainty:"reported",narrativeRef:"state"}]},
        {ref:v,name:v,type:"value",identity:v,aliases:[],quote:v,attributes:[],states:[]},
      ],
      narratives:[{ref:"state",text:quote,quote,subjectRefs:["hub",v],timeText:v==="v1"?"2026-11-05":"2026-11-12",eventRef:"deployment"}],
    };
  }
  return {edges:[{narrativeRef:"state",fromRef:"hub",toRef:data.narratives[0].subjectRefs[1],relationType:"action",relationLabel:"deployed_version",description:data.narratives[0].text.slice(11),certainty:"reported"}]};
}};
for(const postgres of [false,true]) test.skipIf(postgres&&!database)(`${postgres?"PostgreSQL":"SQLite"} document publication preserves versions; direct retrieval proves private/shared/revoke ACL`,async()=>{
  const root=mkdtempSync(join(tmpdir(),"document-read-"));
  const store=postgres?new PostgresWikiStore(database!,new FilesystemGraphObjects(root)):new WikiStore(root);
  const queue=store instanceof WikiStore?new DocumentIngestor(store):new PostgresDocumentIngestor(store),provider=new WikiGraphProvider(store,10000);
  const queryParser=new QueryParser({json:async()=>({subjects:[{ref:"h",name:"FeatureHub"}],narratives:[],temporal:{kind:"history"}})});
  const expander=new EventExpander(provider.facts,queryParser);
  const ns={principal:randomUUID(),projectId:"project",botId:"a",visibility:"bot_private" as const};
  const worker=new WikiCompiler(queue,model,120000);
  const upload=(content:string,sourceId?:string)=>({title:"State.md",content,mime:"text/markdown",idempotencyKey:randomUUID(),...(sourceId?{sourceId}:{})});
  const read=async(botId="a",text="FeatureHub history",other={})=>{
    const result=await expander.query({...ns,botId,threadId:"other-thread",runId:"r",...other},text,new AbortController().signal);
    return result.status==="ok"?(result.net.subjectKnowledge.flatMap(k => k.states)):[];
  };
  try {
    const first=await queue.enqueue(ns,upload("2026-11-05 FeatureHub 目前部署 v1。"));await worker.processJob(ns,first);expect((await queue.status(ns,first)).state).toBe("completed");
    const source=(await queue.status(ns,first)).source;
    const second=await queue.enqueue(ns,upload("2026-11-12 FeatureHub 目前部署 v2。",source));await worker.processJob(ns,second);expect((await queue.status(ns,second)).state).toBe("completed");
    const states=await read();
    expect(states.map(s=>s.value)).toEqual(["v2"]); // A newer source version invalidates its former projection; original evidence stays immutable.
    expect(await read("b")).toEqual([]);expect(await read("a",undefined,{projectId:"other"})).toEqual([]);expect(await read("a",undefined,{principal:"other"})).toEqual([]);
    const shared={...ns,visibility:"project_shared" as const},job=await queue.enqueue(shared,upload("2026-11-12 FeatureHub 目前部署 v2。"));await worker.processJob(shared,job);
    expect((await read("b")).some(s=>s.namespace.visibility==="project_shared")).toBe(true);
    await queue.revoke(shared,(await queue.status(shared,job)).source,true);expect(await read("b")).toEqual([]);
    await queue.revoke(ns,source,true);expect(await read()).toEqual([]);
  } finally {await store.close();rmSync(root,{recursive:true,force:true});}
});
