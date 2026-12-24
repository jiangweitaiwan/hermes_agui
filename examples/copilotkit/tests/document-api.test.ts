import { PostgresWikiStore } from "../server/graph/postgres-wiki-store";
import { PostgresDocumentIngestor } from "../server/graph/postgres-ingest-queue";
import { FilesystemGraphObjects } from "../server/graph/objects";
import { bindTaskDispatch } from "../server/graph/task-dispatch";
import { afterEach, expect, test, vi } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { execFileSync } from "node:child_process";
import { createApplication } from "../server/application";
import { WikiStore } from "../server/graph/wiki-store";
import { WikiGraphProvider } from "../server/graph/provider";
import type { Namespace } from "../server/graph/types";
const cleanup: (()=>Promise<void>)[]=[];
afterEach(async()=>{for(const fn of cleanup.splice(0).reverse()) await fn();});
const ns:Namespace={principal:"owner",projectId:"project",botId:"a",visibility:"bot_private"};
const database=process.env.HERMES_AGUI_TEST_RUNTIME_DATABASE_URL;
async function fixture(postgres=false) {
  const root=mkdtempSync(join(tmpdir(),"document-api-"));
  let target=database;
  if(postgres) {
    const admin=new Pool({connectionString:database!,max:1});
    const name=`documents_${randomUUID().replaceAll("-","")}`;
    await admin.query(`CREATE DATABASE ${name} ENCODING 'UTF8' TEMPLATE template0`);
    const url=new URL(database!);url.pathname=`/${name}`;target=url.href;
    cleanup.push(async()=>{await admin.query(`DROP DATABASE ${name} WITH (FORCE)`);await admin.end();});
    execFileSync(process.execPath,["--import","tsx","server/storage/migrate-cli.ts"],{
      env:{...process.env,AGUI_RUNTIME_DATABASE_URL:target},stdio:"pipe"});
  }
  const store=postgres ? new PostgresWikiStore(target!,new FilesystemGraphObjects(join(root,"objects"))) : new WikiStore(join(root,"wiki"));
  const provider=new WikiGraphProvider(store);
  const app=createApplication(Object.fromEntries(["a","b"].map(id=>[id,{agentUrl:"http://localhost/agent",token:"secret",memory:{key:"key",principal:"owner",projectId:"project"}}])),{
    graph:{provider,authorize:()=>true},evolutionTimer:false,...(postgres?{graphCompletionToken:"fixture-completion-secret-0123456789"}:{}),
    evolution:{provider,compiler:{async json(){throw new Error("Not used");}}},
    management:{...(postgres?{postgres:{url:target!,credentialSeed:"93".repeat(32)}}:{}),registryPath:join(root,"bots.sqlite"),hostUrl:"http://localhost",hostToken:"secret",users:[{ownerId:"owner",principal:"owner",projectId:"project",token:"token"}],templates:[]},
  });
  await app.ready;
  cleanup.push(async()=>{await app.close();await store.close();rmSync(root,{recursive:true,force:true});});
  const call=(path="a/documents",method="GET",value?:unknown,token="token",headers:Record<string,string>={})=>app.graphApi(new Request(`http://localhost/api/graph/${path}`,{method,headers:{Authorization:`Bearer ${token}`,"Content-Type":"application/json",...headers},body:value===undefined?undefined:JSON.stringify(value)}));
  const input=(extra={})=>({title:"Guide.md",mime:"text/markdown",content:"Database source knowledge",visibility:"bot_private",idempotencyKey:randomUUID(),...extra});
  const upload=async(extra={},bot="a")=>{const response=await call(`${bot}/documents`,"POST",input(extra));expect(response.status).toBe(202);return response.json();};
  return {app,store,queue:app.evolution!.queue,call,input,upload};
}
test("document upload validates text, MIME, size, extension, server-owned scope and request bounds",async()=>{
  const f=await fixture();
  for(const extra of [{content:"api_key=real-secret-value"},{title:"api_key=real-secret-value.md"},{content:" "},{content:"a\0b"},{content:"\ud800"},{mime:"application/pdf"},{title:"a.pdf"},{principal:"evil"},{projectId:"evil"},{ownerBotId:"b"},{threadId:"t"}]) expect((await f.call("a/documents","POST",f.input(extra))).status).toBe(400);
  expect((await f.call("a/documents","POST",f.input({content:"x".repeat(1048577)}))).status).toBe(413);
  expect((await f.call("a/documents","POST",f.input(),"token",{"Content-Length":"7000000"})).status).toBe(413);
  expect((await f.call("a/documents","POST",f.input(),"token",{"Content-Type":"text/plain"})).status).toBe(415);
  await f.upload({title:"Guide.txt",mime:"text/plain"}); await f.upload();
  expect((await f.call("a/documents","POST",f.input(),"")).status).toBe(401);
  expect((await f.call("z/documents","POST",f.input())).status).toBe(404);
  expect((await f.call("a/documents","POST",f.input(),"token",{Origin:"http://evil"})).status).toBe(403);
  const invalid=await f.app.graphApi(new Request("http://localhost/api/graph/a/documents",{method:"POST",headers:{Authorization:"Bearer token","Content-Type":"application/json"},body:new Uint8Array([0xff])}));
  expect(invalid.status).toBe(400);
});
test("idempotency, versions, active metadata pagination, session immutability, revoke and retry",async()=>{
  const f=await fixture(),key=randomUUID(),first=await f.upload({idempotencyKey:key});
  expect(await f.upload({idempotencyKey:key})).toEqual(first);
  expect((await f.call("a/documents","POST",f.input({idempotencyKey:key,content:"conflict"}))).status).toBe(409);
  const second=await f.upload({sourceId:first.sourceId,content:"Updated evidence"});expect(second.version).toBe(2);
  const queue=f.queue;
  await queue.enqueue(ns,{title:"session",mime:"text/plain",content:"session",idempotencyKey:"session"},{provenance:{botId:"a",threadId:"t",runId:"r"},classification:"user-stated"});
  await f.upload({title:"Other.txt",mime:"text/plain"});
  const list=await (await f.call("a/documents?limit=1")).json();expect(list.documents).toHaveLength(1);expect(list.nextCursor).toBeTruthy();
  const next=await(await f.call(`a/documents?limit=1&after=${list.nextCursor}`)).json();expect(next.documents[0].sourceId).not.toBe(list.documents[0].sourceId);
  const all=await(await f.call()).json();expect(all.documents).toHaveLength(2);expect(JSON.stringify(all)).not.toContain("Updated evidence");
  expect(all.documents.find((d:any)=>d.sourceId===first.sourceId)).toMatchObject({version:2,canManage:true,status:"pending"});
  const sessionJob=await queue.enqueue(ns,{title:"session2",mime:"text/plain",content:"session2",idempotencyKey:"session2"},{provenance:{botId:"a",threadId:"t2",runId:"r2"},classification:"user-stated"});
  const session=await queue.status(ns,sessionJob);
  expect((await f.call("a/documents","POST",f.input({sourceId:session.source}))).status).toBe(409);
  await queue.cancel(ns,second.jobId);
  expect((await f.call(`a/jobs/${second.jobId}/retry`,"POST",{visibility:"bot_private"})).status).toBe(202);
  expect((await f.call(`a/jobs/${sessionJob}/retry`,"POST",{visibility:"bot_private"})).status).toBe(409);
  expect((await f.call(`a/documents/${first.sourceId}?visibility=bot_private`,"DELETE")).status).toBe(200);
  expect((await f.call(`a/jobs/${second.jobId}/retry`,"POST",{visibility:"bot_private"})).status).toBe(409);
  expect((await(await f.call()).json()).documents).toHaveLength(1);
});
test("shared duplicate content and request keys never confer cross-Bot management",async()=>{
  const f=await fixture(),key=randomUUID();
  const a=await f.upload({visibility:"project_shared",idempotencyKey:key});
  const b=await f.upload({visibility:"project_shared",idempotencyKey:key},"b");expect(b.sourceId).not.toBe(a.sourceId);
  const docs=(await(await f.call("b/documents")).json()).documents;
  expect(docs.find((d:any)=>d.sourceId===a.sourceId)).toMatchObject({ownerBotId:"a",canManage:false});
  expect(docs.find((d:any)=>d.sourceId===b.sourceId)).toMatchObject({ownerBotId:"b",canManage:true});
  expect((await f.call("b/documents","POST",f.input({sourceId:a.sourceId,visibility:"project_shared"}))).status).toBe(404);
  expect((await f.call(`b/documents/${a.sourceId}?visibility=project_shared`,"DELETE")).status).toBe(404);
  await f.queue.cancel({...ns,visibility:"project_shared"},a.jobId);
  expect((await f.call(`b/jobs/${a.jobId}/retry`,"POST",{visibility:"project_shared"})).status).toBe(404);
  // Historical admin-maintained sources can have incomplete per-version ownership backfills.
  await f.queue.enqueue({...ns,botId:"b",visibility:"project_shared"},{sourceId:a.sourceId,title:"Guide.md",mime:"text/markdown",content:"Admin revised",idempotencyKey:randomUUID()});
  if (f.store instanceof WikiStore) f.store.db.prepare("DELETE FROM source_versions WHERE source=? AND version=1").run(a.sourceId);
  expect((await f.call("b/documents","POST",f.input({sourceId:a.sourceId,visibility:"project_shared",content:"Attempt transfer"}))).status).toBe(404);
  expect((await(await f.call("b/documents")).json()).documents.find((d:any)=>d.sourceId===a.sourceId).canManage).toBe(false);
  const privateDoc=await f.upload();
  expect((await f.call("b/documents","POST",f.input({sourceId:privateDoc.sourceId}))).status).toBe(404);
  const bot=f.app.management!.manager.options.registry.get("a")!;bot.record.status="disabled";f.app.management!.manager.options.registry.put(bot);
  expect((await f.call("a/documents")).status).toBe(404);
});
test.skipIf(!database)("PostgreSQL HTTP documents persist versions/owners/jobs; shared ACL, maintenance and revocation are atomic",async()=>{
  const f=await fixture(true),queue=f.queue as PostgresDocumentIngestor,store=f.store as PostgresWikiStore;
  const key=randomUUID();
  const first=await f.upload({visibility:"project_shared",idempotencyKey:key});
  const b=await f.upload({visibility:"project_shared",idempotencyKey:key},"b");expect(b.sourceId).not.toBe(first.sourceId);
  expect(await f.upload({visibility:"project_shared",idempotencyKey:key})).toEqual(first);
  expect((await f.call("a/documents","POST",f.input({visibility:"project_shared",idempotencyKey:key,content:"other"}))).status).toBe(409);
  expect((await f.call("b/documents","POST",f.input({visibility:"project_shared",sourceId:first.sourceId}))).status).toBe(404);
  expect((await f.call(`b/documents/${first.sourceId}?visibility=project_shared`,"DELETE")).status).toBe(404);
  await queue.cancel({...ns,visibility:"project_shared"},first.jobId);
  expect((await f.call(`b/jobs/${first.jobId}/retry`,"POST",{visibility:"project_shared"})).status).toBe(404);
  const updated=await f.upload({visibility:"project_shared",sourceId:first.sourceId,content:"Updated durable content"});expect(updated.version).toBe(2);
  const another=new PostgresWikiStore(store.pool.options.connectionString!,store.objects),restored=new PostgresDocumentIngestor(another);
  try {expect(await restored.latestSource({...ns,visibility:"project_shared"},first.sourceId)).toMatchObject({version:2,content:"Updated durable content",botId:"a"});expect((await restored.status({...ns,visibility:"project_shared"},updated.jobId)).state).toBe("pending");} finally {await another.close();}
  const docs=await(await f.call("b/documents")).json();expect(docs.documents.find((d:any)=>d.sourceId===first.sourceId)).toMatchObject({version:2,ownerBotId:"a",canManage:false});
  await store.pool.query("UPDATE hermes_agui_runtime.deployment_fence SET jobs_closed=true");
  try {
    expect((await f.call("a/documents","POST",f.input({title:"maintenance.txt"}))).status).toBe(503);
    expect((await f.call(`a/jobs/${first.jobId}/retry`,"POST",{visibility:"project_shared"})).status).toBe(503);
  } finally {await store.pool.query("UPDATE hermes_agui_runtime.deployment_fence SET jobs_closed=false");}
  const claim=(await queue.claim({...ns,visibility:"project_shared"},undefined,undefined,updated.jobId))!;
  expect((await f.call(`a/documents/${first.sourceId}?visibility=project_shared`,"DELETE")).status).toBe(200);
  await expect(queue.publish({...ns,visibility:"project_shared"},claim,{pages:[],compilerVersion:"v6",evidence:[],subjects:[],events:[],edges:[],attributes:[]},()=>{})).rejects.toThrow();
  expect((await f.call(`a/jobs/${updated.jobId}/retry`,"POST",{visibility:"project_shared"})).status).toBe(409);
  expect((await(await f.call("a/documents")).json()).documents.some((d:any)=>d.sourceId===first.sourceId)).toBe(false);
});


test.skipIf(!database)("PostgreSQL document API dispatches committed uploads, updates and retries; failures retain outbox",async()=>{
  const f=await fixture(true),queue=f.queue as PostgresDocumentIngestor,store=f.store as PostgresWikiStore;
  const send=vi.fn(async(id:string)=>{
    const row=await store.pool.query("SELECT j.state,d.job FROM hermes_agui_runtime.graph_jobs j JOIN hermes_agui_runtime.task_deliveries d ON d.job=j.id WHERE j.id=$1",[id]);
    expect(row.rows[0]).toMatchObject({state:"pending",job:id});
  });
  bindTaskDispatch(queue,{enqueue:send});
  const first=await f.upload(),updated=await f.upload({sourceId:first.sourceId,content:"Updated durable evidence"});
  expect(send.mock.calls.map(c=>c[0])).toEqual([first.jobId,updated.jobId]);
  await queue.cancel(ns,updated.jobId);
  expect((await f.call(`a/jobs/${updated.jobId}/retry`,"POST",{visibility:"bot_private"})).status).toBe(202);
  expect(send).toHaveBeenLastCalledWith(updated.jobId);
  const count=send.mock.calls.length;
  await queue.cancel(ns,updated.jobId);
  await f.upload({sourceId:first.sourceId,content:"Updated durable evidence"});
  expect(send).toHaveBeenCalledTimes(count);
  send.mockRejectedValueOnce(new Error("transport unavailable"));
  const accepted=await f.upload({content:"Retained on dispatch failure"});
  expect((await queue.status(ns,accepted.jobId)).state).toBe("pending");
  expect((await store.pool.query("SELECT deliveries FROM hermes_agui_runtime.task_deliveries WHERE job=$1",[accepted.jobId])).rows[0].deliveries).toBe("0");
});

test("retry reports an incompatible historical embedding pin as an actionable conflict",async()=>{
 const f=await fixture(),doc=await f.upload();
 await f.queue.cancel(ns,doc.jobId);
 const retry=vi.spyOn(f.queue,"retry").mockRejectedValueOnce(Object.assign(new Error("Incompatible Graph job embedding identity"),{code:"P0001"}));
 try{
  const response=await f.call(`a/jobs/${doc.jobId}/retry`,"POST",{visibility:"bot_private"});
  expect(response.status).toBe(409);
  expect(await response.json()).toEqual({code:"job_embedding_conflict",error:"Job uses a previous embedding configuration. Import a new document or update its content to ingest with current settings."});
  expect((await f.queue.status(ns,doc.jobId)).state).toBe("cancelled");
 }finally{retry.mockRestore();}
});
