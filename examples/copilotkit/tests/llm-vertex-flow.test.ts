import {spawnSync} from "node:child_process";
import {test,expect} from "vitest";
import {createServer} from "node:http";
import {mkdtempSync,realpathSync,rmSync,readFileSync} from "node:fs";
import {tmpdir} from "node:os";
import {join,resolve} from "node:path";
import {ModelRegistry} from "../server/llm/config";
import {RegistryLLM,embeddingClient} from "../server/llm/client";
import {WikiStore} from "../server/graph/wiki-store";
import {DocumentIngestor} from "../server/graph/ingest-queue";
import {SessionIngestor} from "../server/graph/session-ingestor";
import {WikiCompiler} from "../server/graph/compiler";
import {QueryParser} from "../server/graph/query-parser";
import {WikiGraphProvider} from "../server/graph/provider";
import {EventExpander} from "../server/graph/event-expander";
import {V4Storyteller} from "../server/memory/storyteller";
import {fixtureModel,meeting} from "./fixtures/graph-v2/model";
const config=()=>({version:1,providers:[{id:"google",driver:"vertex",project:"hermes-test",location:"us-central1",auth:"adc",capabilities:["chat","structured_output","embedding"]}],models:["graph_parser","graph_matcher","graph_relations","graph_query","graph_story","graph_embedding"].map(alias=>({alias,provider:"google",model:alias==="graph_embedding"?"gemini-embedding-001":"gemini-2.5-flash",timeoutMs:2000,retries:0,maxTokens:4096,fallback:[],...(alias==="graph_embedding"?{dimension:3,version:"v1"}:{})}))});
test("Vertex mock HTTP → session ingest → real worker/evidence persistence → isolated embedding → query/story + outage fallbacks",async()=>{
 const root=mkdtempSync(join(realpathSync(tmpdir()),"vertex-flow-")),store=new WikiStore(root),queue=new DocumentIngestor(store);
 const ns={principal:"owner",projectId:"test",botId:"assistant",visibility:"bot_private" as const};
 const calls:string[]=[];let outage=false;const model=fixtureModel();
 const server=createServer(async(req,res)=>{
  try{
   let text="";for await(const part of req)text+=part;
   expect(req.headers.authorization).toBe("Bearer fixture-token");
   if(outage){res.writeHead(503);res.end("unavailable");return;}
   const body=JSON.parse(text);res.setHeader("Content-Type","application/json");
   if(req.url?.endsWith(":predict")){calls.push("embedding");res.end(JSON.stringify({predictions:[{embeddings:{values:[1,2,3],statistics:{truncated:false}}}]}));return;}
   const data=JSON.parse(body.contents[0].parts[0].text);
   const stage=data.events?"retrieve-storyteller":data.message?"retrieve-parser":data.narratives?"ingest-abstractor":"ingest-parser";
   calls.push(stage);
   const output=stage==="retrieve-parser"
     ? {subjects:[{ref:"bob",name:"Bob"}],narratives:[{ref:"n1",text:"Bob",subjectRefs:["bob"],intent:"find_event",time:{kind:"unspecified"}}],temporal:{kind:"history"}}
     : stage==="retrieve-storyteller"
       ? {story:"Bob 回滾了 FeatureHub。",eventRefs:[data.events[0].ref],wikiRefs:[]}
       : await model.json(stage,data,AbortSignal.timeout(2000));
   expect(body.generationConfig.responseJsonSchema.type).toBe("object");
   res.end(JSON.stringify({candidates:[{finishReason:"STOP",content:{parts:[{text:JSON.stringify(output)}]}}]}));
  }catch{res.writeHead(500);res.end();}
 });
 await new Promise<void>(resolve=>server.listen(0,"127.0.0.1",resolve));
 const port=(server.address() as {port:number}).port;
 const deps={token:async()=>"fixture-token",transport:((url:any,init:any)=>fetch(`http://127.0.0.1:${port}${new URL(String(url)).pathname}`,init)) as typeof fetch};
 try{
  const native=spawnSync(process.env.HERMES_PYTHON ?? resolve("../../.venv/bin/python"),["tests/fixtures/llm-native-session.py"],{input:JSON.stringify({user:`研究會議：${meeting}`}),encoding:"utf8",timeout:60000});
  expect(native.status,native.stderr).toBe(0);const completion=JSON.parse(native.stdout);expect(completion.nativeSessionId).toBeTruthy();
  const id=await new SessionIngestor(queue).enqueue({namespace:ns,threadId:"one",runId:"one",messageId:"m",user:completion.user,assistants:[{id:"reply",text:completion.text}],referenceTime:{instant:"2026-11-03T08:00:00.000Z",timezone:"Asia/Taipei"}});
  expect(id).toBeTruthy();await new WikiCompiler(queue,new RegistryLLM(config(),"graph_parser",deps),120000).processJob(ns,id!);
  expect(queue.status(ns,id!).state).toBe("completed");expect(await queue.graphSubjects(ns)).toHaveLength(7);
  const encoder=embeddingClient({registry:config(),role:"graph_embedding"},deps);
  const provider=new WikiGraphProvider(store,5000,{encoder});
  await provider.eventVectors!.update(ns,AbortSignal.timeout(5000));
  expect((await provider.eventVectors!.readiness(ns)).ready).toBeGreaterThan(0);
  const parser=new QueryParser(new RegistryLLM(config(),"graph_query",deps));const plan=await parser.parse("Bob",AbortSignal.timeout(5000));expect(plan.status).toBe("ok");
  const expander=new EventExpander(provider.facts,provider.retriever,parser,provider.eventVectors);
  const scope={...ns,threadId:"other",runId:"query"};
  const result=await expander.query(scope,"Bob",AbortSignal.timeout(5000));expect(result.status).toBe("ok");if(result.status!=="ok")throw Error("Missing net");
  expect(result.net.edges.length).toBeGreaterThan(0);expect(result.net.provenance.every(p=>!!p.ref)).toBe(true);
  const teller=new V4Storyteller(new RegistryLLM(config(),"graph_story",deps));expect((await teller.tell("Bob",result.net,AbortSignal.timeout(5000))).status).toBe("model");
  outage=true;expect((await parser.parse("Bob",AbortSignal.timeout(5000))).status).toBe("fallback");expect((await teller.tell("Bob",result.net,AbortSignal.timeout(5000))).status).toBe("deterministic_fallback");
  expect((await provider.facts.subjects(ns,"Bob")).length).toBeGreaterThan(0);
  expect(calls).toEqual(expect.arrayContaining(["ingest-parser","ingest-abstractor","retrieve-parser","retrieve-storyteller","embedding"]));
 }finally{store.close();server.closeAllConnections();await new Promise<void>(resolve=>server.close(()=>resolve()));rmSync(root,{recursive:true,force:true});}
},90000);
const live=process.env.AGUI_VERTEX_SMOKE_CONFIG;
test.skipIf(!live)("LIVE Vertex ADC smoke (explicit config file required; incurs model usage)",async()=>{
 const config=JSON.parse(readFileSync(live!,"utf8"));new ModelRegistry(config);
 const client=new RegistryLLM(config,"graph_query");expect(await client.json("retrieve-parser",{message:"Bob",rule:"Extract retrieval subjects; return subjects/narratives/temporal."},AbortSignal.timeout(30000))).toHaveProperty("subjects");
 const encoder=embeddingClient({registry:config,role:"graph_embedding"});expect((await encoder.embed(["快取回滾"],AbortSignal.timeout(30000)))[0]).toHaveLength(encoder.dimension);
},60000);
