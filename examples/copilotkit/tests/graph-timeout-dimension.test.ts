import {expect,test,vi,afterEach} from "vitest";
import {boundedEmbedding,validVector,VectorIndex,type Encoder} from "../server/graph/embedding";
import {OpenAIEmbeddingClient} from "../server/llm/providers/openai-compatible";
import {controlFixture} from "./fixtures/llm-control";
import {loadEvolution,MemoryEvolution} from "../server/graph/evolution";
import {WikiGraphProvider} from "../server/graph/provider";
import {WikiStore} from "../server/graph/wiki-store";
afterEach(()=>{vi.restoreAllMocks();vi.unstubAllEnvs();});
const controller=new AbortController();
test("ingest gets 30 seconds while retrieve keeps its budgets and model key",async()=>{
 const budgets:number[]=[];const spy=vi.spyOn(AbortSignal,"timeout");
 const encoder:Encoder={model:"same",dimension:2048,version:"v1",embed:async(_,signal,timeout)=>{
  budgets.push(timeout!);await new Promise(resolve=>setTimeout(resolve,800));signal.throwIfAborted();return [Array(2048).fill(1)];
 }};
 const storage={} as any;const key=new VectorIndex(storage,encoder).key;
 expect((await boundedEmbedding(encoder,["ingest"],controller.signal,"ingest"))[0]).toHaveLength(2048);
 await expect(boundedEmbedding(encoder,["query"],controller.signal)).rejects.toThrow();
 expect(budgets).toEqual([30000,500]);expect(spy.mock.calls.map(c=>c[0])).toEqual([30000,750]);
 expect(new VectorIndex(storage,encoder).key).toBe(key);
});
test("ingest outer deadline rejects even a non-cooperating encoder",async()=>{
 const spy=vi.spyOn(AbortSignal,"timeout").mockReturnValue(AbortSignal.abort());
 const encoder:Encoder={model:"same",dimension:2048,version:"v1",embed:()=>new Promise(()=>{})};
 await expect(boundedEmbedding(encoder,["x"],controller.signal,"ingest")).rejects.toThrow();expect(spy).toHaveBeenCalledWith(30000);
});
test("provider validates 2048 and rejects 768; runtime budgets preserve fingerprint",async()=>{
 const {llm}=controlFixture();const model={...llm.models.find(m=>m.alias==="graph_embedding")!,dimension:2048};
 const provider={id:"test",driver:"openai-compatible" as const,baseUrl:"https://example.test/v1",keyEnv:"UNUSED",capabilities:["embedding" as const]};
 let dimension=2048;const spy=vi.spyOn(AbortSignal,"timeout");
 const encoder=new OpenAIEmbeddingClient(provider,model,async()=>Response.json({model:model.model,data:[{index:0,embedding:Array(dimension).fill(1)}]}),async()=>"test");
 const key=encoder.fingerprint;
 expect(await encoder.embed(["x"],controller.signal,30000)).toHaveLength(1);
 dimension=768;await expect(encoder.embed(["x"],controller.signal,500)).rejects.toThrow();
 expect(validVector(Array(2048).fill(1),2048)).toBe(true);expect(validVector(Array(768).fill(1),2048)).toBe(false);
 expect(encoder.fingerprint).toBe(key);expect(spy.mock.calls.map(c=>c[0])).toEqual([30000,500]);
});

test("compiler defaults to 480 seconds and supports configured timeout",async()=>{
 const {mkdtempSync,rmSync}=await import("node:fs");const {tmpdir}=await import("node:os");const {join}=await import("node:path");
 vi.stubEnv("UNUSED","test");
 const root=mkdtempSync(join(tmpdir(),"timeout-test-"));const store=new WikiStore(root);const provider=new WikiGraphProvider(store);
 try{
  for(const timeoutMs of [undefined,123456]){
   const options=loadEvolution(provider,{enabled:true,...(timeoutMs?{timeoutMs}:{}),compiler:{baseUrl:"https://example.test/v1",model:"test",keyEnv:"UNUSED"}})!;
   const evolution=new MemoryEvolution(options,()=>true,()=>true);
   expect(evolution.worker.timeoutMs).toBe(timeoutMs??480000);await evolution.close();
  }
 }finally{store.close();rmSync(root,{recursive:true,force:true});}
});
test("deployment registries carry stage budgets and 2048 dimensions",async()=>{
 const {readFile}=await import("node:fs/promises");const {ModelRegistry}=await import("../server/llm/config");
 for(const file of ["llm-registry.vertex.example.json","runtime.vertex.example.json","runtime.managed.example.json"]){
  const config=JSON.parse(await readFile(new URL(`../../../deploy/gcp/${file}`,import.meta.url),"utf8"));
  for(const llm of config.models?[config]:[config.llm,...(config.llmControl?[config.llmControl.approved]:[])]){
   const registry=new ModelRegistry(llm);
   for(const [role,budget] of [["graph_parser",120000],["graph_matcher",60000],["graph_relations",120000],["graph_query",2000],["graph_story",1500],["graph_embedding",500]] as const)expect(registry.model(role).timeoutMs).toBe(budget);
   expect(registry.model("graph_embedding").dimension).toBe(2048);
  }
 }
});
