import { expect, test } from "vitest";
import { randomUUID } from "node:crypto";
import { resolveQuote } from "../server/graph/quote-resolver";
import { validateV5ParserCandidate } from "../server/graph/ingest-parser";
import { assembleV5Events } from "../server/graph/relation-abstractor";
import { compileV5 } from "../server/graph/compiler";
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
test("synthetic Agentic UI: 2 wikis / 10 attributes retain six, expose four exclusions at original indices", async () => {
 const raw = { events: [], wikis: [wiki(), { ...wiki("Agentic UI"), ref: "ui" }].map(w => ({ ...w, attributes: Array.from({length:5}, (_,i) => ({kind:"design",text:`design ${i}`,quote:i<3 ? w.quote : `missing ${i}`})) })), narratives: [] };
 const src = source("FeatureHub and Agentic UI");let artifact: StageArtifact | undefined;
 const artifacts = { list: async () => [], start: async (_:unknown,input:any) => artifact = { ...input,id:randomUUID(),jobId:randomUUID(),attempt:1,status:"running",rawOutput:null,startedAt:new Date().toISOString() }, update: async (_:unknown,a:StageArtifact) => {artifact = structuredClone(a);} } as unknown as StageArtifactStore;
 const parsed = await withStageArtifacts(artifacts, { id:randomUUID(),ns:"test" } as Job,"fixture", () => ingestStage("parser",src,{},() => validateV5ParserCandidate(raw,src)));
 expect(parsed.wikis).toHaveLength(2);expect(parsed.wikis.flatMap(w => w.attributes)).toHaveLength(6);
 expect(artifact?.validation?.verdict).toBe("accepted");
 expect(artifact?.validation?.diagnostics?.filter(d => d.disposition === "excluded").map(d=>d.path)).toEqual(["wikis[0].attributes[3].evidence","wikis[0].attributes[4].evidence","wikis[1].attributes[3].evidence","wikis[1].attributes[4].evidence"]);
 expect(artifact?.normalizedOutput).toEqual(parsed);expect(artifact?.checkpoint).toEqual(parsed);
});
test("synthetic presentation failures repair all four attributes to original slices", async () => {
 const src = source("**FeatureHub** uses TTL\n\nAgentic UI：穩定。");
 const raw = { events: [], wikis: [wiki(), {...wiki("Agentic UI"),ref:"ui"}].map(w=>({...w,attributes:Array.from({length:5},(_,i)=>({kind:"design",text:"design",quote:i<3?w.quote:w.ref==="fh"?"FeatureHub uses TTL":"Agentic UI:穩定."}))})),narratives:[] };
 expect((await validateV5ParserCandidate(raw,src)).wikis.flatMap(w=>w.attributes)).toHaveLength(10);
});
test("invalid original refs/times cannot be hidden by exclusion; old schema requires regeneration", async () => {
 const raw = incident();raw.wikis[0].states[0].quote="missing";raw.wikis[0].states[0].narrativeRef="foreign";
 await expect(validateV5ParserCandidate(raw,rawIncident())).rejects.toThrow("REF_INVALID");
 const orphan=incident();orphan.events.push({ref:"orphan",title:"orphan",summary:"orphan"});
 await expect(validateV5ParserCandidate(orphan,rawIncident())).rejects.toThrow("REF_INVALID");
 const unsupported=incident();unsupported.narratives[0].timeText="2099/01/01";
 await expect(validateV5ParserCandidate(unsupported,rawIncident())).rejects.toThrow("TEMPORAL_INVALID");
 const missingRoot=incident();missingRoot.wikis[0].quote="missing";
 await expect(validateV5ParserCandidate(missingRoot,rawIncident())).rejects.toThrow("SPAN_INVALID");
 const old=incident();delete (old as any).events;await expect(validateV5ParserCandidate(old,rawIncident())).rejects.toThrow();
});
test("summary/time independent of narrative order; full narrative remains context", async () => {
 const src=rawIncident(),raw=incident(),parsed=await validateV5ParserCandidate(raw,src);
 const subject=SubjectSchema.parse({subjectId:"fh",canonicalName:"FeatureHub",type:"system",wikiPageId:"p",sectionKey:"fh",identityKey:"fh",aliases:[]});
 const a=assembleV5Events(parsed,new Map([["fh",subject]]),src,undefined), b=assembleV5Events({...parsed,narratives:[...parsed.narratives].reverse()},new Map([["fh",subject]]),src,undefined);
 expect(a.events[0].summary).toBe(raw.events[0].summary);expect(b.events[0].time).toEqual(a.events[0].time);
 expect(a.events[0].time).toMatchObject({occurredFrom:"2026-12-20T00:00:00.000Z",occurredTo:"2026-12-21T00:00:00.000Z",confidence:"uncertain"});
 expect(eventNarrative(a.events[0])).toContain(raw.narratives[1].text);
 expect(eventEmbeddingText(a.events[0])).toContain(raw.events[0].summary);
 expect(eventEmbeddingText({...a.events[0],narrative:"SECRET NARRATIVE"})).not.toContain("SECRET NARRATIVE");
});
test("single-subject event skips Abstractor; states preserve separate observation dates and event IDs", async () => {
 const calls:string[]=[];
 const publication=await compileV5({current:async()=>undefined} as unknown as IngestStore,{json:async(stage)=>{calls.push(stage);return incident();}},{principal:"u",projectId:"p",botId:"b",visibility:"bot_private"},rawIncident(),new AbortController().signal);
 expect(calls).toEqual(["ingest-parser"]);expect(publication.events).toHaveLength(1);expect(publication.edges).toHaveLength(0);
 expect(publication.states?.map(s=>s.time.occurredFrom)).toEqual(["2026-12-20T00:00:00.000Z","2026-12-21T00:00:00.000Z"]);
 expect(publication.states?.every(s=>s.eventId===publication.events[0].eventId)).toBe(true);
});

test("parallel same-day occurrences retain distinct events, state history and edges; same-event duplicates dedup", async () => {
 const raw=incident();raw.events.push({...raw.events[0],ref:"e2"});
 raw.narratives[1]={...raw.narratives[0],ref:"n2",eventRef:"e2"};
 raw.wikis[0].states[1]={...raw.wikis[0].states[0],narrativeRef:"n2"};
 raw.wikis.push({...wiki("Alice"),ref:"alice",name:"Alice",states:[]});
 raw.narratives.forEach(n=>n.subjectRefs.push("alice"));
 const calls:string[]=[];
 const pub=await compileV5({current:async()=>undefined} as unknown as IngestStore,{json:async(stage)=>{
  calls.push(stage);if(stage==="ingest-parser")return raw;
  const edge=(narrativeRef:string)=>({narrativeRef,fromRef:"alice",toRef:"fh",relationType:"action",relationLabel:"observed",description:"Alice observed FeatureHub v2.1 latency",certainty:"reported"});
  return {edges:[edge("n1"),edge("n1"),edge("n2")]};
 }},{principal:"u",projectId:"p",botId:"b",visibility:"bot_private"},rawIncident(),new AbortController().signal);
 expect(calls).toEqual(["ingest-parser","ingest-abstractor"]);
 expect(pub.events).toHaveLength(2);expect(pub.edges).toHaveLength(2);
 expect(new Set(pub.edges.map(e=>e.eventId)).size).toBe(2);
 expect(new Set(pub.states?.map(s=>s.stateId)).size).toBe(2);
});
test("unknown observation time stays unknown, independent of recordedAt",async()=>{
 const raw=incident();raw.events=raw.events.slice(0,1);raw.narratives=raw.narratives.slice(0,1);raw.narratives[0].timeText="";
 raw.narratives[0].quote="FeatureHub v2.1";raw.wikis[0].states=raw.wikis[0].states.slice(0,1);
 const pub=await compileV5({current:async()=>undefined} as unknown as IngestStore,{json:async()=>raw},{principal:"u",projectId:"p",botId:"b",visibility:"bot_private"},source("FeatureHub v2.1"),new AbortController().signal);
 expect(pub.states?.[0].time).toMatchObject({timePrecision:"unknown",confidence:"uncertain"});
 expect(pub.states?.[0].time.occurredFrom).toBeUndefined();expect(pub.states?.[0].eventId).toBe(pub.events[0].eventId);
});
test("explicit supported state time outside complete known event bounds is rejected",async()=>{
 const raw=incident();raw.narratives=raw.narratives.slice(0,1);raw.wikis[0].states=raw.wikis[0].states.slice(0,1);
 raw.narratives[0].quote="2026/12/20 FeatureHub v2.1; prior 2026/12/10 observation";
 Object.assign(raw.wikis[0].states[0],{timeText:"2026/12/10"});
 await expect(compileV5({current:async()=>undefined} as unknown as IngestStore,{json:async()=>raw},{principal:"u",projectId:"p",botId:"b",visibility:"bot_private"},source(raw.narratives[0].quote),new AbortController().signal)).rejects.toThrow("TEMPORAL_INVALID");
});

test("accepted claim filtering persists only exact original spans into SQLite and retains immutable raw artifact",async()=>{
 const {mkdtempSync,rmSync}=await import("node:fs"),{tmpdir}=await import("node:os"),{join}=await import("node:path");
 const {WikiStore}=await import("../server/graph/wiki-store"),{DocumentIngestor}=await import("../server/graph/ingest-queue"),{WikiCompiler}=await import("../server/graph/compiler"),{captureGeneration}=await import("../server/llm/generation");
 const root=mkdtempSync(join(tmpdir(),"event-first-evidence-")),store=new WikiStore(root),queue=new DocumentIngestor(store);
 const ns={principal:"owner",projectId:"test",botId:"b",visibility:"bot_private" as const};
 const content="**FeatureHub** uses TTL; Agentic UI uses components";
 const raw={events:[],wikis:[wiki(),{...wiki("Agentic UI"),ref:"ui",name:"Agentic UI"}].map(w=>({...w,attributes:Array.from({length:5},(_,i)=>({kind:"design",text:`grounded property ${i}`,quote:i<3?w.quote:"missing property"}))})),narratives:[]};
 try {
  const job=queue.enqueue(ns,{title:"Synthetic Agentic UI",content,mime:"text/markdown",idempotencyKey:randomUUID()});
  await new WikiCompiler(queue,{json:async()=>{await captureGeneration(JSON.stringify(raw),{provider:"fixture",model:"synthetic",durationMs:1});return raw;}}).processJob(ns,job);
  expect(queue.status(ns,job).state).toBe("completed");
  expect(await queue.graphSubjects(ns)).toHaveLength(2);
  const rows=store.db.prepare("SELECT data FROM graph_subject_attribute_evidence").all();expect(rows).toHaveLength(6);
  for(const row of rows){const ev=JSON.parse(String(row.data)).evidence;expect(ev.position).toBeGreaterThanOrEqual(0);expect(content.slice(ev.position,ev.position+ev.quote.length)).toBe(ev.quote);}
  const parser=(await queue.artifacts.list(job)).find(a=>a.stage==="parser")!;
  expect(parser.rawOutput).toBe(JSON.stringify(raw));expect(parser.validation?.evidenceCounts?.attribute).toEqual({exact:6,normalized:0,excluded:4});
 }finally{store.close();rmSync(root,{recursive:true,force:true});}
});
