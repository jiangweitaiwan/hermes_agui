import {test,expect} from "vitest";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {WikiStore,namespaceKey} from "../server/graph/wiki-store";
import {DocumentIngestor} from "../server/graph/ingest-queue";
import {WikiCompiler,compileGraph} from "../server/graph/compiler";
import {SessionIngestor} from "../server/graph/session-ingestor";
import {V2RetrievalStore} from "../server/graph/graph-retrieval-store";
import {deployment,deploymentText} from "./fixtures/v6";
import {validateParserCandidate} from "../server/graph/ingest-parser";
const ns={principal:"owner",projectId:"v6",botId:"bot",visibility:"bot_private" as const};
function fixture(){const root=mkdtempSync(join(tmpdir(),"v6-pipeline-"));const store=new WikiStore(root),queue=new DocumentIngestor(store);return {store,queue,close(){store.close();rmSync(root,{recursive:true,force:true});}};}
test("single Parser -> two evidence records -> atomic canonical publication -> directed retrieve -> revoke",async()=>{
 const f=fixture();try{
  const job=new SessionIngestor(f.queue).enqueue({namespace:ns,threadId:"t",runId:"r",messageId:"user",user:deploymentText,assistants:[{id:"assistant",text:"已整理記錄。"}]})!;
  const stages:string[]=[];
  await new WikiCompiler(f.queue,{async json(stage,data:any){stages.push(stage);const out=deployment(data);out.evidence[1].quote=out.evidence[1].quote.replaceAll("**","");return out;}}).runNext(ns);
  expect(f.queue.status(ns,job).state).toBe("completed");expect(stages).toEqual(["ingest-parser"]);
  const count=(t:string)=>Number(f.store.db.prepare(`SELECT count(*) AS n FROM ${t}`).get()!.n);
  expect(["graph_subjects","pages","graph_events","graph_fact_edges","graph_state_claims","graph_attribute_claims","graph_event_subjects","graph_evidence"].map(count)).toEqual([2,2,1,1,1,1,2,2]);
  expect(f.store.db.prepare("SELECT type FROM sqlite_master WHERE name='graph_fact_evidence'").get()!.type).toBe("view");
  const ev=f.store.db.prepare("SELECT data FROM graph_evidence ORDER BY position").all().map(r=>JSON.parse(String(r.data)));
  expect(ev.every(e=>e.messageId==="user"&&e.attribution==="user_stated")).toBe(true);expect(ev[1].quote).toContain("**v2.1**");
  const eventId=String(f.store.db.prepare("SELECT event_id FROM graph_events").get()!.event_id);
  const read=await new V2RetrievalStore(f.store).readEvent(ns,eventId);expect(read?.participants).toHaveLength(2);expect(read?.edges).toHaveLength(1);expect(read?.membershipEvidence).toHaveLength(1);
  const artifacts=await f.queue.artifacts.list(job);expect(artifacts.map(a=>a.stage)).toEqual(["source_admission","parser","graph_assembly","wiki_renderer","publication"]);
  expect((artifacts.find(a=>a.stage==="graph_assembly")?.normalizedOutput as any).counts).toEqual({subjects:2,events:1,facts:1,edges:1,attributes:1,states:1,memberships:2,evidence:2});
  expect(await new WikiCompiler(f.queue,{json:async()=>{throw Error("duplicate");}}).runNext(ns)).toBeUndefined();
  f.queue.revoke(ns,f.queue.status(ns,job).source);expect(await new V2RetrievalStore(f.store).readEvent(ns,eventId)).toBeUndefined();
 }finally{f.close();}
});
test.each(["static","observation","empty"])("%s knowledge needs no second LLM and no co-occurrence edges",async kind=>{
 const f=fixture();try{
  const job=f.queue.enqueue(ns,{title:"Synthetic",content:deploymentText,mime:"text/plain",idempotencyKey:kind});const source=f.queue.source(f.queue.status(ns,job));
  const out=deployment();if(kind==="empty"){out.evidence=[];out.events=[];out.wikis=[];}else if(kind==="static"){out.events=[];out.wikis.forEach(w=>w.states=[]);}else{out.events[0].facts=[];out.events[0].subjectRefs=["s2"];}
  const calls:string[]=[];const p=await compileGraph(f.queue,{async json(s){calls.push(s);return out;}},ns,source,new AbortController().signal);
  expect(calls).toEqual(["ingest-parser"]);expect(p.edges).toHaveLength(0);expect(p.events).toHaveLength(kind==="observation"?1:0);expect(p.subjects).toHaveLength(kind==="empty"?0:2);
 }finally{f.close();}
});
test.each(["duplicate","foreign","self","owner","parent-cycle","anchor-cycle","time","fact-evidence"])("rejects %s before publication",async kind=>{
 const f=fixture();try{
  const job=f.queue.enqueue(ns,{title:"Synthetic",content:deploymentText,mime:"text/plain",idempotencyKey:kind});const source=f.queue.source(f.queue.status(ns,job));const out=deployment();
  if(kind==="duplicate")out.evidence[1].ref="q1";
  if(kind==="foreign")out.events[0].subjectRefs.push("foreign");
  if(kind==="self")out.events[0].facts[0].toRef="s1";
  if(kind==="owner")out.events[0].subjectRefs=["s1"];
  if(kind==="parent-cycle"){out.wikis[0].parentRef="s2";out.wikis[1].parentRef="s1";}
  if(kind==="anchor-cycle")out.events[0].anchorRef="e1";
  if(kind==="time")out.events[0].timeText="2099-01-01";
  if(kind==="fact-evidence")out.events[0].facts[0].evidenceRefs=["missing"];
  await expect(validateParserCandidate(out,source)).rejects.toThrow();expect(f.store.db.prepare("SELECT count(*) AS n FROM graph_events").get()!.n).toBe(0);
 }finally{f.close();}
});

test("Fact time is independently resolved without forcing every Fact onto Event time",async()=>{
 const f=fixture();try{
  const extra="2026-12-23 Alice 將 FeatureHub 部署至 v2.2。",content=deploymentText+"\n"+extra,id=f.queue.enqueue(ns,{title:"Chronology",content,mime:"text/plain",idempotencyKey:"chronology"}),raw=deployment();
  raw.evidence.push({ref:"q3",quote:extra});raw.events[0].timeText=undefined;raw.events[0].summary+="翌日 Alice 再部署 v2.2。";
  raw.events[0].facts[0].timeText="2026-12-22";raw.events[0].facts.push({...raw.events[0].facts[0],ref:"f2",timeText:"2026-12-23",text:extra,evidenceRefs:["q3"]});
  const p=await compileGraph(f.queue,{json:async()=>raw},ns,f.queue.source(f.queue.status(ns,id)),new AbortController().signal);
  expect(p.events[0].facts.map(f=>f.time.occurredFrom)).toEqual(["2026-12-22T00:00:00.000Z","2026-12-23T00:00:00.000Z"]);expect(p.edges).toHaveLength(2);expect(p.events[0].time.occurredFrom).toBeUndefined();
 }finally{f.close();}
});
test("invalid optional Claim evidence cannot conceal a contradictory grounded time",async()=>{
 const f=fixture();try{
  const raw=deployment();raw.evidence.push({ref:"missing",quote:"2026-12-10 unavailable observation"});raw.wikis[1].states[0].timeText="2026-12-10";raw.wikis[1].states[0].evidenceRefs=["missing"];
  const id=f.queue.enqueue(ns,{title:"Bad time",content:deploymentText,mime:"text/plain",idempotencyKey:"time"});await expect(validateParserCandidate(raw,f.queue.source(f.queue.status(ns,id)))).rejects.toThrow("TEMPORAL_INVALID");
 }finally{f.close();}
});
test("mixed-role Fact support stays assistant-unverified and never becomes user confirmation",async()=>{
 const f=fixture();try{
  const [user,assistant]=deploymentText.split("\n"),id=new SessionIngestor(f.queue).enqueue({namespace:ns,threadId:"t",runId:"mixed",messageId:"u",user,assistants:[{id:"a",text:assistant}]})!;
  await new WikiCompiler(f.queue,{json:async(_stage,data:any)=>{const raw=deployment(data);raw.events[0].facts[0].evidenceRefs=["q1","q2"];return raw;}}).processJob(ns,id);
  expect(f.queue.status(ns,id).state).toBe("completed");const edgeId=String(f.store.db.prepare("SELECT edge_id FROM graph_fact_edges").get()!.edge_id),read=await new V2RetrievalStore(f.store).read(ns,edgeId);
  expect(read?.edge.attribution).toBe("assistant_unverified");expect(new Set(read?.edge.evidence.map(e=>e.messageId))).toEqual(new Set(["u","a"]));
 }finally{f.close();}
});
test("superseded Document versions and corrupted sources cannot expose a stale Event summary",async()=>{
 const f=fixture();try{
  const id=f.queue.enqueue(ns,{title:"Versioned",content:deploymentText,mime:"text/plain",idempotencyKey:"v1"});await new WikiCompiler(f.queue,{json:async()=>deployment()}).processJob(ns,id);
  const eventId=String(f.store.db.prepare("SELECT event_id FROM graph_events").get()!.event_id),store=new V2RetrievalStore(f.store);expect(await store.readEvent(ns,eventId)).toBeTruthy();
  f.queue.enqueue(ns,{sourceId:f.queue.status(ns,id).source,title:"Versioned",content:deploymentText.replaceAll("v2.1","v2.2"),mime:"text/plain",idempotencyKey:"v2"});expect(await store.readEvent(ns,eventId)).toBeUndefined();
  const candidate=f.queue.latestSource(ns,f.queue.status(ns,id).source);f.store.db.prepare("UPDATE document_sources SET content='tampered' WHERE ns=? AND id=? AND version=?").run(candidate.ns,candidate.id,candidate.version);
  expect(()=>f.queue.latestSource(ns,candidate.id)).toThrow("Source corrupt");
 }finally{f.close();}
});

test("three participants produce only the Parser's explicit directed Fact, without a clique",async()=>{
 const f=fixture();try{
  const raw=deployment(),extra="Bob 觀察部署記錄。";raw.evidence.push({ref:"q3",quote:extra});raw.wikis.push({ref:"s3",name:"Bob",type:"person",aliases:[],evidenceRefs:["q3"],attributes:[],states:[]});raw.events[0].subjectRefs.push("s3");raw.events[0].evidenceRefs.push("q3");
  const id=f.queue.enqueue(ns,{title:"Participants",content:deploymentText+"\n"+extra,mime:"text/plain",idempotencyKey:"participants"});const p=await compileGraph(f.queue,{json:async()=>raw},ns,f.queue.source(f.queue.status(ns,id)),new AbortController().signal);
  expect(p.memberships).toHaveLength(3);expect(p.edges).toHaveLength(1);expect(p.edges[0].relation).toBe("deployed");expect(p.events[0].facts[0].fromSubjectId).toBe(p.subjects.find(s=>s.canonicalName==="Alice")!.subjectId);
 }finally{f.close();}
});
test("losing one Event evidence reference fails closed for the entire Summary and Fact read",async()=>{
 const f=fixture();try{
  const raw=deployment();raw.events[0].evidenceRefs.push("q1");const id=f.queue.enqueue(ns,{title:"Integrity",content:deploymentText,mime:"text/plain",idempotencyKey:"integrity"});await new WikiCompiler(f.queue,{json:async()=>raw}).processJob(ns,id);
  const eventId=String(f.store.db.prepare("SELECT event_id FROM graph_events").get()!.event_id),edgeId=String(f.store.db.prepare("SELECT edge_id FROM graph_fact_edges").get()!.edge_id),store=new V2RetrievalStore(f.store);expect(await store.readEvent(ns,eventId)).toBeTruthy();
  const first=f.store.db.prepare("SELECT evidence_id FROM graph_evidence ORDER BY position LIMIT 1").get()!;f.store.db.prepare("DELETE FROM graph_event_evidence WHERE evidence_id=?").run(first.evidence_id);
  expect(await store.readEvent(ns,eventId)).toBeUndefined();expect(await store.read(ns,edgeId)).toBeUndefined();
 }finally{f.close();}
});
