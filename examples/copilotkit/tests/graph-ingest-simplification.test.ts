import {test,expect} from "vitest";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {WikiStore} from "../server/graph/wiki-store";
import {WikiGraphProvider} from "../server/graph/provider";
import {MemoryEvolution} from "../server/graph/evolution";
import {VectorIndex} from "../server/graph/embedding";
import {EdgeVectorIndex} from "../server/graph/edge-embedding";
import {matchSubjects} from "../server/graph/subject-matcher";
const ns={principal:"owner",projectId:"simplification",botId:"test",visibility:"bot_private" as const};
const content="Alice 是 FeatureHub 的主要維護人。\nFeatureHub 使用 Redis。\nFeatureHub 使用 Redis。\nAlice 負責處理快取故障。";
const output={subjects:[
 {ref:"alice",name:"Alice",type:"person",identity:"FeatureHub maintainer Alice",aliases:["maintainer"],quote:"Alice 是 FeatureHub 的主要維護人。"},
 {ref:"hub",name:"FeatureHub",type:"system",identity:"FeatureHub",aliases:[],quote:"FeatureHub 使用 Redis。"},
 {ref:"redis",name:"Redis",type:"system",aliases:[],quote:"FeatureHub 使用 Redis。"},
],narratives:[{ref:"n",text:"FeatureHub uses Redis",subjectRefs:["hub","redis"],eventRef:"e",quote:"FeatureHub 使用 Redis。"}],stableAttributes:[]};
for(const kind of ["document","session"] as const)test(`${kind}: simplified ingest publishes and embeds with zero matcher calls and preserved attribution`,async()=>{
 const root=mkdtempSync(join(tmpdir(),"simplified-")),store=new WikiStore(root);
 const calls:string[]=[],embeddings:number[]=[];
 const encoder={model:"fixture",dimension:3,version:"1",async embed(texts:string[]){embeddings.push(texts.length);return texts.map(()=>[1,2,3]);}};
 const provider=new WikiGraphProvider(store,5000,{vectors:new VectorIndex(store,encoder)});
 Object.defineProperty(provider,"edgeVectors",{value:new EdgeVectorIndex(provider.facts,encoder)});
 const model={async json(stage:string){calls.push(stage);if(stage==="v2-parser")return output;if(stage==="v2-relations")return {edges:[{narrativeRef:"n",fromRef:"hub",toRef:"redis",relationLabel:"uses",description:"FeatureHub uses Redis",factKind:"association",certainty:"reported"}]};throw new Error("Unexpected LLM task");}};
 const evolution=new MemoryEvolution({provider,compiler:model,graphCompilerVersion:"v2"},()=>true,()=>true);
 try{
  const id=kind==="document"?await evolution.queue.enqueue(ns,{title:"source",content,mime:"text/plain",idempotencyKey:"doc"}):await evolution.sessions.enqueue({namespace:ns,threadId:"t",runId:"r",messageId:"m",user:"請整理技術資料。",assistants:[{id:"a",text:content}]});
  expect(id).toBeTruthy();await evolution.worker.processJob(ns,id!);
  expect((await evolution.queue.status(ns,id!)).state).toBe("completed");
  await evolution.retryEmbedding(ns,id!);
  const artifacts=await evolution.queue.artifacts.list(id!);
  expect(artifacts.filter(a=>a.status==="accepted").map(a=>a.stage)).toEqual(["source_admission","parser","subject_matcher","relation_abstractor","wiki_merge","publication","embedding"]);
  const matcher=artifacts.find(a=>a.stage==="subject_matcher")!;
  expect(matcher.metadata).toBeUndefined();expect(matcher.rawOutput).toBeNull();
  const matches=matcher.checkpoint as ReturnType<typeof matchSubjects>;
  expect(matches.every(m=>m.status==="create")).toBe(true);
  expect(matches.find(m=>m.ref==="redis")?.subject.identityKey).toBe("system:redis");
  expect((artifacts.find(a=>a.stage==="parser")!.checkpoint as any).subjects[1].position).toBe((await evolution.queue.source(await evolution.queue.status(ns,id!))).content.indexOf("FeatureHub 使用 Redis。"));
  const relations=artifacts.find(a=>a.stage==="relation_abstractor")!.checkpoint as any;
  const attribution=kind==="session"?"assistant_unverified":"document_reported";
  expect(relations.edges[0].attribution).toBe(attribution);expect(relations.edges[0].evidence[0].attribution).toBe(attribution);
  expect(embeddings.length).toBeGreaterThan(0);
  expect(calls).toEqual(["v2-parser","v2-relations"]);
  await evolution.worker.processJob(ns,id!);await evolution.retryEmbedding(ns,id!);
  expect(calls).toEqual(["v2-parser","v2-relations"]);
  expect((await evolution.queue.artifacts.list(id!)).filter(a=>a.stage==="publication")).toHaveLength(1);
  expect(await evolution.queue.graphSubjects({...ns,botId:"other"})).toEqual([]);
 }finally{await evolution.close();store.close();rmSync(root,{recursive:true,force:true});}
});
