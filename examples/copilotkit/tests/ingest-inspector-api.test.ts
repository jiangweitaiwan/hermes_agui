import {v6Fixture} from "./fixtures/v6-contract";
import {captureGeneration} from "../server/llm/generation";
import {ValidationError,result,issue} from "../server/llm/validation/pipeline";
import { afterEach,expect,test } from "vitest";
import { mkdtempSync,rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { createApplication } from "../server/application";
import { WikiStore } from "../server/graph/wiki-store";
import { WikiGraphProvider } from "../server/graph/provider";
const cleanup:(()=>Promise<void>)[]=[];
afterEach(async()=>{for(const close of cleanup.splice(0).reverse())await close();});
async function fixture(){
 const root=mkdtempSync(join(tmpdir(),"ingest-inspector-api-")),store=new WikiStore(join(root,"wiki")),provider=new WikiGraphProvider(store);
 const app=createApplication(Object.fromEntries(["a","b"].map(id=>[id,{agentUrl:"http://localhost/agent",token:"fixture",memory:{key:"fixture",principal:"owner",projectId:"project"}}])),{
 graph:{provider,authorize:()=>true},evolutionTimer:false,evolution:{provider,compiler:{async json(){const raw=v6Fixture({events:[],wikis:[{ref:"a",name:"Alice",type:"person",identity:"Alice",aliases:[],quote:"Alice",attributes:[],states:[]}],narratives:[]},{});await captureGeneration(JSON.stringify(raw),{provider:"fixture",model:"legacy",durationMs:1});throw new ValidationError(result("ingest-parser",[issue("ingest-parser","evidence","SEMANTIC_UNCERTAIN","needs_review")]));}}},
 management:{registryPath:join(root,"bots.sqlite"),hostUrl:"http://localhost",hostToken:"fixture",users:[{ownerId:"owner",principal:"owner",projectId:"project",token:"owner-token"}],templates:[]}});
 await app.ready;cleanup.push(async()=>{await app.close();store.close();rmSync(root,{recursive:true,force:true});});
 const ns={principal:"owner",projectId:"project",botId:"a",visibility:"project_shared" as const},queue=app.evolution!.queue;
 const add=(extra={})=>queue.enqueue(ns,{title:"Review.md",content:"Alice Alice",mime:"text/plain",idempotencyKey:randomUUID(),...extra});
 const call=(path:string,body?:unknown,token="owner-token",headers={})=>app.graphApi(new Request(`http://localhost/api/graph/${path}`,{method:body===undefined?"GET":"POST",headers:{Authorization:`Bearer ${token}`,"Content-Type":"application/json",...headers},body:body===undefined?undefined:JSON.stringify(body)}));
 return {app,queue,ns,add,call};
}
test("Inspector metadata/detail ACL, pagination/filter and review action fencing",async()=>{
 const f=await fixture(),id=await f.add();await f.app.evolution!.worker.processJob(f.ns,id);const base=`a/ingest/jobs/${id}`;
 const list=await(await f.call("a/ingest/jobs?visibility=project_shared&status=needs_review&sourceType=document&q=Review&limit=1")).json();expect(list.jobs[0]).toMatchObject({id,state:"needs_review",currentStage:"parser"});expect(JSON.stringify(list)).not.toContain("Alice Alice");
 expect((await f.call("a/ingest/jobs","","")).status).toBe(401);
 expect((await f.call("a/ingest/jobs",undefined,"owner-token",{Origin:"http://evil"})).status).toBe(403);
 const detail=await(await f.call(`${base}?visibility=project_shared`)).json();expect(detail.stages).toHaveLength(2);expect(JSON.stringify(detail)).not.toContain('"rawOutput"');
 const artifact=detail.stages.find((a:any)=>a.stage==="parser");
 const output=await(await f.call(`${base}/artifacts/${artifact.id}?visibility=project_shared`)).json();expect(output.rawOutput).toContain("Alice");
 expect((await f.call(`b/ingest/jobs/${id}/artifacts/${artifact.id}?visibility=project_shared`)).status).toBe(404);
 expect((await(await f.call("b/ingest/jobs?visibility=project_shared")).json()).jobs).toEqual([]);
 expect((await f.call(`${base}/revalidate?visibility=project_shared`,{expectedSourceVersion:2,artifactId:artifact.id})).status).toBe(409);
 expect((await f.call(`${base}/regenerate?visibility=project_shared`,{expectedSourceVersion:1,artifactId:randomUUID(),stage:"parser"})).status).toBe(409);
 expect((await f.call(`${base}/revalidate?visibility=project_shared`,{expectedSourceVersion:1,artifactId:artifact.id,corrections:[{path:"evidence[0]",startOffset:6,endOffset:11}],forceAccept:true})).status).toBe(400);
 const candidate={expectedSourceVersion:1,artifactId:artifact.id,corrections:[{path:"evidence[0]",startOffset:6,endOffset:11}]};
 expect((await f.call(`${base}/revalidate?visibility=project_shared`,candidate)).status).toBe(202);
 expect((await f.call(`${base}/revalidate?visibility=project_shared`,candidate)).status).toBe(409);
 await f.queue.revoke(f.ns,(await f.queue.status(f.ns,id)).source);
 expect((await f.call(`${base}/artifacts/${artifact.id}?visibility=project_shared`)).status).toBe(409);
});
test("legacy jobs report no stage history; shared graph read never grants another Bot raw session access",async()=>{
 const f=await fixture(),id=await f.add();
 expect((await(await f.call(`a/ingest/jobs/${id}?visibility=project_shared`)).json()).stages).toEqual([]);
 await f.queue.enqueue({...f.ns,visibility:"bot_private"},{title:"Original",content:"Alice Alice",mime:"text/plain",idempotencyKey:randomUUID()},{provenance:{botId:"a",threadId:"nonexistent",runId:"r"},classification:"user-stated"});
 const session=await f.queue.enqueue(f.ns,{title:"Session",content:"Alice Alice",mime:"text/plain",idempotencyKey:randomUUID()},{provenance:{botId:"a",threadId:"nonexistent",runId:"r"},classification:"user-stated"});
 expect((await f.call(`a/ingest/jobs/${session}/source?visibility=project_shared`)).status).toBe(403);
 expect((await f.call(`b/ingest/jobs/${id}/source?visibility=project_shared`)).status).toBe(404);
 expect((await f.call(`a/ingest/jobs?visibility=project_shared&limit=1&limit=2`)).status).toBe(400);
});
