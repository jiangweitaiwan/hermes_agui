import {ProvenanceBrowser} from "../server/graph/provenance-browser";
import {V2RetrievalStore} from "../server/graph/graph-retrieval-store";
import {parseQuery} from "../server/graph/browser-query";
import {test,expect} from "vitest";
import {mkdtempSync,rmSync} from "node:fs";
import {tmpdir} from "node:os";
import {join} from "node:path";
import {WikiStore} from "../server/graph/wiki-store";
import {DocumentIngestor} from "../server/graph/ingest-queue";
import {WikiCompiler} from "../server/graph/compiler";
import {deployment,deploymentText} from "./fixtures/v6";
const ns={principal:"owner",projectId:"project",botId:"a",visibility:"bot_private" as const};
function fixture(){const root=mkdtempSync(join(tmpdir(),"v6-provenance-")),store=new WikiStore(root),queue=new DocumentIngestor(store),retrieval=new V2RetrievalStore(store);return {store,queue,retrieval,close(){store.close();rmSync(root,{recursive:true,force:true});}};}
test("same knowledge in different runs preserves independent source/event/fact IDs; replay is idempotent",async()=>{
 const f=fixture();try{
  const add=(run:string)=>f.queue.enqueue(ns,{title:"Session",content:deploymentText,mime:"text/plain",idempotencyKey:run},{provenance:{botId:ns.botId,threadId:"thread",runId:run},classification:"user-stated"});
  const a=add("a"),b=add("b");expect(add("a")).toBe(a);expect(a).not.toBe(b);
  const compiler=new WikiCompiler(f.queue,{json:async()=>deployment()});await compiler.processJob(ns,a);await compiler.processJob(ns,b);
  expect(f.queue.status(ns,a).state).toBe("completed");expect(f.queue.status(ns,b).state).toBe("completed");
  const rows=f.store.db.prepare("SELECT edge_id,event_id FROM graph_fact_edges").all();expect(rows).toHaveLength(2);expect(new Set(rows.map(r=>r.edge_id)).size).toBe(2);
  for(const row of rows){const read=await f.retrieval.read(ns,String(row.edge_id),String(row.event_id));expect(read?.sources).toHaveLength(1);expect(read?.edge.evidence).toHaveLength(1);}
  expect(f.store.db.prepare("SELECT count(*) AS n FROM graph_evidence").get()!.n).toBe(4);
 }finally{f.close();}
});
test("Event/Fact provenance stays source-bound, ACL checked, and cached browser results revalidate on revoke",async()=>{
 const f=fixture();try{
  const ids=[];
  for(const run of ["a","b"]){const id=f.queue.enqueue(ns,{title:run,content:deploymentText,mime:"text/plain",idempotencyKey:run});await new WikiCompiler(f.queue,{json:async()=>deployment()}).processJob(ns,id);ids.push(id);}
  const rows=f.store.db.prepare("SELECT edge_id,event_id FROM graph_fact_edges ORDER BY edge_id").all();
  const browser=(endpoint:string,params:string,allowed=true)=>new ProvenanceBrowser(f.retrieval,[ns],parseQuery(new URL(`http://local/?${params}`),endpoint),()=>allowed,async(_,sources)=>sources.map(()=>undefined));
  const snapshot=browser("sources",`eventId=${rows[0].event_id}`),first=await snapshot.sources("event");expect(first.sources).toHaveLength(1);
  const byEdge=await browser("sources",`edgeId=${rows[0].edge_id}`).sources("edge");expect(byEdge.sources.map(s=>s.sourceId)).toEqual(first.sources.map(s=>s.sourceId));
  expect((await browser("sources",`eventId=${rows[0].event_id}`,false).sources("denied")).sources).toEqual([]);
  f.queue.revoke(ns,first.sources[0].sourceId);await expect(snapshot.revalidate()).rejects.toThrow("changed");
  expect(await f.retrieval.readEvent(ns,String(rows[0].event_id))).toBeUndefined();expect(await f.retrieval.readEvent(ns,String(rows[1].event_id))).toBeTruthy();
  const other=new V2RetrievalStore(f.store);expect(await other.readEvent({...ns,projectId:"other"},String(rows[1].event_id))).toBeUndefined();
 }finally{f.close();}
});
test("single-subject zero-edge observations expose original Evidence through Event provenance",async()=>{
 const f=fixture();try{
  const id=f.queue.enqueue(ns,{title:"Observation",content:deploymentText,mime:"text/plain",idempotencyKey:"observation"}),raw=deployment();raw.events[0].facts=[];raw.events[0].subjectRefs=["s2"];
  await new WikiCompiler(f.queue,{json:async()=>raw}).processJob(ns,id);expect(f.queue.status(ns,id).state).toBe("completed");
  const eventId=String(f.store.db.prepare("SELECT event_id FROM graph_events").get()!.event_id),read=await f.retrieval.readEvent(ns,eventId);expect(read?.edges).toHaveLength(0);expect(read?.participants).toHaveLength(1);
  const browser=new ProvenanceBrowser(f.retrieval,[ns],parseQuery(new URL(`http://local/?eventId=${eventId}`),"sources"),()=>true,async()=>[]);
  expect((await browser.sources("zero")).sources).toHaveLength(1);expect(read?.membershipEvidence?.[0].evidence.quote).toContain("**v2.1**");
 }finally{f.close();}
});
