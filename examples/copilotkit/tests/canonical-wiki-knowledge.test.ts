import {SessionIngestor} from "../server/graph/session-ingestor";
import {snapshot as sessionSnapshot} from "./fixtures/session-snapshot";
import {v6Fixture} from "./fixtures/v6-contract";
import { afterEach, describe, expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { WikiStore, namespaceKey } from "../server/graph/wiki-store";
import { PostgresWikiStore } from "../server/graph/postgres-wiki-store";
import { FilesystemGraphObjects } from "../server/graph/objects";
import { DocumentIngestor } from "../server/graph/ingest-queue";
import { PostgresDocumentIngestor } from "../server/graph/postgres-ingest-queue";
import { WikiCompiler, compileGraph, type CompilerLLM } from "../server/graph/compiler";
import { V2RetrievalStore } from "../server/graph/graph-retrieval-store";
import { readCanonicalKnowledge, knowledgeSnapshot, runKnowledgeSteps, snapshotFingerprint, buildCanonicalKnowledge } from "../server/graph/canonical-wiki-knowledge";
import { repairCanonicalKnowledge } from "../server/graph/canonical-wiki-repair";
import { rewriteMergedWiki } from "../server/graph/dreaming-rewriter";
import { DreamingMerger } from "../server/graph/dreaming-merger";
import { WikiGraphProvider } from "../server/graph/provider";
import { EventExpander } from "../server/graph/event-expander";
import { QueryParser } from "../server/graph/query-parser";
import { createGraphMemory } from "../server/graph-memory";
import { ContextAssembler } from "../server/memory/assembler";
import { assembleV4Context } from "../server/memory/context-builder";
import type { Namespace } from "../server/graph/types";
import type { MergeDecisionRecord } from "../server/graph/graph-types";

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { while (cleanups.length) await cleanups.pop()!(); });
const database = process.env.HERMES_AGUI_TEST_RUNTIME_DATABASE_URL;
const signal = () => AbortSignal.timeout(15000);
const content1 = "FeatureHub manages Feature Flags. Event-driven architecture. 2026-12-15 v2.1.";
const content2 = "FH means FeatureHub. Manages feature flags. 2026-12-17 v2.0.";
const parser: CompilerLLM = { async json(stage, data: any) {
  if (stage !== "ingest-parser") throw new Error(`Unexpected task ${stage}`);
  const second = String(data.content??data.messages?.find((m:any)=>m.role==="user")?.content).startsWith("FH");
  return v6Fixture({events:[{ref:"observation",title:"Version observation",summary:second ? "2026-12-17 v2.0" : "2026-12-15 v2.1"}],wikis:[{ref:"w",name:second ? "FH" : "FeatureHub",type:"system",identity:second ? "FeatureHub alias" : "Feature Flag platform",aliases:second ? ["FeatureHub"] : [],quote:second ? "FH means FeatureHub" : "FeatureHub manages Feature Flags",attributes:second ? [{kind:"background",text:"Responsible for feature flags",quote:"Manages feature flags"}] : [{kind:"background",text:"Feature Flag management",quote:"FeatureHub manages Feature Flags"},{kind:"design",text:"Event-driven architecture",quote:"Event-driven architecture"}],states:[{property:"deployed_version",value:second ? "v2.0" : "v2.1",timeText:second ? "2026-12-17" : "2026-12-15",quote:second ? "2026-12-17 v2.0" : "2026-12-15 v2.1",certainty:"reported",narrativeRef:"n"}]}],narratives:[{ref:"n",eventRef:"observation",subjectRefs:["w"],text:second ? "2026-12-17 v2.0" : "2026-12-15 v2.1",quote:second ? "2026-12-17 v2.0" : "2026-12-15 v2.1",timeText:second ? "2026-12-17" : "2026-12-15"}]},data);
} };
async function fixture(backend: string) {
  const root = mkdtempSync(join(tmpdir(),"canonical-knowledge-"));
  const ns: Namespace = {principal:"canonical-test",projectId:randomUUID(),botId:"a",visibility:"bot_private"};
  const wiki = backend === "sqlite" ? new WikiStore(root) : new PostgresWikiStore(database!,new FilesystemGraphObjects(root));
  cleanups.push(async () => { await wiki.close(); rmSync(root,{recursive:true,force:true}); });
  const queue = wiki instanceof WikiStore ? new DocumentIngestor(wiki) : new PostgresDocumentIngestor(wiki);
  const store = new V2RetrievalStore(wiki), nsKey = namespaceKey(ns);
  const compiler = new WikiCompiler(queue,parser,30000);
  const add = async (content: string, session=false) => {
    const job = session ? await new SessionIngestor(queue).enqueueSnapshot(sessionSnapshot(ns,[{messageId:"u1",role:"user",content},{messageId:"a1",role:"assistant",content:"Recorded."}],1,"replacement")) : await queue.enqueue(ns,{title:"fixture",mime:"text/plain",content,idempotencyKey:randomUUID()});
    await compiler.runNext(ns);
    expect((await queue.status(ns,job)).state).toBe("completed");
    const source = (await queue.status(ns,job)).source;
    const rows = await store.connection(db => db.rows(`SELECT s.data FROM graph_subjects s JOIN graph_subject_aliases a ON a.ns=s.ns AND a.subject_id=s.subject_id WHERE s.ns=$1 AND a.source_id=$2 LIMIT 1`,[nsKey,source]));
    return {subject:typeof rows[0].data === "string" ? JSON.parse(rows[0].data) : rows[0].data,source};
  };
  const prepare = async (winner: any,loser: any) => {
    const snapshot = (await store.connection(db => runKnowledgeSteps(db,knowledgeSnapshot(nsKey,winner.subjectId,backend === "sqlite",[loser.subjectId]))))!;
    const rewrite = await rewriteMergedWiki({async json(_task,data: any) {
      return {canonicalName:"FeatureHub",aliases:["FH"],summary:"A feature flag platform.",attributeSections:[{kind:"background",text:"Manages Feature Flags",claimRefs:data.claims.filter((c:any) => c.kind === "background").map((c:any) => c.claimRef)},{kind:"design",text:"Event-driven architecture",claimRefs:data.claims.filter((c:any) => c.kind === "design").map((c:any) => c.claimRef)}]};
    }},{winner,loser,attributes:snapshot.attributes,aliases:["FeatureHub","FH"],evidenceFingerprint:snapshotFingerprint(snapshot)},signal());
    const now = new Date().toISOString();
    const decision: MergeDecisionRecord = {decisionId:randomUUID(),pairKey:`${winner.subjectId}::${loser.subjectId}`,leftSubjectId:winner.subjectId,rightSubjectId:loser.subjectId,winnerSubjectId:winner.subjectId,loserSubjectId:loser.subjectId,leftRevision:"l",rightRevision:"r",decision:"same",status:"committed",score:1,verifierFingerprint:"test",reason:"source-backed alias",supportingEvidenceRefs:[],leftEvidenceRefs:[],rightEvidenceRefs:[],createdAt:now,updatedAt:now};
    return {rewrite,decision,merger:new DreamingMerger(store)};
  };
  const retrieve = async (temporal: any = {kind:"current"}) => {
    const provider = new WikiGraphProvider(wiki);
    provider.v4 = new EventExpander(provider.facts,new QueryParser({json:async()=>({subjects:[{ref:"s",name:"FH"}],narratives:[],temporal})}));
    const graph = createGraphMemory({provider,authorize:()=>true});
    const scope = graph.scope({...ns,threadId:"t",runId:"r"});
    const result = await graph.v4Query(scope,temporal.originalText ? `FH version as of ${temporal.originalText}` : "FH version",undefined,signal());
    expect(result.status).toBe("ok");
    if (result.status !== "ok") throw new Error("Missing Net");
    const context = assembleV4Context(result.net,{status:"skipped",story:"",eventRefs:[],wikiRefs:[]},scope,new ContextAssembler(8192));
    return {net:result.net,context};
  };
  return {wiki,queue,store,ns,nsKey,add,prepare,retrieve};
}

for (const backend of ["sqlite","postgres"]) describe.skipIf(backend === "postgres" && !database)(`${backend}: canonical Wiki contract`,() => {
  test("FeatureHub: initial -> semantic merge -> single context -> temporal view -> revoke rebuild",async () => {
    const f = await fixture(backend), a = await f.add(content1),b = await f.add(content2);
    expect((await readCanonicalKnowledge(f.store,f.ns,a.subject.subjectId))!.knowledge.attributes).toHaveLength(2);
    expect((await readCanonicalKnowledge(f.store,f.ns,b.subject.subjectId))!.knowledge.stateRefs).toHaveLength(1);
    const prepared = await f.prepare(a.subject,b.subject);
    await prepared.merger.commitMerge(f.ns,prepared.decision,a.subject,b.subject,prepared.rewrite);
    const merged = (await readCanonicalKnowledge(f.store,f.ns,b.subject.subjectId))!;
    expect(merged.knowledge.subjectId).toBe(a.subject.subjectId);
    expect(merged.knowledge.attributes).toHaveLength(2);
    expect(merged.knowledge.attributes.find(a => a.kind === "background")!.claimRefs).toHaveLength(2);
    expect(merged.snapshot.attributes).toHaveLength(3);
    expect(merged.knowledge.stateRefs).toHaveLength(2);
    expect(await f.store.connection(db => db.rows(`SELECT canonical_subject_id FROM graph_canonical_wiki_knowledge WHERE ns=$1`,[f.nsKey]))).toHaveLength(1);
    const page = await f.wiki.active(f.nsKey,a.subject.wikiPageId);
    expect((await f.wiki.read(page as never)).body.match(/Manages Feature Flags/g)).toHaveLength(1);
    expect(await f.wiki.canonicalPage(f.ns,b.subject.wikiPageId)).toBe(a.subject.wikiPageId);
    const {net,context} = await f.retrieve();
    expect(net.events).toEqual([]);
    expect(net.subjectKnowledge).toHaveLength(1);
    expect(net.subjectKnowledge[0].revision).toBe(merged.knowledge.revision);
    const background = net.subjectKnowledge[0].attributes.find(a => a.kind === "background")!;
    expect(background.evidenceRefs).toHaveLength(2);
    expect(context.records.map(r => r.content).join("\n").match(/Manages Feature Flags/g)).toHaveLength(1);
    expect(net.subjectKnowledge[0].states.find(s => s.view === "latest")!.value).toBe("v2.0");
    const asOf = await f.retrieve({kind:"as_of",originalText:"2026-12-16"});
    expect(asOf.net.subjectKnowledge[0].states.some(s => s.value === "v2.0")).toBe(false);
    await f.queue.revoke(f.ns,b.source);
    const after = (await readCanonicalKnowledge(f.store,f.ns,a.subject.subjectId))!;
    expect(after.knowledge.summary).toBeUndefined();
    expect(after.snapshot.attributes).toHaveLength(2);
    expect(after.snapshot.states.map(s => s.value)).toEqual(["v2.1"]);
    expect(after.knowledge.revision).not.toBe(merged.knowledge.revision);
  });

  test("Snapshot supersede after cross-source Dreaming merge preserves the other source claims",async()=>{
    const f=await fixture(backend),a=await f.add(content1,true),b=await f.add(content2),p=await f.prepare(a.subject,b.subject);
    await p.merger.commitMerge(f.ns,p.decision,a.subject,b.subject,p.rewrite);
    const v2=await new SessionIngestor(f.queue).enqueueSnapshot(sessionSnapshot(f.ns,[{messageId:"u2",role:"user",content:"No new retained knowledge."},{messageId:"a2",role:"assistant",content:"Recorded."}],2,"replacement"));
    await new WikiCompiler(f.queue,{json:async()=>({evidence:[],events:[],wikis:[]})}).processJob(f.ns,v2);
    expect((await f.queue.status(f.ns,v2)).state).toBe("completed");
    const surviving=await readCanonicalKnowledge(f.store,f.ns,b.subject.subjectId);
    expect(surviving?.snapshot.attributes).toHaveLength(1);
    expect(surviving?.snapshot.states.map(s=>s.value)).toEqual(["v2.0"]);
    expect(surviving?.knowledge.summary).toBeUndefined();
  });

  test("Undo restores independent projections; backfill is bounded/idempotent; missing projection fails closed",async () => {
    const f = await fixture(backend),a = await f.add(content1),b = await f.add(content2),p = await f.prepare(a.subject,b.subject);
    await p.merger.commitMerge(f.ns,p.decision,a.subject,b.subject,p.rewrite);
    expect(await p.merger.undoMerge(f.ns,p.decision.decisionId)).toBe(true);
    for (const [entry,count] of [[a,2],[b,1]] as const) {
      const k = (await readCanonicalKnowledge(f.store,f.ns,entry.subject.subjectId))!.knowledge;
      expect(k.memberIds).toEqual([entry.subject.subjectId]); expect(k.attributes).toHaveLength(count); expect(k.stateRefs).toHaveLength(1); expect(k.summary).toBeUndefined();
    }
    await f.store.connection(db => db.rows(`DELETE FROM graph_canonical_wiki_knowledge WHERE ns=$1`,[f.nsKey]));
    expect(await readCanonicalKnowledge(f.store,f.ns,a.subject.subjectId)).toBeUndefined();
    expect((await f.retrieve()).net.subjectKnowledge).toEqual([]);
    const dry = await repairCanonicalKnowledge(f.store,f.ns,{limit:1});
    expect(dry.eligible).toBe(1); expect(dry.rebuilt).toBe(0); expect(dry.next).toBeTruthy();
    const rebuilt = await repairCanonicalKnowledge(f.store,f.ns,{apply:true});
    expect(rebuilt.failed).toBe(0); expect(rebuilt.rebuilt).toBe(2);
    expect((await repairCanonicalKnowledge(f.store,f.ns,{apply:true})).rebuilt).toBe(0);
  });

  test("three merges preserve flattened member evidence and Undo restores the prior loser cluster",async () => {
    const f = await fixture(backend),a = await f.add(content1),b = await f.add(content2),c = await f.add(content1+" Third source."),d = await f.add(content2+" Fourth source.");
    const ab = await f.prepare(a.subject,b.subject),cd = await f.prepare(c.subject,d.subject);
    await ab.merger.commitMerge(f.ns,ab.decision,a.subject,b.subject,ab.rewrite);
    await cd.merger.commitMerge(f.ns,cd.decision,c.subject,d.subject,cd.rewrite);
    const all = await f.prepare(a.subject,c.subject);
    await all.merger.commitMerge(f.ns,all.decision,a.subject,c.subject,all.rewrite);
    const k = (await readCanonicalKnowledge(f.store,f.ns,d.subject.subjectId))!;
    expect(k.knowledge.memberIds).toHaveLength(4); expect(k.snapshot.attributes).toHaveLength(6); expect(k.knowledge.stateRefs).toHaveLength(4);
    expect(await all.merger.undoMerge(f.ns,all.decision.decisionId)).toBe(true);
    expect((await readCanonicalKnowledge(f.store,f.ns,b.subject.subjectId))!.knowledge.memberIds).toHaveLength(2);
    expect((await readCanonicalKnowledge(f.store,f.ns,d.subject.subjectId))!.knowledge.subjectId).toBe(c.subject.subjectId);
    expect(await cd.merger.undoMerge(f.ns,cd.decision.decisionId)).toBe(true);
    expect((await readCanonicalKnowledge(f.store,f.ns,d.subject.subjectId))!.knowledge.memberIds).toEqual([d.subject.subjectId]);
  });

  test("repair removes historical redirected page pointers without duplicating active Wiki entries",async () => {
    const f = await fixture(backend),a = await f.add(content1),b = await f.add(content2),p = await f.prepare(a.subject,b.subject);
    const loserPage = (await f.wiki.active(f.nsKey,b.subject.wikiPageId))!;
    await p.merger.commitMerge(f.ns,p.decision,a.subject,b.subject,p.rewrite);
    await f.store.connection(db=>db.rows(`INSERT INTO ${backend === "sqlite" ? "pages" : "graph_pages"} (ns,page,revision) VALUES ($1,$2,$3)`,[f.nsKey,b.subject.wikiPageId,loserPage.revision]));
    expect((await repairCanonicalKnowledge(f.store,f.ns)).redirectedPages).toBe(1);
    expect((await repairCanonicalKnowledge(f.store,f.ns,{apply:true})).failed).toBe(0);
    expect(await f.wiki.active(f.nsKey,b.subject.wikiPageId)).toBeUndefined();
    const checked = await repairCanonicalKnowledge(f.store,f.ns);
    expect(checked.redirectedPages).toBe(0); expect(checked.valid).toBe(checked.eligible);
  });

  test("state-only race and revoked dependencies reject stale rewrites; dry run never publishes",async () => {
    const f = await fixture(backend),a = await f.add(content1),b = await f.add(content2),p = await f.prepare(a.subject,b.subject);
    await p.merger.commitMerge(f.ns,{...p.decision,status:"dry_run"},a.subject,b.subject,p.rewrite);
    expect((await readCanonicalKnowledge(f.store,f.ns,a.subject.subjectId))!.knowledge.memberIds).toHaveLength(1);
    const snapshot = (await readCanonicalKnowledge(f.store,f.ns,b.subject.subjectId))!.snapshot;
    const changed = {...snapshot.states[0],evidence:undefined,value:"v3.0"};
    await f.store.connection(db => db.rows(`UPDATE graph_state_claims SET data=$3 WHERE ns=$1 AND state_id=$2`,[f.nsKey,changed.stateId,JSON.stringify(changed)]));
    await expect(p.merger.commitMerge(f.ns,p.decision,a.subject,b.subject,p.rewrite)).rejects.toThrow("CAS conflict");
    expect(await readCanonicalKnowledge(f.store,f.ns,b.subject.subjectId)).toBeUndefined();
    expect(await f.wiki.canonicalPage(f.ns,b.subject.wikiPageId)).toBeUndefined();
    await f.queue.revoke(f.ns,b.source);
    await expect(p.merger.commitMerge(f.ns,p.decision,a.subject,b.subject,p.rewrite)).rejects.toThrow();
    expect((await readCanonicalKnowledge(f.store,f.ns,a.subject.subjectId))!.knowledge.memberIds).toHaveLength(1);
  });

  test("publication callback failure rolls back page, evidence, projection and job completion together",async () => {
    const f = await fixture(backend);
    const id = await f.queue.enqueue(f.ns,{title:"rollback",mime:"text/plain",content:content1,idempotencyKey:randomUUID()});
    const job = (await f.queue.claim(f.ns))!, source = await f.queue.source(job);
    const publication = await compileGraph(f.queue,parser,f.ns,source,signal());
    await expect(Promise.resolve().then(() => f.queue.publish(f.ns,job,publication,()=>{throw new Error("injected failure");}))).rejects.toThrow("injected failure");
    for (const table of ["graph_subjects","graph_canonical_wiki_knowledge","graph_subject_attribute_evidence"]) expect(await f.store.connection(db=>db.rows(`SELECT ns FROM ${table} WHERE ns=$1`,[f.nsKey]))).toEqual([]);
    expect(await f.wiki.active(f.nsKey,publication.subjects[0].wikiPageId)).toBeUndefined();
    expect((await f.queue.status(f.ns,id)).state).toBe("running");
    // Lose the lease only after the graph writer has run: every derived write must still roll back.
    await expect(Promise.resolve().then(() => f.queue.publish(f.ns,{...job,token:"stale-lease"},publication,()=>{}))).rejects.toThrow(/lease|Lease/);
    expect(await f.wiki.active(f.nsKey,publication.subjects[0].wikiPageId)).toBeUndefined();
    expect(await f.store.connection(db=>db.rows(`SELECT ns FROM graph_canonical_wiki_knowledge WHERE ns=$1`,[f.nsKey]))).toEqual([]);
    await f.queue.publish(f.ns,job,publication,()=>{});
    expect((await readCanonicalKnowledge(f.store,f.ns,publication.subjects[0].subjectId))!.knowledge.attributes).toHaveLength(2);
  });

  test("merge failure after redirect/projection writes rolls back the entire page transaction",async () => {
    const f = await fixture(backend),a = await f.add(content1),b = await f.add(content2),p = await f.prepare(a.subject,b.subject);
    const before = (await f.wiki.active(f.nsKey,a.subject.wikiPageId))!.revision;
    const wiki: any = f.wiki,original = wiki.import.bind(wiki);
    wiki.import = (ns: any,inputs: any,callback: any) => original(ns,inputs,backend === "sqlite" ? () => {callback();throw new Error("merge transaction injection");} : async (client: any) => {await callback(client);throw new Error("merge transaction injection");});
    try { await expect(p.merger.commitMerge(f.ns,p.decision,a.subject,b.subject,p.rewrite)).rejects.toThrow("merge transaction injection"); }
    finally {wiki.import = original;}
    expect((await f.wiki.active(f.nsKey,a.subject.wikiPageId))!.revision).toBe(before);
    expect((await readCanonicalKnowledge(f.store,f.ns,b.subject.subjectId))!.knowledge.subjectId).toBe(b.subject.subjectId);
    expect(await f.store.connection(db=>db.rows(`SELECT ns FROM graph_subject_redirects WHERE ns=$1`,[f.nsKey]))).toEqual([]);
    expect(await f.store.connection(db=>db.rows(`SELECT ns FROM graph_merge_decisions WHERE ns=$1`,[f.nsKey]))).toEqual([]);
  });

  test("ACL and source version invalidate full synthesized knowledge, without raw-claim fallback",async () => {
    const f = await fixture(backend),a = await f.add(content1),b = await f.add(content2),p = await f.prepare(a.subject,b.subject);
    await p.merger.commitMerge(f.ns,p.decision,a.subject,b.subject,p.rewrite);
    f.store.retained = () => false;
    expect(await readCanonicalKnowledge(f.store,f.ns,a.subject.subjectId)).toBeUndefined();
    f.store.retained = () => true;
    const next = await f.queue.enqueue(f.ns,{sourceId:b.source,title:"new version",mime:"text/plain",content:"FH means FeatureHub. Manages feature flags. 2026-12-17 v2.0. Updated.",idempotencyKey:randomUUID()});
    expect((await f.queue.status(f.ns,next)).version).toBe(2);
    const k = (await readCanonicalKnowledge(f.store,f.ns,a.subject.subjectId))!.knowledge;
    expect(k.summary).toBeUndefined(); expect(k.stateRefs).toHaveLength(1);
    expect((await readCanonicalKnowledge(f.store,f.ns,a.subject.subjectId))!.snapshot.attributes).toHaveLength(2);
  });
});

test("exact duplicate representatives expand to every original evidence ID",async () => {
  const f = await fixture("sqlite"),a = await f.add(content1),b = await f.add(content2);
  const s = (await f.store.connection(db => runKnowledgeSteps(db,knowledgeSnapshot(f.nsKey,a.subject.subjectId,true,[b.subject.subjectId]))))!;
  s.attributes = s.attributes.filter(a => a.kind === "background").map(a=>({...a,text:"Same text"}));
  const rewrite = await rewriteMergedWiki({json:async (_stage,data:any)=>({canonicalName:"FeatureHub",aliases:["FH"],summary:"Platform.",attributeSections:[{kind:"background",text:"Same text",claimRefs:[data.claims[0].claimRef]}]})},{winner:a.subject,loser:b.subject,attributes:s.attributes,aliases:["FH","FeatureHub"]},signal());
  expect(rewrite.output.attributeSections[0].claimRefs).toHaveLength(2);
  expect(buildCanonicalKnowledge(s,rewrite).attributes[0].claimRefs).toHaveLength(2);
});


test("SQLite additive schema upgrade/backfill and Graph-only reset preserve raw evidence sources",async () => {
  const f = await fixture("sqlite"),a = await f.add(content1),wiki = f.wiki as WikiStore;
  const {resetSqliteGraphDerived} = await import("../server/storage/graph-reset");
  wiki.db.exec("DROP TABLE graph_canonical_wiki_knowledge");
  new DocumentIngestor(wiki); // upgrade an existing populated Wiki, not a fresh data reset
  expect((await repairCanonicalKnowledge(f.store,f.ns,{apply:true})).rebuilt).toBe(1);
  expect((await readCanonicalKnowledge(f.store,f.ns,a.subject.subjectId))!.snapshot.attributes).toHaveLength(2);
  const reset = resetSqliteGraphDerived(wiki.db,{apply:true});
  expect(reset.deletedCounts.graph_canonical_wiki_knowledge).toBe(1);
  expect(wiki.db.prepare("SELECT id FROM document_sources WHERE ns=?").all(f.nsKey)).toHaveLength(1);
});
