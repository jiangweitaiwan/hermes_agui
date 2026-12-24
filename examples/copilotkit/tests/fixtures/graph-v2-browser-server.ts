import {SessionIngestor} from "../../server/graph/session-ingestor";
import {v6Fixture} from "./v6-contract";
/** Real Application/API/SQLite, with the explicitly mocked Part 1 fixture models; no Python Host needed for read-only browsing. */
import {createServer} from "node:http";
import {mkdtempSync,realpathSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {createCopilotNodeHandler} from "@copilotkit/runtime/v2/node";
import {createServer as createVite} from "vite";
import {createApplication} from "../../server/application";
import {WikiStore} from "../../server/graph/wiki-store";
import {WikiGraphProvider} from "../../server/graph/provider";
import {DocumentIngestor} from "../../server/graph/ingest-queue";
import {WikiCompiler} from "../../server/graph/compiler";
import {meeting,fixtureModel} from "./graph-v2/model";
const root=mkdtempSync(join(realpathSync(tmpdir()),"graph-v2-ui-")),store=new WikiStore(join(root,"wiki")),provider=new WikiGraphProvider(store,10000);
const ns={principal:"owner",projectId:"project",botId:"a",visibility:"bot_private" as const};
const app=createApplication({a:{agentUrl:"http://127.0.0.1:18765/agent",token:"fixture",memory:{key:"fixture-runtime-signing-key",principal:"owner",projectId:"project"}}},
 {graph:{provider,authorize:()=>true},evolution:{provider,compiler:fixtureModel(),pollMs:60000},evolutionTimer:false,management:{registryPath:join(root,"bots.sqlite"),hostUrl:"http://127.0.0.1:18765",hostToken:"fixture",
 users:[{ownerId:"owner",principal:"owner",projectId:"project",token:"owner-secret"}],templates:[{id:"native",name:"Native",harness:"hermes",model:"mock",provider:"mock",skills:[],toolsets:[]}]}});
await app.ready;
const queue=new DocumentIngestor(store);
{
 const id=new SessionIngestor(queue).enqueue({namespace:ns,threadId:"meeting",runId:"meeting",messageId:"meeting-user",user:meeting,assistants:[{id:"meeting-assistant",text:"已整理會議紀錄。"}],referenceTime:{instant:"2026-11-03T08:00:00.000Z",timezone:"Asia/Taipei"}})!;
 await new WikiCompiler(queue,fixtureModel(),120000).processJob(ns,id);
}
if(process.env.INGEST_INSPECTOR_TEST==="1"){
 // Model a historical review verdict with a candidate compatible with the current Parser contract.
 const {captureGeneration}=await import("../../server/llm/generation");
 const {ValidationError,result,issue}=await import("../../server/llm/validation/pipeline");
 const review=queue.enqueue(ns,{title:"Ambiguous.md",content:"Alice Alice",mime:"text/plain",idempotencyKey:"inspector-review"});
 await new WikiCompiler(queue,{async json(){
  const raw=v6Fixture({events:[],wikis:[{ref:"a",name:"Alice",type:"person",identity:"Alice",aliases:[],quote:"Alice",attributes:[],states:[]}],narratives:[]});
  await captureGeneration(JSON.stringify(raw),{provider:"fixture",model:"legacy-parser",durationMs:1});
  throw new ValidationError({...result("ingest-parser",[{...issue("ingest-parser","evidence","SEMANTIC_UNCERTAIN","needs_review"),path:"evidence[0]",details:{candidatePositions:[0,6],quote:"Alice"}}]),validatorVersion:"1"});
 }},120000).processJob(ns,review);
 const truncated=queue.enqueue(ns,{title:"Truncated.md",content:"Source",mime:"text/plain",idempotencyKey:"inspector-truncated"});
 await new WikiCompiler(queue,{async json(){await captureGeneration('{"wikis":[',{provider:"fixture",model:"fixture",finishReason:"length",requestedMaxTokens:8192,durationMs:10,usage:{inputTokens:100,outputTokens:8192,reasoningTokens:7200,visibleOutputTokens:992,totalTokens:8292}});return {};}},120000).processJob(ns,truncated);
 const warnings=queue.enqueue(ns,{title:"Warnings.md",content:"FeatureHub uses TTL",mime:"text/plain",idempotencyKey:"inspector-warnings"});
 await new WikiCompiler(queue,{async json(){
  const raw=v6Fixture({events:[],wikis:[{ref:"fh",name:"FeatureHub",type:"system",quote:"FeatureHub",attributes:[{kind:"design",text:"uses TTL",quote:"FeatureHub uses TTL"},{kind:"design",text:"unsupported",quote:"missing original quote"}],states:[]}],narratives:[]});
  await captureGeneration(JSON.stringify(raw),{provider:"fixture",model:"event-first-parser",durationMs:1});return raw;
 }},120000).processJob(ns,warnings);
 queue.enqueue(ns,{title:"Legacy.md",content:"Legacy",mime:"text/plain",idempotencyKey:"inspector-legacy"});
}
const vite=await createVite({server:{middlewareMode:true},appType:"spa"});
const handler=createCopilotNodeHandler(async req=>{
 const path=new URL(req.url).pathname;
 if(process.env.INGEST_INSPECTOR_TEST==="1" && path==="/api/testing/ingest/tick"){await app.evolution!.worker.runNext(ns);return Response.json({ok:true});}
 if(path.startsWith("/api/graph/"))return app.graphApi(req);
 if(path.startsWith("/api/copilotkit"))return app.runtime(req);
 return app.management!.api(req);
});
const server=createServer((req,res)=>{if(/^\/api\/(graph\/|testing\/|bots(?:[/?]|$)|bot-session(?:[/?]|$)|copilotkit(?:[/?]|$))/.test(req.url ?? ""))void handler(req,res);else vite.middlewares(req,res);});
server.listen(3039,"127.0.0.1");
process.once("SIGTERM",()=>{server.closeAllConnections();server.close();void app.close().then(()=>{store.close();rmSync(root,{recursive:true,force:true});return vite.close();}).then(()=>process.exit(0));});
