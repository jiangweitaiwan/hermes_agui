import {afterEach,describe,expect,test,vi} from "vitest";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {randomUUID} from "node:crypto";
import {WikiStore,namespaceKey,digest} from "../server/graph/wiki-store";
import {DocumentIngestor} from "../server/graph/ingest-queue";
import {PostgresWikiStore} from "../server/graph/postgres-wiki-store";
import {PostgresDocumentIngestor} from "../server/graph/postgres-ingest-queue";
import {FilesystemGraphObjects} from "../server/graph/objects";
import {SessionIngestor} from "../server/graph/session-ingestor";
import {SessionSnapshotSchema,canonicalMessages} from "../server/graph/session-snapshot";
import {createCompletionApi} from "../server/graph/completion-api";
import {WikiCompiler} from "../server/graph/compiler";
import {V2RetrievalStore} from "../server/graph/graph-retrieval-store";
import {snapshot} from "./fixtures/session-snapshot";
const cleanup:(()=>Promise<void>|void)[]=[];
afterEach(async()=>{for(const fn of cleanup.splice(0).reverse())await fn();});
async function fixture(pg:boolean){
 const root=mkdtempSync(join(tmpdir(),"snapshot-"));
 const store=pg?new PostgresWikiStore(process.env.HERMES_AGUI_TEST_RUNTIME_DATABASE_URL!,new FilesystemGraphObjects(root)):new WikiStore(root);
 const queue=store instanceof WikiStore?new DocumentIngestor(store):new PostgresDocumentIngestor(store);
 if(queue instanceof PostgresDocumentIngestor)await queue.ready();
 cleanup.push(async()=>{await store.close();rmSync(root,{recursive:true,force:true});});
 const ns={principal:randomUUID(),projectId:"snapshot-tests",botId:"b",visibility:"bot_private" as const};
 return {store,queue,ns,sessions:new SessionIngestor(queue),facts:new V2RetrievalStore(store)};
}
const messages=[{messageId:"u1",role:"user" as const,content:"FeatureHub production is v2.0."},
 {messageId:"a1",role:"assistant" as const,content:"I suggest upgrading to v2.1."},
 {messageId:"u2",role:"user" as const,content:"Test staging first."},
 {messageId:"a2",role:"assistant" as const,content:"I prepared the test steps."},
 {messageId:"u3",role:"user" as const,content:"2026-12-22 Alice deployed production v2.1."},
 {messageId:"a3",role:"assistant" as const,content:"Recorded."}];
const model={json:vi.fn(async(_stage:string,input:any)=>({
 evidence:[{ref:"q",messageId:"u1",quote:input.messages.find((m:any)=>m.messageId==="u1").content}],
 events:[{ref:"e",title:"Production observation",summary:"FeatureHub production is v2.0.",subjectRefs:["s"],evidenceRefs:["q"],facts:[]}],
 wikis:[{ref:"s",name:"FeatureHub",type:"system",evidenceRefs:["q"],attributes:[],states:[]}],
}))};
for(const pg of [false,true])describe.skipIf(pg&&!process.env.HERMES_AGUI_TEST_RUNTIME_DATABASE_URL)(pg?"PG snapshots":"SQLite snapshots",()=>{
 test("full snapshot, duplicate, failed V2, atomic replacement, source cache and revoke",async()=>{
  const f=await fixture(pg),v1=snapshot(f.ns,messages),id1=await f.sessions.enqueueSnapshot(v1);
  const candidate=await f.queue.source(await f.queue.status(f.ns,id1));
  expect(await f.store.sourceValid(namespaceKey(f.ns),{kind:"document",botId:f.ns.botId,sourceId:candidate.id,version:1,hash:candidate.hash,title:candidate.title})).toBe(false);
  await expect(Promise.resolve().then(()=>f.sessions.share(f.ns,candidate.id))).rejects.toThrow();
  const compiler=new WikiCompiler(f.queue,model),before=model.json.mock.calls.length;
  await compiler.processJob(f.ns,id1);expect((await f.queue.status(f.ns,id1)).state).toBe("completed");
  expect(model.json.mock.calls.length-before).toBe(1);expect(model.json.mock.calls.at(-1)![1].messages).toEqual(messages);
  const source1=await f.queue.source(await f.queue.status(f.ns,id1)),events1=await f.facts.relatedEvents(f.ns,(await f.queue.graphSubjects(f.ns))[0].subjectId);
  const eventId=events1.events[0].eventId;expect(await f.facts.readEvent(f.ns,eventId)).toBeTruthy();
  expect(await f.sessions.enqueueSnapshot({...v1,capturedAt:"2026-12-23T12:00:00.000Z"})).toBe(id1);
  const v2=snapshot(f.ns,[...messages,{messageId:"u4",role:"user",content:"production is now v2.2"},{messageId:"a4",role:"assistant",content:"Updated."}],2);
  const id2=await f.sessions.enqueueSnapshot(v2);expect(await f.facts.readEvent(f.ns,eventId)).toBeTruthy();
  await new WikiCompiler(f.queue,{json:async()=>{throw Error("provider failure");}}).processJob(f.ns,id2);
  expect((await f.queue.status(f.ns,id2)).state).not.toBe("completed");expect(await f.facts.readEvent(f.ns,eventId)).toBeTruthy();
  await f.queue.retry(f.ns,id2);
  await compiler.processJob(f.ns,id2);expect((await f.queue.status(f.ns,id2)).state).toBe("completed");
  expect(await f.facts.readEvent(f.ns,eventId)).toBeUndefined();
  expect(await f.store.sourceValid(namespaceKey(f.ns),{kind:"document",botId:f.ns.botId,sourceId:source1.id,version:1,hash:source1.hash,title:source1.title})).toBe(false);
  await f.queue.revoke(f.ns,(await f.queue.status(f.ns,id2)).source);
  await expect(Promise.resolve().then(()=>f.sessions.enqueueSnapshot(snapshot(f.ns,[...v2.messages,{messageId:"u5",role:"user",content:"more"}],3)))).rejects.toThrow("revoked");
 });
 test("concurrent identical delivery deduplicates; version conflict and stale publication cannot replace newer active",async()=>{
  const f=await fixture(pg),v1=snapshot(f.ns,messages),ids=await Promise.all([f.sessions.enqueueSnapshot(v1),f.sessions.enqueueSnapshot(v1)]);
  expect(ids[0]).toBe(ids[1]);
  const changed=messages.map(m=>m.messageId==="u1"?{...m,content:"FeatureHub changed"}:m);
  await expect(Promise.resolve().then(()=>f.sessions.enqueueSnapshot(snapshot(f.ns,changed,1)))).rejects.toThrow();
  const v2=snapshot(f.ns,changed,2),id2=await f.sessions.enqueueSnapshot(v2);
  await new WikiCompiler(f.queue,model).processJob(f.ns,id2);
  await new WikiCompiler(f.queue,model).processJob(f.ns,ids[0]);
  expect((await f.queue.status(f.ns,ids[0])).state).not.toBe("completed");
  expect((await f.queue.status(f.ns,id2)).state).toBe("completed");
 });
 test("lost publication lease rolls back head, tombstones, graph and accepted artifact together",async()=>{
  const f=await fixture(pg),id1=await f.sessions.enqueueSnapshot(snapshot(f.ns,messages));
  await new WikiCompiler(f.queue,model).processJob(f.ns,id1);
  const old=(await f.queue.graphSubjects(f.ns))[0],oldSource=(await f.queue.status(f.ns,id1)).source;
  const id2=await f.sessions.enqueueSnapshot(snapshot(f.ns,[...messages,{messageId:"u4",role:"user",content:"new content"}],2));
  const claim=(await f.queue.claim(f.ns,undefined,undefined,id2))!;
  if(f.queue instanceof DocumentIngestor)f.queue.store.db.prepare("UPDATE ingest_jobs SET lease=0 WHERE id=?").run(id2);
  else await f.queue.store.pool.query("UPDATE hermes_agui_runtime.graph_jobs SET lease=clock_timestamp()-interval '1 second' WHERE id=$1",[id2]);
  await expect(Promise.resolve().then(()=>f.queue.publish(f.ns,claim,{compilerVersion:"v6",pages:[],subjects:[],events:[],edges:[],attributes:[],evidence:[]},()=>{}))).rejects.toThrow(/lease/i);
  expect(await f.queue.current(f.ns,old.wikiPageId)).toBeTruthy();
  expect((await f.queue.source(await f.queue.status(f.ns,id1))).id).toBe(oldSource);
  expect((await f.queue.artifacts.list(id2)).some(a=>a.stage==="publication"&&a.status==="accepted")).toBe(false);
 });
 test("supersede withdraws shared old copies and blocks cached provenance",async()=>{
  const f=await fixture(pg),id1=await f.sessions.enqueueSnapshot(snapshot(f.ns,messages));
  await new WikiCompiler(f.queue,model).processJob(f.ns,id1);
  const shared={...f.ns,visibility:"project_shared" as const},copy=await f.sessions.share(f.ns,(await f.queue.status(f.ns,id1)).source);
  await new WikiCompiler(f.queue,model).processJob(shared,copy);expect(await f.queue.graphSubjects(shared)).toHaveLength(1);
  const id2=await f.sessions.enqueueSnapshot(snapshot(f.ns,[...messages,{messageId:"u4",role:"user",content:"new content"}],2));
  await new WikiCompiler(f.queue,model).processJob(f.ns,id2);
  expect(await f.queue.graphSubjects(shared)).toEqual([]);expect((await f.queue.status(shared,copy)).state).toBe("cancelled");
 });
 test("multi-turn fixture preserves historical production state, staging proposal and dated deployment without treating assistant advice as execution",async()=>{
  const f=await fixture(pg),id=await f.sessions.enqueueSnapshot(snapshot(f.ns,messages));
  const json=vi.fn(async()=>({
    evidence:[{ref:"old",messageId:"u1",quote:messages[0].content},{ref:"advice",messageId:"a1",quote:messages[1].content},
      {ref:"staging",messageId:"u2",quote:messages[2].content},{ref:"deployed",messageId:"u3",quote:messages[4].content}],
    events:[{ref:"observed",title:"Production observation",summary:messages[0].content,subjectRefs:["system"],evidenceRefs:["old"],facts:[]},
      {ref:"planned",title:"Staging discussion",summary:"The assistant suggested an upgrade; the user requested staging tests first.",subjectRefs:["system"],evidenceRefs:["advice","staging"],facts:[]},
      {ref:"deployment",title:"Production deployment",summary:messages[4].content,subjectRefs:["alice","system"],timeText:"2026-12-22",evidenceRefs:["deployed"],
       facts:[{ref:"fact",fromRef:"alice",toRef:"system",relation:"deployed",text:messages[4].content,relationType:"action",certainty:"reported",evidenceRefs:["deployed"]}]}],
    wikis:[{ref:"system",name:"FeatureHub",type:"system",evidenceRefs:["old"],attributes:[],states:[
      {property:"deployed_version",value:"v2.0",scope:"production",eventRef:"observed",certainty:"reported",evidenceRefs:["old"]},
      {property:"deployed_version",value:"v2.1",scope:"production",eventRef:"deployment",timeText:"2026-12-22",certainty:"reported",evidenceRefs:["deployed"]}]},
      {ref:"alice",name:"Alice",type:"person",evidenceRefs:["deployed"],attributes:[],states:[]}],
  }));
  await new WikiCompiler(f.queue,{json}).processJob(f.ns,id);
  expect((await f.queue.status(f.ns,id)).state).toBe("completed");expect(json.mock.calls).toHaveLength(1);
  expect(await f.queue.graphSubjects(f.ns)).toHaveLength(2);
  for(const [table,count] of [["graph_events",3],["graph_fact_edges",1],["graph_event_subjects",4],["graph_evidence",4]] as const){
    const rows=await f.facts.connection(db=>db.rows(`SELECT count(*) AS n FROM ${table} WHERE ns=$1`,[namespaceKey(f.ns)]));
    expect(Number(rows[0].n)).toBe(count);
  }
  const states=await f.facts.connection(db=>db.rows("SELECT scope,data FROM graph_state_claims WHERE ns=$1",[namespaceKey(f.ns)]));
  const claims=states.map(r=>typeof r.data==="string"?JSON.parse(r.data):r.data);
  expect(claims.map(s=>s.value).sort()).toEqual(["v2.0","v2.1"]);expect(states.every(s=>s.scope==="production")).toBe(true);
  expect(claims.find(s=>s.value==="v2.0").time.timePrecision).toBe("unknown");
  expect(claims.find(s=>s.value==="v2.1").time.occurredFrom).toBe("2026-12-22T00:00:00.000Z");
  const evidence=await f.facts.connection(db=>db.rows("SELECT data FROM graph_evidence WHERE ns=$1",[namespaceKey(f.ns)]));
  expect(evidence.map(r=>typeof r.data==="string"?JSON.parse(r.data):r.data).find(e=>e.messageId==="a1").attribution).toBe("assistant_unverified");
 });
 test("revoke pending candidate fences active and all future delivery",async()=>{
  const f=await fixture(pg),id=await f.sessions.enqueueSnapshot(snapshot(f.ns,messages));
  await f.queue.revoke(f.ns,(await f.queue.status(f.ns,id)).source);
  await new WikiCompiler(f.queue,model).processJob(f.ns,id);
  expect((await f.queue.status(f.ns,id)).state).toBe("cancelled");
 });
});
test("canonical hash, message role/ID/size and authenticated versioned delivery",async()=>{
 const f=await fixture(false),v=snapshot(f.ns,messages),token="s".repeat(32),api=createCompletionApi(f.sessions,token);
 const send=(body:unknown,auth=token)=>api(new Request("http://localhost/internal/graph/completions",{method:"POST",headers:{authorization:`Bearer ${auth}`},body:JSON.stringify(body)}));
 expect((await send(v,"wrong")).status).toBe(401);
 expect((await send({...v,contentHash:"0".repeat(64)})).status).toBe(400);
 expect((await send({namespace:f.ns,threadId:"t",runId:"old",messageId:"u",user:"old",assistants:[{id:"final",text:"old"}]})).status).toBe(400);
 expect((await send(v)).status).toBe(204);expect((await send(v)).status).toBe(204);
 expect(SessionSnapshotSchema.safeParse({...v,messages:[...messages,{...messages[0]}]}).success).toBe(false);
 const large=messages.map(m=>({...m,content:"x".repeat(200000)}));expect(SessionSnapshotSchema.safeParse({...v,messages:large,contentHash:digest(canonicalMessages(large))}).success).toBe(false);
 expect((await send(snapshot(f.ns,[{...messages[0],content:"api_key=private-value"},messages[1]]))).status).toBe(422);
});
