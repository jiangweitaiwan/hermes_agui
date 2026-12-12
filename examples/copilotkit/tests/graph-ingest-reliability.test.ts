import { afterEach,expect,test } from "vitest";
import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { WikiStore } from "../server/graph/wiki-store";
import { PostgresWikiStore } from "../server/graph/postgres-wiki-store";
import { FilesystemGraphObjects } from "../server/graph/objects";
import { DocumentIngestor } from "../server/graph/ingest-queue";
import { PostgresDocumentIngestor } from "../server/graph/postgres-ingest-queue";
import { WikiCompiler } from "../server/graph/compiler";
import { RegistryLLM } from "../server/llm/client";
import { RegistryConfig,ModelRegistry } from "../server/llm/config";
import { ingestAction } from "../server/graph/ingest-actions";
import { MemoryEvolution } from "../server/graph/evolution";
import { WikiGraphProvider } from "../server/graph/provider";
import { ProviderError } from "../server/llm/providers/http";
import { fixtureModel,profile,meeting } from "./fixtures/graph-v2/model";
import { validateParserCandidate } from "../server/graph/parser";
import { withStageArtifacts,ingestStage } from "../server/graph/stage-runtime";
import { reserveGeneration,captureGeneration,CANDIDATE_BYTES } from "../server/llm/generation";
import {ValidationError,result,issue} from "../server/llm/validation/pipeline";
const url=process.env.HERMES_AGUI_TEST_RUNTIME_DATABASE_URL;
const cleanup:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close();});
async function fixture(pg=false,model:any=fixtureModel(),databaseUrl=url) {
 const root=mkdtempSync(join(tmpdir(),"ingest-reliability-")),store=pg?new PostgresWikiStore(databaseUrl!,new FilesystemGraphObjects(root)):new WikiStore(root);
 const provider=new WikiGraphProvider(store),evolution=new MemoryEvolution({provider,compiler:model,graphCompilerVersion:"v2"},()=>true,()=>true);
 const queue=evolution.queue,ns={principal:randomUUID(),projectId:"test",botId:"a",visibility:"bot_private" as const};
 if(queue instanceof PostgresDocumentIngestor)await queue.ready();
 const add=(content:string,title:string=randomUUID())=>queue.enqueue(ns,{title,content,mime:"text/plain",idempotencyKey:randomUUID()});
 cleanup.push(async()=>{await evolution.close();await store.close();rmSync(root,{recursive:true,force:true});});
 return {queue,ns,add,evolution,store};
}
const repeated={subjects:[{ref:"a",name:"Alice",type:"person",identity:"Alice",aliases:[],quote:"Alice"}],narratives:[],stableAttributes:[]};
// Simulate the historical validator verdict while retaining its complete provider output.
async function legacyReview(){
 await captureGeneration(JSON.stringify(repeated),{provider:"fixture",model:"legacy-parser",durationMs:1});
 throw new ValidationError({...result("v2-parser",[{...issue("v2-parser","evidence","SEMANTIC_UNCERTAIN","needs_review"),path:"subjects[0].evidence",details:{candidatePositions:[0,6]}}]),validatorVersion:"1"});
}
const empty={subjects:[],narratives:[],stableAttributes:[]};
function registry(retries=2,reasoning?:unknown) {
 return {version:1,providers:[{id:"openrouter",driver:"openai-compatible",baseUrl:"https://openrouter.ai/api/v1",keyEnv:"FIXTURE_KEY",capabilities:["structured_output"]}],models:["graph_parser","graph_matcher","graph_relations"].map(alias=>({alias,provider:"openrouter",model:"vendor/model",timeoutMs:3000,retries,maxTokens:32768,fallback:[],...(reasoning?{reasoning}:{})}))};
}
for(const pg of [false,true]){
 const run=pg?test.skipIf(!url):test;
 const label=pg?"PG":"SQLite";
 run(`${label}: review retains raw/issues, no automatic claim; corrected candidate resumes without Parser`,async()=>{
  let parserCalls=0;
  const model={async json(stage:string){if(stage==="v2-parser"){parserCalls++;return legacyReview();}return {decisions:[{ref:"a",action:"create"}]};}};
  const f=await fixture(pg,model),id=await f.add("Alice Alice");
  await f.evolution.worker.processJob(f.ns,id);
  expect((await f.queue.status(f.ns,id)).state).toBe("needs_review");
  expect(await f.queue.claim(f.ns)).toBeUndefined();
  const {claimInspection}=await import("../server/graph/ingest-inspector-store");
  await claimInspection(f.queue,f.ns,id,1);
  expect((await f.queue.status(f.ns,id)).state).toBe("needs_review");
  if(f.queue instanceof PostgresDocumentIngestor)await f.queue.store.pool.query("UPDATE hermes_agui_runtime.graph_jobs SET lease=clock_timestamp()-interval '1 second' WHERE id=$1",[id]);
  else f.queue.store.db.prepare("UPDATE ingest_jobs SET lease=0 WHERE id=?").run(id);
  expect(await f.queue.claim(f.ns)).toBeUndefined();
  let artifacts=await f.queue.artifacts.list(id);const original=artifacts.find(a=>a.stage==="parser")!;
  expect(original.rawOutput).toContain('"Alice"');expect(original.validation?.issues[0]).toMatchObject({code:"SEMANTIC_UNCERTAIN",path:"subjects[0].evidence",details:{candidatePositions:[0,6]}});
  await expect(ingestAction(f.evolution,f.ns,id,"resume",{expectedSourceVersion:1},"owner")).rejects.toThrow("Revalidate");
  expect((await f.queue.status(f.ns,id)).state).toBe("needs_review");
  await expect(ingestAction(f.evolution,f.ns,id,"revalidate",{expectedSourceVersion:1,artifactId:original.id,corrections:[{path:"subjects[0].evidence",startOffset:1,endOffset:6}]},"owner")).rejects.toThrow("Evidence");
  expect((await f.queue.artifacts.get(id,original.id))?.status).toBe("needs_review");
  await ingestAction(f.evolution,f.ns,id,"revalidate",{expectedSourceVersion:1,artifactId:original.id,corrections:[{path:"subjects[0].evidence",startOffset:6,endOffset:11}]},"owner");
  expect(parserCalls).toBe(1);
  artifacts=await f.queue.artifacts.list(id);const corrected=artifacts.filter(a=>a.stage==="parser").at(-1)!;
  expect(corrected.status).toBe("accepted");expect(corrected.operation).toMatchObject({actor:"owner",originalArtifactId:original.id});
  await f.evolution.worker.processJob(f.ns,id);
  expect((await f.queue.status(f.ns,id)).state).toBe("completed");expect(parserCalls).toBe(1);
  expect((await f.queue.artifacts.get(id,original.id))?.rawOutput).toBe(original.rawOutput);
  expect((await f.queue.artifacts.get(id,corrected.id))?.reused).toBe(true);
 });
 run(`${label}: truncation and invalid JSON persist raw metadata, fail once; regeneration preserves history`,async()=>{
  let calls=0;const raw='{"subjects":[';
  const model=new RegistryLLM(registry(),"graph_parser",{credential:async()=>"fixture",transport:async()=>{calls++;return Response.json({choices:[{finish_reason:"length",message:{content:raw}}],usage:{prompt_tokens:100,completion_tokens:8192,completion_tokens_details:{reasoning_tokens:7200},total_tokens:8292}});}});
  const f=await fixture(pg,model),id=await f.add("Source");await f.evolution.worker.processJob(f.ns,id);
  expect((await f.queue.status(f.ns,id)).state).toBe("failed");expect(calls).toBe(1);
  const original=(await f.queue.artifacts.list(id)).find(a=>a.stage==="parser")!;
  expect(original).toMatchObject({rawOutput:raw,errorCode:"OUTPUT_TRUNCATED",metadata:{finishReason:"length",usage:{reasoningTokens:7200,visibleOutputTokens:992}}});
  expect(await f.queue.claim(f.ns)).toBeUndefined();
  await ingestAction(f.evolution,f.ns,id,"regenerate",{expectedSourceVersion:1,stage:"parser",artifactId:original.id},"owner");
  await f.evolution.worker.processJob(f.ns,id);expect(calls).toBe(2);
  const history=(await f.queue.artifacts.list(id)).filter(a=>a.stage==="parser");expect(history).toHaveLength(2);expect(history[0].rawOutput).toBe(raw);expect(history[0].status).toBe("superseded");
 });
 run(`${label}: relation failure resumes compatible Parser checkpoint; duplicate dispatch cannot republish`,async()=>{
  const base=fixtureModel();let fail=false,parserCalls=0;
  const model={async json(stage:string,data:unknown,signal:AbortSignal){if(stage==="v2-parser")parserCalls++;if(stage==="v2-relations"&&fail)throw new ProviderError("http",401);return base.json(stage,data,signal);}};
  const f=await fixture(pg,model),seed=await f.add(profile);await f.evolution.worker.processJob(f.ns,seed);
  const id=await f.add(meeting);fail=true;await f.evolution.worker.processJob(f.ns,id);
  expect((await f.queue.status(f.ns,id)).state).toBe("failed");const before=parserCalls;
  fail=false;await ingestAction(f.evolution,f.ns,id,"resume",{expectedSourceVersion:1},"owner");await f.evolution.worker.processJob(f.ns,id);
  expect(parserCalls).toBe(before);expect((await f.queue.status(f.ns,id)).state).toBe("completed");
  expect((await f.queue.artifacts.list(id)).find(a=>a.stage==="parser")?.reused).toBe(true);
  const subjects=await f.queue.graphSubjects(f.ns);await f.evolution.worker.processJob(f.ns,id);expect(await f.queue.graphSubjects(f.ns)).toEqual(subjects);
  if(f.queue instanceof PostgresDocumentIngestor){const row=(await f.queue.store.pool.query("SELECT publication FROM hermes_agui_runtime.graph_jobs WHERE id=$1",[id])).rows[0];expect(row.publication.status).toBe("published");expect((await f.queue.artifacts.list(id)).filter(a=>a.stage==="publication")).toHaveLength(1);}
 });
 run(`${label}: persisted call budget survives worker replacement and stale leases cannot update artifacts`,async()=>{
  const f=await fixture(pg),id=await f.add("source"),job=(await f.queue.claim(f.ns))!,source=await f.queue.source(job);
  let artifactStore=f.queue.artifacts;
  const run=()=>withStageArtifacts(artifactStore,job,"fixed",()=>ingestStage("parser",source,{},async()=>{await reserveGeneration();throw new Error("worker interrupted");}));
  for(let i=0;i<3;i++)await expect(run()).rejects.toThrow("worker interrupted");
  artifactStore=f.queue instanceof PostgresDocumentIngestor?new (await import("../server/graph/postgres-stage-artifact-store")).PostgresStageArtifactStore(f.queue.store.pool):new (await import("../server/graph/sqlite-stage-artifact-store")).SqliteStageArtifactStore(f.queue.store);
  await expect(run()).rejects.toThrow("CALL_BUDGET_EXHAUSTED");
  const a=(await f.queue.artifacts.list(id)).at(-1)!;
  await f.queue.cancel(f.ns,id);await expect(f.queue.artifacts.update(job,{...a,status:"accepted"})).rejects.toThrow("lease");
 });
 run(`${label}: source replacement/revoke blocks stale Resume and Revalidate`,async()=>{
  const f=await fixture(pg,{async json(){return legacyReview();}}),id=await f.add("Alice Alice");await f.evolution.worker.processJob(f.ns,id);
  const job=await f.queue.status(f.ns,id);await f.queue.enqueue(f.ns,{sourceId:job.source,title:"new",content:"Alice changed",mime:"text/plain",idempotencyKey:randomUUID()});
  await expect(ingestAction(f.evolution,f.ns,id,"resume",{expectedSourceVersion:1},"owner")).rejects.toThrow(/Source changed|Job changed/);
  await f.queue.revoke(f.ns,job.source);await expect(ingestAction(f.evolution,f.ns,id,"resume",{expectedSourceVersion:1},"owner")).rejects.toThrow();
 });
}
test("provider 429 retries at most three times, 401/invalid JSON never retry; missing usage stays unknown",async()=>{
 for(const status of [429,401,200]){
  let calls=0;const client=new RegistryLLM(registry(),"graph_parser",{credential:async()=>"fixture",transport:async()=>{calls++;return status===200?Response.json({choices:[{finish_reason:"stop",message:{content:"{"}}]}):new Response(null,{status});}});
  const f=await fixture(false,client),id=await f.add("Source");await f.evolution.worker.processJob(f.ns,id);
  expect(calls).toBe(status===429?3:1);expect((await f.queue.status(f.ns,id)).state).toBe("failed");
  const last=(await f.queue.artifacts.list(id)).at(-1)!;expect(last.metadata?.usage?.inputTokens).toBeUndefined();if(status===200)expect(last.rawOutput).toBe("{");
 }
});
test("candidate size is measured in UTF-8 bytes and oversized output cannot become a checkpoint",async()=>{
 const f=await fixture(),id=await f.add("s"),job=(await f.queue.claim(f.ns))!,source=await f.queue.source(job);
 await expect(withStageArtifacts(f.queue.artifacts,job,"fixed",()=>ingestStage("parser",source,{},()=>captureGeneration("漢".repeat(CANDIDATE_BYTES),{provider:"mock",model:"mock",durationMs:1})))).rejects.toThrow("OUTPUT_SIZE_LIMIT_EXCEEDED");
 const a=(await f.queue.artifacts.list(id)).at(-1)!;expect(Buffer.byteLength(a.rawOutput!)).toBeLessThanOrEqual(CANDIDATE_BYTES+2);expect(a.status).toBe("failed");expect(a.checkpoint).toBeUndefined();
});
test("token/reasoning contract accepts 32768/65536, rejects unsupported mappings and shared budget overflow",()=>{
 for(const tokens of [32768,65536]){const config=registry(0,{effort:"low"});config.models[0].maxTokens=tokens;expect(new ModelRegistry(config).model("graph_parser").maxTokens).toBe(tokens);}
 expect(()=>new ModelRegistry(registry(0,{maxTokens:32768}))).toThrow("budget");expect(()=>RegistryConfig.parse(registry(0,{effort:"low",maxTokens:100}))).toThrow();
 const config=registry(0,{effort:"low"});config.providers[0].id="custom";config.models.forEach(m=>m.provider="custom");expect(()=>new ModelRegistry(config)).toThrow("unsupported");
 const vertex={...registry(0,{maxTokens:0}),providers:[{id:"google",driver:"vertex",project:"hermes-test",location:"us-central1",auth:"adc",capabilities:["structured_output"]}]};
 vertex.models.forEach(m=>{m.provider="google";m.model="gemini-2.5-pro";});expect(()=>new ModelRegistry(vertex)).toThrow("cannot disable");
});
test("revalidation accepts repeated and normalized identity but rejects invalid corrections",async()=>{
 const source={id:randomUUID(),ns:"n",version:1,hash:"h",title:"t",content:"Alice Alice",deleted:0};
 expect((await validateParserCandidate(repeated,source)).subjects[0].position).toBe(0);
 expect((await validateParserCandidate({...repeated,subjects:[{...repeated.subjects[0],name:"Normalized"}]},source,{"subjects[0].evidence":6})).subjects[0].position).toBe(6);
 await expect(validateParserCandidate(repeated,source,{"subjects[0].evidence":1})).rejects.toThrow("SPAN_INVALID");
});
test.skipIf(!url)("PG: embedding retry only fills missing vectors after publication and never calls compiler again",async()=>{
 const {EdgeVectorIndex,edgeEmbeddingText}=await import("../server/graph/edge-embedding"),{namespaceKey,digest}=await import("../server/graph/wiki-store");
 let compilerCalls=0,fail=true;const batches:number[]=[];const base=fixtureModel();
 const f=await fixture(true,{async json(stage:string,data:unknown,signal:AbortSignal){compilerCalls++;return base.json(stage,data,signal);}}),id=await f.add(meeting);
 await f.evolution.worker.processJob(f.ns,id);const before=compilerCalls;
 const index=new EdgeVectorIndex(f.evolution.options.provider.facts,{model:"mock-2048",dimension:2048,version:"1",async embed(texts){batches.push(texts.length);if(fail)throw new Error("outage");return texts.map(()=>Array(2048).fill(0.1));}});
 Object.defineProperty(f.evolution.options.provider,"edgeVectors",{value:index});
 const queue=f.queue as PostgresDocumentIngestor;
 const rows=(await queue.store.pool.query("SELECT edge_id,data FROM hermes_agui_runtime.graph_fact_edges WHERE ns=$1 ORDER BY edge_id LIMIT 2",[namespaceKey(f.ns)])).rows;
 for(const row of rows)await queue.store.pool.query("INSERT INTO hermes_agui_runtime.graph_edge_embeddings(ns,edge_id,model,dimension,vector,content_hash,indexed_at) VALUES($1,$2,$3,2048,$4,$5,clock_timestamp())",[namespaceKey(f.ns),row.edge_id,index.key,JSON.stringify(Array(2048).fill(0.1)),digest(edgeEmbeddingText(row.data))]);
 await f.evolution.retryEmbedding(f.ns,id);expect((await queue.store.pool.query("SELECT embedding_status FROM hermes_agui_runtime.graph_jobs WHERE id=$1",[id])).rows[0].embedding_status).toBe("failed");
 fail=false;await f.evolution.processJob(id);
 expect(batches).toEqual([3,3]);expect(compilerCalls).toBe(before);
 expect((await queue.store.pool.query("SELECT embedding_status FROM hermes_agui_runtime.graph_jobs WHERE id=$1",[id])).rows[0].embedding_status).toBe("completed");
 expect((await queue.artifacts.list(id)).filter(a=>a.stage==="embedding").map(a=>a.status)).toEqual(["failed","accepted"]);
 expect((await queue.artifacts.list(id)).filter(a=>a.stage==="publication")).toHaveLength(1);
 await queue.store.pool.query("UPDATE hermes_agui_runtime.graph_edge_embeddings SET content_hash=repeat('0',64) WHERE ns=$1 AND edge_id=$2 AND model=$3",[namespaceKey(f.ns),rows[0].edge_id,index.key]);
 await f.evolution.retryEmbedding(f.ns,id);expect(batches).toEqual([3,3,1]);expect(compilerCalls).toBe(before);
});
test("checkpoint compatibility invalidates graph-dependent matcher and changed upstream without reusing unsafe data",async()=>{
 const f=await fixture(),id=await f.add("source"),job=(await f.queue.claim(f.ns))!,source=await f.queue.source(job);let parser=0,matcher=0;
 const execute=(revision:string,input=source)=>withStageArtifacts(f.queue.artifacts,job,"config",async()=>{
  await ingestStage("parser",input,{},async()=>({calls:++parser}));
  return ingestStage("subject_matcher",input,{graphRevision:revision},async()=>({calls:++matcher}));
 });
 await execute("r1");await execute("r1");expect([parser,matcher]).toEqual([1,1]);
 await execute("r2");expect([parser,matcher]).toEqual([1,2]);
 await execute("r2",{...source,hash:"changed",version:2});expect([parser,matcher]).toEqual([2,3]);
});
test.skipIf(!url)("PG: retention keeps review candidates and recoverable checkpoints while pruning expired terminal raw",async()=>{
 const {pruneIngestArtifacts}=await import("../server/graph/artifact-maintenance");
 const f=await fixture(true,{async json(){return legacyReview();}}),review=await f.add("Alice Alice");await f.evolution.worker.processJob(f.ns,review);
 const queue=f.queue as PostgresDocumentIngestor;
 await queue.store.pool.query("UPDATE hermes_agui_runtime.graph_ingest_stage_artifacts SET created_at=clock_timestamp()-interval '31 days' WHERE job_id=$1",[review]);
 await pruneIngestArtifacts(queue.store.pool);expect((await queue.artifacts.list(review)).find(a=>a.stage==="parser")?.rawOutput).toBeTruthy();
 const job=await queue.status(f.ns,review),claimed=await import("../server/graph/ingest-inspector-store");
 const lease=await claimed.claimInspection(queue,f.ns,review,1);
 const candidate=(await queue.artifacts.list(review)).find(a=>a.stage==="parser")!;candidate.status="failed";await queue.artifacts.update(lease,candidate);await claimed.finishInspection(queue,lease,"failed");
 await pruneIngestArtifacts(queue.store.pool);expect((await queue.artifacts.get(review,candidate.id))?.rawOutput).toBeNull();
 expect(job.version).toBe(1);
});
test.skipIf(!url)("PG: only explicit leased Regenerate can pin a new active release; old attempts retain original release",async()=>{
 const {Pool}=await import("pg"),{execFileSync}=await import("node:child_process"),{ControlStore}=await import("../server/llm/control-store"),{controlFixture}=await import("./fixtures/llm-control");
 const admin=new Pool({connectionString:url,max:1}),database=`ingest_pin_${randomUUID().replaceAll("-","")}`;
 const target=new URL(url!);target.pathname=`/${database}`;
 await admin.query(`CREATE DATABASE ${database}`);
 const {llm,policy}=controlFixture();llm.models.find(m=>m.alias==="graph_embedding")!.dimension=2048;policy.approved.models.find(m=>m.alias==="graph_embedding")!.dimension=2048;
 const control=new ControlStore(target.href,policy);
 cleanup.push(async()=>{await control.close();await admin.query(`DROP DATABASE ${database} WITH (FORCE)`);await admin.end();});
 execFileSync(process.execPath,["--import","tsx","server/storage/migrate-cli.ts"],{env:{...process.env,AGUI_RUNTIME_DATABASE_URL:target.href},stdio:"pipe"});
 await control.bootstrap(llm,"operator",true);
 const f=await fixture(true,{async json(){return legacyReview();}},target.href),queue=f.queue as PostgresDocumentIngestor;
 queue.useReleases(control);const id=await f.add("Alice Alice");await f.evolution.worker.processJob(f.ns,id);
 const old=(await queue.artifacts.list(id)).find(a=>a.stage==="parser")!;expect(old.releaseId).toBe("release-001");
 const draft=await control.draft();draft.config.models.find(m=>m.alias==="graph_parser")!.maxTokens=32768;
 await control.update(draft.config,draft.revision,"operator");const validation=await control.validate("operator");
 await control.publish(validation.generation,validation.revision,validation.candidateHash,"operator","Increase parser budget");
 const active=await control.active();
 await expect(queue.store.pool.query("UPDATE hermes_agui_runtime.graph_jobs SET llm_release_id=$2 WHERE id=$1",[id,active.release_id])).rejects.toThrow("immutable job release pin");
 await ingestAction(f.evolution,f.ns,id,"regenerate",{expectedSourceVersion:1,stage:"parser",artifactId:old.id},"operator");
 expect((await queue.store.pool.query("SELECT llm_release_id FROM hermes_agui_runtime.graph_jobs WHERE id=$1",[id])).rows[0].llm_release_id).toBe(active.release_id);
 await f.evolution.worker.processJob(f.ns,id);
 const attempts=(await queue.artifacts.list(id)).filter(a=>a.stage==="parser");expect(attempts.map(a=>a.releaseId)).toEqual(["release-001",active.release_id]);expect(attempts[0].rawOutput).toBe(old.rawOutput);
 const {embeddingClient}=await import("../server/llm/client"),{VectorIndex}=await import("../server/graph/embedding");
 const managedEncoder=embeddingClient({registry:llm,role:"graph_embedding",managed:true},{token:async()=>"fixture-token"});
 const provider=new WikiGraphProvider(f.store,2000,{vectors:new VectorIndex(f.store,managedEncoder)});
 const embeddingEvolution=new MemoryEvolution({provider,compiler:{async json(){return empty;}},graphCompilerVersion:"v2"},()=>true,()=>true);
 cleanup.push(()=>embeddingEvolution.close());(embeddingEvolution.queue as PostgresDocumentIngestor).useReleases(control);
 const completed=await embeddingEvolution.queue.enqueue(f.ns,{title:"empty",content:"Empty source",mime:"text/plain",idempotencyKey:randomUUID()});
 await embeddingEvolution.worker.processJob(f.ns,completed);expect(await embeddingEvolution.embeddingKey()).toContain("gemini-embedding-001");
 await embeddingEvolution.retryEmbedding(f.ns,completed);
 expect((await embeddingEvolution.queue.artifacts.list(completed)).filter(a=>a.stage==="embedding").at(-1)).toMatchObject({status:"accepted",releaseId:active.release_id});
},30000);
test("Legacy raw Revalidate without corrections creates accepted candidate without a Parser call",async()=>{
 let calls=0;const f=await fixture(false,{async json(){calls++;return legacyReview();}}),id=await f.add("Alice Alice");await f.evolution.worker.processJob(f.ns,id);
 const first=(await f.queue.artifacts.list(id)).at(-1)!;
 await ingestAction(f.evolution,f.ns,id,"revalidate",{expectedSourceVersion:1,artifactId:first.id},"owner");
 expect(calls).toBe(1);expect((await f.queue.status(f.ns,id)).state).toBe("pending");
 const attempts=(await f.queue.artifacts.list(id)).filter(a=>a.stage==="parser");expect(attempts.map(a=>a.status)).toEqual(["superseded","accepted"]);
 expect((attempts[1].normalizedOutput as any).subjects[0].position).toBe(0);
});
for(const pg of [false,true])test.skipIf(pg&&!url)(`${pg?"PG":"SQLite"}: failed Publication is inspectable and Resume retains upstream checkpoints`,async()=>{
 let parser=0;const base=fixtureModel(),f=await fixture(pg,{async json(stage:string,data:unknown,signal:AbortSignal){if(stage==="v2-parser")parser++;return base.json(stage,data,signal);}}),id=await f.add(profile);
 const publish=f.queue.publish.bind(f.queue);f.queue.publish=async()=>{throw new Error("transaction rejected");};
 await f.evolution.worker.processJob(f.ns,id);expect((await f.queue.status(f.ns,id)).state).toBe("failed");expect(await f.queue.graphSubjects(f.ns)).toEqual([]);
 expect((await f.queue.artifacts.list(id)).filter(a=>a.stage==="publication").map(a=>a.status)).toEqual(["failed"]);
 f.queue.publish=publish;await ingestAction(f.evolution,f.ns,id,"resume",{expectedSourceVersion:1},"owner");await f.evolution.worker.processJob(f.ns,id);
 expect(parser).toBe(1);expect((await f.queue.status(f.ns,id)).state).toBe("completed");expect((await f.queue.artifacts.list(id)).filter(a=>a.stage==="publication").map(a=>a.status)).toEqual(["failed","accepted"]);
},30000);
for(const pg of [false,true])test.skipIf(pg&&!url)(`${pg?"PG":"SQLite"}: job list filters Session thread IDs and source types without returning candidates`,async()=>{
 const {listIngestJobs}=await import("../server/graph/ingest-inspector-store");
 const f=await fixture(pg);await f.add("Document source","Guide.md");
 const id=await f.queue.enqueue(f.ns,{title:"Session source",content:"Session evidence",mime:"text/plain",idempotencyKey:randomUUID()},{provenance:{botId:f.ns.botId,threadId:"thread-search-42",runId:"run"},classification:"user-stated"});
 const rows=await listIngestJobs(f.queue,f.ns,{after:"",limit:25,status:"pending",sourceType:"session",q:"search-42"});
 expect(rows).toHaveLength(1);expect(rows[0]).toMatchObject({id,threadId:"thread-search-42",sourceType:"session"});expect(JSON.stringify(rows)).not.toContain("Session evidence");
});

test("version 1 checkpoints invalidate parser, matcher and relations together",async()=>{
 const {canonical}=await import("../server/llm/config"),{digest}=await import("../server/graph/wiki-store"),{systemPrompt}=await import("../server/llm/prompts/registry");
 const f=await fixture(),id=await f.add("source"),job=(await f.queue.claim(f.ns))!,source=await f.queue.source(job);
 const oldParser=await f.queue.artifacts.start(job,{stage:"parser",sourceHash:source.hash,sourceVersion:source.version,upstreamArtifactIds:[],validatorVersion:"1",
  identity:digest(canonical({stage:"parser",sourceHash:source.hash,sourceVersion:source.version,input:{},upstream:[],configHash:"config",promptHash:digest(systemPrompt("v2-parser")),schema:"1",validator:"1",ns:job.ns}))});
 oldParser.status="accepted";oldParser.checkpoint={legacy:true};await f.queue.artifacts.update(job,oldParser);
 for(const stage of ["subject_matcher","relation_abstractor"] as const){
  const a=await f.queue.artifacts.start(job,{stage,identity:"legacy-policy",sourceHash:source.hash,sourceVersion:source.version,upstreamArtifactIds:[oldParser.id],validatorVersion:"1"});
  a.status="accepted";a.checkpoint={legacy:true};await f.queue.artifacts.update(job,a);
 }
 const calls:string[]=[];
 const execute=()=>withStageArtifacts(f.queue.artifacts,job,"config",async()=>{
  for(const stage of ["parser","subject_matcher","relation_abstractor"] as const)await ingestStage(stage,source,{},async()=>{calls.push(stage);return {current:true};});
 });
 await execute();await execute();expect(calls).toEqual(["parser","subject_matcher","relation_abstractor"]);
 const artifacts=await f.queue.artifacts.list(id);
 expect(artifacts.filter(a=>a.validatorVersion==="2")).toHaveLength(3);
 expect(artifacts.filter(a=>a.stage==="subject_matcher").at(-1)?.metadata).toBeUndefined();
 expect((await f.queue.artifacts.get(id,oldParser.id))?.checkpoint).toEqual({legacy:true});
});

for(const raw of [null,"{",JSON.stringify({subjects:[]})])test(`legacy raw ${raw}: Revalidate schedules Parser when raw is unavailable or schema-invalid`,async()=>{
 const f=await fixture(false,{async json(){return legacyReview();}}),id=await f.add("Alice Alice");
 await f.evolution.worker.processJob(f.ns,id);
 const old=(await f.queue.artifacts.list(id)).find(a=>a.stage==="parser")!;
 const {claimInspection,finishInspection}=await import("../server/graph/ingest-inspector-store");
 const lease=await claimInspection(f.queue,f.ns,id,1);old.rawOutput=raw;await f.queue.artifacts.update(lease,old);await finishInspection(f.queue,lease,"needs_review");
 await ingestAction(f.evolution,f.ns,id,"revalidate",{expectedSourceVersion:1,artifactId:old.id},"owner");
 expect((await f.queue.status(f.ns,id)).state).toBe("pending");
 expect((await f.queue.artifacts.get(id,old.id))?.status).toBe("superseded");
 let calls=0;const {WikiCompiler}=await import("../server/graph/compiler");
 await new WikiCompiler(f.queue,{async json(){calls++;return repeated;}},120000,"v2").processJob(f.ns,id);
 expect(calls).toBe(1);expect((await f.queue.status(f.ns,id)).state).toBe("completed");
});
