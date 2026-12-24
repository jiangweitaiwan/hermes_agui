import {deployment,deploymentText} from "./fixtures/v6";
import { expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { resolveQuote } from "../server/graph/quote-resolver";
import { validateParserCandidate } from "../server/graph/ingest-parser";
import { compileGraph } from "../server/graph/compiler";
import { eventEmbeddingText, eventNarrative } from "../server/graph/event-embedding";
import { withStageArtifacts, ingestStage } from "../server/graph/stage-runtime";
import { SubjectSchema } from "../server/graph/graph-types";
import type { RawSource, Job } from "../server/graph/ingest-queue";
import type { StageArtifact, StageArtifactStore } from "../server/graph/stage-artifact-store";
import type { IngestStore } from "../server/graph/ingest-store";
import { digest } from "../server/graph/wiki-store";
const source = (content: string): RawSource => ({ id: randomUUID(), version: 1, hash: digest(content), title:"Synthetic fixture", content } as RawSource);
const wiki = (quote = "FeatureHub") => ({ ref: "fh", name: "FeatureHub", type: "system", quote, attributes: [], states: [] });
const incident = () => ({
 events: [{ ref: "e", title: "FeatureHub rollback incident", summary: "Alice observed v2.1 latency on 2026/12/20; Bob rolled FeatureHub back to v2.0 on 2026/12/21 and service recovered." }],
 wikis: [{ ...wiki(), states: [
  { property: "version", value: "v2.1", certainty: "reported", quote: "FeatureHub v2.1", narrativeRef: "n1" },
  { property: "version", value: "v2.0", certainty: "reported", quote: "FeatureHub v2.0", narrativeRef: "n2" },
 ] }],
 narratives: [
  { ref: "n1", eventRef: "e", text: "Alice observed FeatureHub v2.1 latency", subjectRefs: ["fh"], timeText: "2026/12/20", quote: "2026/12/20 Alice observed FeatureHub v2.1 latency" },
  { ref: "n2", eventRef: "e", text: "Bob rolled FeatureHub v2.0 back; service recovered", subjectRefs: ["fh"], timeText: "2026/12/21", quote: "2026/12/21 Bob rolled FeatureHub v2.0 back; service recovered" },
 ],
});
const rawIncident = () => source(incident().narratives.map(n => n.quote).join("\n"));
test.each([
 ["😀 FeatureHub", "FeatureHub", "exact"], ["Cafe\u0301", "Café", "normalized"],
 ["Alice\r\n  reported", "Alice reported", "normalized"],
 ["**FeatureHub** uses TTL", "FeatureHub uses TTL", "normalized"], ["狀態：穩定。", "狀態:穩定.", "normalized"],
])("original-span resolution: %s -> %s", (text, quote, match) => {
 const found = resolveQuote(source(text), quote)!;expect(found.match).toBe(match);
 expect(text.slice(found.position, found.position + found.quote.length)).toBe(found.quote);
});
test.each([
 ["**Hub** uses TTL; **Hub** uses TTL", "Hub uses TTL"], ["Alice did not deploy", "Alice deployed"], ["Hub v2.1", "Hub v2.0"],
 ["a * b", "a b"], ["    **Hub** uses TTL", "Hub uses TTL"], ["~~~\n**Hub** uses TTL\n~~~", "Hub uses TTL"], ["a"+" ".repeat(1000)+"b", "a b"], ["`**Hub** uses TTL`", "Hub uses TTL"], ["Alice\n\nreported", "Alice reported"], ["😀", "\ude00"], ["x".repeat(1001), "x".repeat(1001)],
])("rejects ambiguity/semantic changes: %s", (text, quote) => expect(resolveQuote(source(text), quote)).toBeUndefined());
test("session normalization never crosses attribution boundaries", () => {
 expect(resolveQuote({ ...source("Alice\n  deployed"), provenance: {} } as RawSource, "Alice deployed")).toBeUndefined();
});
function claimFixture(){
 const raw=deployment();raw.events=[];raw.wikis.forEach(w=>w.states=[]);
 for(const [i,w] of raw.wikis.entries())w.attributes=Array.from({length:5},(_,j)=>{
  if(j<3)return {kind:"design",text:`property ${i}-${j}`,evidenceRefs:w.evidenceRefs};
  const ref=`missing_${i}_${j}`;raw.evidence.push({ref,quote:`missing property ${i}-${j}`});return {kind:"design",text:`unsupported ${j}`,evidenceRefs:[ref]};
 });
 return raw;
}
test("claim-level missing quotes exclude four claims without hiding invalid structural refs",async()=>{
 const raw=claimFixture(),src=source(deploymentText);
 const parsed=await validateParserCandidate(raw,src);expect(parsed.wikis.flatMap(w=>w.attributes)).toHaveLength(6);
 const bad=claimFixture();bad.wikis[0].parentRef="foreign";await expect(validateParserCandidate(bad,src)).rejects.toThrow("REF_INVALID");
});
test("Event summary is independent of fact order; own fact times preserve chronology",async()=>{
 const raw=deployment();raw.events[0].summary="Alice completed deployment, preserving a full incident description beyond the first fact.";
 const pub=await compileGraph({current:async()=>undefined} as unknown as IngestStore,{json:async()=>raw},{principal:"u",projectId:"p",botId:"b",visibility:"bot_private"},source(deploymentText),new AbortController().signal);
 expect(pub.events[0].summary).toBe(raw.events[0].summary);expect(eventNarrative(pub.events[0])).toContain(raw.events[0].facts[0].text);
 expect(eventEmbeddingText(pub.events[0])).toContain(raw.events[0].summary);
 expect(eventEmbeddingText(pub.events[0])).not.toContain(raw.events[0].facts[0].text+"\n");
});
test("parallel same-day Event Facts and state observations retain independent deterministic IDs",async()=>{
 const raw=deployment();raw.events.push({...raw.events[0],ref:"e2",facts:raw.events[0].facts.map(f=>({...f,ref:"f2"}))});raw.wikis[1].states.push({...raw.wikis[1].states[0],eventRef:"e2"});
 const src=source(deploymentText),ns={principal:"u",projectId:"p",botId:"b",visibility:"bot_private" as const},queue={current:async()=>undefined} as unknown as IngestStore;
 const first=await compileGraph(queue,{json:async()=>raw},ns,src,new AbortController().signal),second=await compileGraph(queue,{json:async()=>raw},ns,src,new AbortController().signal);
 expect(first.events).toHaveLength(2);expect(first.edges).toHaveLength(2);expect(new Set(first.edges.map(e=>e.edgeId)).size).toBe(2);expect(first.evidence).toHaveLength(2);
 expect(second.events.map(e=>e.eventId)).toEqual(first.events.map(e=>e.eventId));expect(second.states?.map(s=>s.stateId)).toEqual(first.states?.map(s=>s.stateId));
});
test("unknown time remains unknown; explicit contradictory state times reject",async()=>{
 const raw=deployment();raw.events[0].timeText=undefined;raw.wikis[1].states[0].timeText=undefined;
 const queue={current:async()=>undefined} as unknown as IngestStore,ns={principal:"u",projectId:"p",botId:"b",visibility:"bot_private" as const};
 const pub=await compileGraph(queue,{json:async()=>raw},ns,source(deploymentText),new AbortController().signal);expect(pub.states?.[0].time.occurredFrom).toBeUndefined();
 const bad=deployment();bad.evidence[1].quote+=" Prior observation 2026-12-10.";bad.wikis[1].states[0].timeText="2026-12-10";
 await expect(compileGraph(queue,{json:async()=>bad},ns,source(deploymentText+" Prior observation 2026-12-10."),new AbortController().signal)).rejects.toThrow("TEMPORAL_INVALID");
});
test("claim filtering preserves provider raw candidate and shared original Evidence exactly once",async()=>{
 const {mkdtempSync,rmSync}=await import("node:fs"),{tmpdir}=await import("node:os"),{join}=await import("node:path");
 const {WikiStore}=await import("../server/graph/wiki-store"),{DocumentIngestor}=await import("../server/graph/ingest-queue"),{WikiCompiler}=await import("../server/graph/compiler");
 const root=mkdtempSync(join(tmpdir(),"v6-claim-filter-")),store=new WikiStore(root),queue=new DocumentIngestor(store),ns={principal:"p",projectId:"p",botId:"b",visibility:"bot_private" as const};
 try{
  const raw=claimFixture(),job=queue.enqueue(ns,{title:"Claims",content:deploymentText,mime:"text/plain",idempotencyKey:"claims"});
  await new WikiCompiler(queue,{json:async()=>raw}).processJob(ns,job);expect(queue.status(ns,job).state).toBe("completed");
  expect(store.db.prepare("SELECT count(*) AS n FROM graph_attribute_claims").get()!.n).toBe(6);expect(store.db.prepare("SELECT count(*) AS n FROM graph_evidence").get()!.n).toBe(2);
  const artifact=(await queue.artifacts.list(job)).find(a=>a.stage==="parser")!;expect(artifact.rawOutput).toBe(JSON.stringify(raw));expect(artifact.validation?.diagnostics?.filter(d=>d.category==="attribute"&&d.disposition==="excluded")).toHaveLength(4);
 }finally{store.close();rmSync(root,{recursive:true,force:true});}
});
