import {afterAll,beforeAll,expect,test,vi} from "vitest";
import {Pool} from "pg";
import {randomUUID} from "node:crypto";
import {execFileSync} from "node:child_process";
import {mkdtemp,rm} from "node:fs/promises";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {ControlStore} from "../../server/llm/control-store";
import {candidate,hash} from "../../server/llm/control-contract";
import {controlFixture} from "../fixtures/llm-control";
import {PostgresWikiStore} from "../../server/graph/postgres-wiki-store";
import {PostgresDocumentIngestor} from "../../server/graph/postgres-ingest-queue";
import {FilesystemGraphObjects} from "../../server/graph/objects";
import {embeddingClient} from "../../server/llm/client";
import {namespaceKey} from "../../server/graph/wiki-store";
import * as validation from "../../server/llm/openrouter-validation";
import * as credentials from "../../server/llm/credentials";

const source=process.env.AGUI_LLM_TEST_ADMIN_URL;
if(!source)throw new Error("Disposable PostgreSQL required: AGUI_LLM_TEST_ADMIN_URL");
const admin=new Pool({connectionString:source});
const db=`openrouter_p2_${randomUUID().replaceAll("-","")}`;
const url=new URL(source);url.pathname=`/${db}`;
const {llm,policy}=controlFixture();
for(const config of [llm,policy.approved]) config.models.find(m=>m.alias==="graph_embedding")!.dimension=2048;
const vector=JSON.stringify([1,...Array(2047).fill(0)]);
const provider={id:"openrouter",driver:"openai-compatible" as const,baseUrl:"https://openrouter.ai/api/v1",keyEnv:"UNUSED",capabilities:["chat" as const,"structured_output" as const,"embedding" as const]};
policy.approved.providers.push(provider);
const baseline={...llm,providers:[...llm.providers,provider]};
const store=new ControlStore(url.href,policy);
let wiki:PostgresWikiStore,queue:PostgresDocumentIngestor,root:string;
let secretVersion="versions/1";
const ns={principal:"test",projectId:"project",botId:"other-bot",visibility:"bot_private" as const};
beforeAll(async()=>{
 await admin.query(`CREATE DATABASE ${db}`);
 execFileSync(process.execPath,["--import","tsx","server/storage/migrate-cli.ts"],{env:{...process.env,AGUI_RUNTIME_DATABASE_URL:url.href}});
 await store.bootstrap(baseline,"test",true);
 root=await mkdtemp(join(tmpdir(),"embedding-p2-"));
 wiki=new PostgresWikiStore(url.href,new FilesystemGraphObjects(root));queue=new PostgresDocumentIngestor(wiki);queue.useReleases(store);
 // Only external capability probes and Secret Manager are mocked. All DB operations are real.
 vi.spyOn(validation,"validateOpenRouter").mockImplementation(async()=>secretVersion);
 vi.spyOn(credentials,"secretCredentials").mockReturnValue({read:async()=>({key:"synthetic",version:secretVersion}),write:async()=>{}});
});
afterAll(async()=>{vi.restoreAllMocks();await wiki?.close();await store.close();await admin.query(`DROP DATABASE ${db} WITH (FORCE)`);await admin.end();if(root)await rm(root,{recursive:true,force:true});});
test("real PostgreSQL fences pending/running work, concurrent retrieval, publication, stale writers and rollback",async()=>{
 const original=await store.active(),config=structuredClone(baseline);
 Object.assign(config.models.find(m=>m.alias==="graph_embedding")!,{provider:"openrouter",model:"openai/text-embedding-3-small"});
 await store.update(config,1,"test");const tested=await store.validate("test");
 const publish=()=>store.publish(1,2,tested.candidateHash,"test","embedding switch");
 secretVersion="versions/2";await expect(publish()).rejects.toThrow(/Credential changed/);secretVersion="versions/1";
 expect(await store.embeddingStatus()).toEqual({editable:true,reason:null});
 const job=await queue.enqueue(ns,{title:"raw session does not establish vectors",content:"synthetic",mime:"text/plain",idempotencyKey:randomUUID()});
 await expect(publish()).rejects.toThrow(/Graph jobs pending.*running/);
 const claim=await queue.claim(ns);expect(claim).toBeDefined();
 await expect(publish()).rejects.toThrow(/Graph jobs pending.*running/);
 await queue.cancel(ns,job);
 let enter!:()=>void,finish!:()=>void;
 const entered=new Promise<void>(r=>{enter=r;}),done=new Promise<void>(r=>{finish=r;});
 const running=store.graphExecution(original,async()=>{enter();await done;});await entered;
 expect((await store.embeddingStatus()).editable).toBe(false);
 await expect(publish()).rejects.toThrow(/Graph execution running/);
 finish();await running;
 const activated=await publish();expect(activated.generation).toBe(2);
 await expect(store.graphExecution(original,async()=>true)).rejects.toThrow(/Incompatible Graph/);
 await expect(queue.retry(ns,job)).rejects.toThrow(/Incompatible Graph job/);
 const key=namespaceKey(ns),encoder=embeddingClient({registry:config,role:"graph_embedding"});
 await wiki.pool.query(`INSERT INTO hermes_agui_runtime.graph_subjects(ns,subject_id,identity_key,wiki_page_id,section_key,data,canonical_name,subject_type,created_at,updated_at)
 VALUES($1,'s','identity','page','section','{}','Synthetic','concept','now','now')`,[key]);
 await wiki.pool.query(`INSERT INTO hermes_agui_runtime.graph_fact_edges(ns,edge_id,from_subject_id,to_subject_id,relation,fact_kind,state_slot_key,semantic_hash,data)
 VALUES($1,'e','s','s','related_to','state','slot',$2,'{}')`,[key,"a".repeat(64)]);
 const modelKey=JSON.stringify([encoder.fingerprint,"edge-narrative-v3"]);
 const insert=(model:string)=>wiki.pool.query(`INSERT INTO hermes_agui_runtime.graph_edge_embeddings VALUES($1,'e',$2,2048,$4,$3,'now')`,[key,model,"a".repeat(64),vector]);
 const writer=await wiki.pool.connect();
 try{
  await writer.query("BEGIN");
  await writer.query(`INSERT INTO hermes_agui_runtime.graph_edge_embeddings VALUES($1,'e',$2,2048,$4,$3,'now')`,[key,modelKey,"a".repeat(64),vector]);
  await expect(store.rollback(original.release_id,2,"test","concurrent ingest")).rejects.toThrow(/Graph execution running/);
  await writer.query("COMMIT");
 }finally{writer.release();}
 await expect(store.rollback(original.release_id,2,"test","unsafe rollback")).rejects.toThrow(/Graph vectors already exist/);
 expect((await store.active()).release_id).toBe(activated.release_id);
 // Test fixture cleanup only: production code never clears graph data.
 await wiki.pool.query("DELETE FROM hermes_agui_runtime.graph_edge_embeddings");
 const revision=randomUUID();
 await wiki.pool.query(`INSERT INTO hermes_agui_runtime.graph_revisions VALUES($1,'page',$2,'test-object','1',$3,1)`,[key,revision,"a".repeat(64)]);
 await wiki.pool.query(`INSERT INTO hermes_agui_runtime.graph_pages VALUES($1,'page',$2)`,[key,revision]);
 await wiki.pool.query(`INSERT INTO hermes_agui_runtime.graph_sections VALUES($1,'page',0,'synthetic','{}')`,[key]);
 await wiki.pool.query(`INSERT INTO hermes_agui_runtime.graph_embeddings VALUES($1,'page',0,$2,$3,$4)`,[key,revision,JSON.stringify([encoder.fingerprint,"wiki-sections-v1"]),vector]);
 await expect(store.rollback(original.release_id,2,"test","wiki vectors block rollback")).rejects.toThrow(/Graph vectors already exist/);
 await wiki.pool.query("DELETE FROM hermes_agui_runtime.graph_embeddings");
 await store.rollback(original.release_id,2,"test","empty rollback");
 await expect(insert(modelKey)).rejects.toThrow(/Incompatible Graph vector/);
 expect((await store.active()).release_id).toBe(original.release_id);
 expect(hash(candidate(baseline,policy))).toBe(original.release_fingerprint);
});
