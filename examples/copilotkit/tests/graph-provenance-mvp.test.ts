import { ProvenanceBrowser } from "../server/graph/provenance-browser";
import { V2RetrievalStore } from "../server/graph/graph-retrieval-store";
import { parseQuery } from "../server/graph/browser-query";
import { groupThreads } from "../frontend/memory/SourcePanel";
import { test, expect } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { WikiStore, namespaceKey } from "../server/graph/wiki-store";
import { DocumentIngestor } from "../server/graph/ingest-queue";
import { compileV5 } from "../server/graph/compiler";
import { writeV5GraphSqlite } from "../server/graph/graph-store";
import { fixtureModel, meeting, profile } from "./fixtures/graph-v2/model";
const ns = {principal:"owner",projectId:"project",botId:"a",visibility:"bot_private" as const};
function fixture() {
 const root=mkdtempSync(join(tmpdir(),"provenance-")),store=new WikiStore(root),queue=new DocumentIngestor(store);
 const add=(run:string)=>queue.enqueue(ns,{title:"Session",content:meeting,mime:"text/plain",idempotencyKey:run},
  {provenance:{botId:"a",threadId:"thread",runId:run},classification:"user-stated",knowledgeHash:"same",evidence:{user:meeting,confirmed:false,assistants:[]},referenceTime:{instant:"2026-11-03T08:00:00.000Z",timezone:"Asia/Taipei"}});
 return {store,queue,add,close(){store.close();rmSync(root,{recursive:true,force:true});}};
}
test("same knowledge in different runs keeps sources; replay stays idempotent",()=>{
 const f=fixture();try {const a=f.add("a"),b=f.add("b");expect(b).not.toBe(a);expect(f.add("a")).toBe(a);
 expect(f.queue.source(f.queue.status(ns,b)).provenance).toMatchObject({runId:"b"});}finally{f.close();}
});
test("shared semantic edge retains both event memberships and specific evidence",async()=>{
 const f=fixture();try {
 let basePub: Awaited<ReturnType<typeof compileV5>> | undefined;
 for(const run of ["a","b"]) {
  const source=f.queue.source(f.queue.status(ns,f.add(run)));
  const pub=basePub ? {
    ...basePub,
    edges: basePub.edges.map(e => ({ ...e, evidence: e.evidence.map(ev => ({ ...ev, sourceId: source.id, sourceVersion: source.version })) })),
    attributes: basePub.attributes.map(a => ({ ...a, evidence: { ...a.evidence, sourceId: source.id, sourceVersion: source.version } })),
    memberships: basePub.memberships?.map(m => ({ ...m, evidence: { ...m.evidence, sourceId: source.id, sourceVersion: source.version } })),
  } : (basePub = await compileV5(f.queue,fixtureModel(),ns,source,new AbortController().signal));
  const eventId=`event_${run}`;
  writeV5GraphSqlite(f.store.db,namespaceKey(ns),{...pub,knowledge:undefined,events:pub.events.map(e=>({...e,eventId})),edges:pub.edges.map(e=>({...e,eventId})),memberships:pub.memberships?.map(m=>({...m,eventId}))},source);
 }
 const retrieval=new V2RetrievalStore(f.store);
 const relatedA=await retrieval.related(ns,{factKind:"event",eventId:"event_a"});
 const relatedB=await retrieval.related(ns,{factKind:"event",eventId:"event_b"});
 const shared=relatedA.filter(id=>relatedB.includes(id));expect(shared.length).toBeGreaterThan(0);
 const a=await retrieval.read(ns,shared[0],"event_a"),b=await retrieval.read(ns,shared[0],"event_b");
 expect(a?.sources).toEqual([{botId:"a",threadId:"thread",runId:"a"}]);
 expect(b?.sources).toEqual([{botId:"a",threadId:"thread",runId:"b"}]);
 const rows=f.store.db.prepare("SELECT event_id,edge_id,source_id FROM graph_event_edge_evidence WHERE ns=?").all(namespaceKey(ns));
 expect(new Set(rows.map(r=>r.event_id))).toEqual(new Set(["event_a","event_b"]));
 const members=rows.filter(r=>r.edge_id===shared[0]);expect(members).toHaveLength(2);expect(new Set(members.map(r=>r.source_id)).size).toBe(2);
 // Simulate upgrade from the old schema: mixed evidence cannot safely be backfilled.
 f.store.db.exec("DROP TABLE graph_event_edge_evidence");new DocumentIngestor(f.store);
 expect(await retrieval.related(ns,{factKind:"event",eventId:"event_b"})).not.toContain(shared[0]);
 expect((await retrieval.read(ns,shared[0]))?.sources).toHaveLength(2);
 }finally{f.close();}
});

test("bounded source/event queries: membership, subject events, attributes, revoke, ACL and cursors",async()=>{
 const f=fixture();try {
 const retrieval=new V2RetrievalStore(f.store);
 let basePub: Awaited<ReturnType<typeof compileV5>> | undefined;
 for(const run of ["a","b"]) {
  const source=f.queue.source(f.queue.status(ns,f.add(run)));
  const pub=basePub ? {
    ...basePub,
    edges: basePub.edges.map(e => ({ ...e, evidence: e.evidence.map(ev => ({ ...ev, sourceId: source.id, sourceVersion: source.version })) })),
    attributes: basePub.attributes.map(a => ({ ...a, evidence: { ...a.evidence, sourceId: source.id, sourceVersion: source.version } })),
    memberships: basePub.memberships?.map(m => ({ ...m, evidence: { ...m.evidence, sourceId: source.id, sourceVersion: source.version } })),
  } : (basePub = await compileV5(f.queue,fixtureModel(),ns,source,new AbortController().signal));
  const eventId=`event_${run}`;
  writeV5GraphSqlite(f.store.db,namespaceKey(ns),{...pub,knowledge:undefined,events:pub.events.map(e=>({...e,eventId})),edges:pub.edges.map(e=>({...e,eventId})),memberships:pub.memberships?.map(m=>({...m,eventId}))},source);
 }
 const ids=await retrieval.related(ns,{factKind:"event",eventId:"event_a"});
 const otherIds=await retrieval.related(ns,{factKind:"event",eventId:"event_b"});
 const edge=ids.find(id=>otherIds.includes(id))!;
 const browser=(endpoint:string,params:string,owner=true)=>new ProvenanceBrowser(retrieval,[ns],parseQuery(new URL(`http://local/?${params}`),endpoint),()=>owner,async(_,sources)=>sources.map(p=>"kind" in p?undefined:p.threadId));
 const a=await browser("sources","eventId=event_a").sources("binding");
 expect(a.sources.map(s=>s.provenance)).toEqual([{botId:"a",threadId:"thread",runId:"a"}]);
 const first=await browser("sources",`edgeId=${edge}&limit=1`).sources("binding");expect(first.sources).toHaveLength(1);expect(first.nextCursor).toBeTruthy();
 const second=await browser("sources",`edgeId=${edge}&limit=1&cursor=${first.nextCursor}`).sources("binding");
 expect(second.sources).toHaveLength(1);expect(second.sources[0].sourceId).not.toBe(first.sources[0].sourceId);
 const groups=groupThreads([...first.sources,...second.sources]);expect(groups).toHaveLength(1);expect(groups[0].runs.size).toBe(2);
 await expect(browser("sources",`eventId=event_a&limit=1&cursor=${first.nextCursor}`).sources("binding")).rejects.toThrow("Invalid cursor");
 const subject=(await retrieval.read(ns,edge))!.from.subjectId;
 expect((await browser("events",`subjectId=${subject}`).events("events")).events).toHaveLength(2);
 expect((await browser("sources",`subjectId=${subject}`).sources("subject")).sources).toHaveLength(2);
 expect((await browser("sources",`edgeId=${edge}`,false).sources("denied")).sources).toEqual([]);
 expect((await browser("events",`subjectId=${subject}`,false).events("denied")).events).toEqual([]);
 const snapshot=browser("sources","eventId=event_a");await snapshot.sources("live");
 f.queue.revoke(ns,a.sources[0].sourceId);await expect(snapshot.revalidate()).rejects.toThrow("changed");
 expect((await browser("sources","eventId=event_a").sources("revoked")).sources).toEqual([]);
 expect((await browser("sources","eventId=event_b").sources("valid")).sources).toHaveLength(1);
 const job=f.queue.enqueue(ns,{title:"Profile",content:profile,mime:"text/plain",idempotencyKey:"profile"});
 const source=f.queue.source(f.queue.status(ns,job));const pub=await compileV5(f.queue,fixtureModel(),ns,source,new AbortController().signal);
 writeV5GraphSqlite(f.store.db,namespaceKey(ns),pub,source);
 const attribute=pub.attributes[0];
 expect((await browser("sources",`subjectId=${attribute.subjectId}`).sources("attr")).sources.some(s=>s.sourceId===source.id)).toBe(true);
 expect(await new ProvenanceBrowser(retrieval,[{...ns,projectId:"other"}],parseQuery(new URL(`http://local/?edgeId=${edge}`),"sources"),()=>true,async()=>[]).sources("other")).toMatchObject({sources:[]});
 }finally{f.close();}
});

test("revoked subject membership cannot borrow another live edge's event sources",async()=>{
 const f=fixture();try {
 let subject="",revoked="";
 for(const run of ["a","b"]) {
  const source=f.queue.source(f.queue.status(ns,f.add(run)));
  const pub=await compileV5(f.queue,fixtureModel(),ns,source,new AbortController().signal);
  const edge=run==="a" ? pub.edges[0]:pub.edges.find(e=>e.fromSubjectId!==subject && e.toSubjectId!==subject)!;
  if(run==="a"){subject=edge.fromSubjectId;revoked=source.id;}
  writeV5GraphSqlite(f.store.db,namespaceKey(ns),{...pub,knowledge:undefined,events:[{...pub.events[0],eventId:"shared_event"}],edges:[{...edge,eventId:"shared_event"}],memberships:[],attributes:[]},source);
 }
 const read=()=>new ProvenanceBrowser(new V2RetrievalStore(f.store),[ns],parseQuery(new URL(`http://local/?subjectId=${subject}`),"sources"),()=>true,async()=>[]).sources("subject");
 expect((await read()).sources).toHaveLength(2);
 f.queue.revoke(ns,revoked);expect((await read()).sources).toEqual([]);
 }finally{f.close();}
});
