import { test, expect } from "vitest";
import { ParserLLMOutputSchema } from "../server/llm/schema/parser";
import { schemas, outputSchema } from "../server/llm/schema/registry";
import { parseSource, resolveQuotePosition, type Parsed } from "../server/graph/parser";
import { matchSubjects, resolveSubjects } from "../server/graph/subject-matcher";
import type { RawSource } from "../server/graph/ingest-queue";
import type { CompilerLLM } from "../server/graph/compiler";
const signal = () => AbortSignal.timeout(5000);
const source = (content: string) => ({id:"00000000-0000-4000-8000-000000000001",version:1,ns:"private",hash:"a".repeat(64),title:"test",deleted:0,content}) as RawSource;
const output = {
  subjects:[{ref:"bob",name:"Bob",type:"person" as const,quote:"Bob specializes in incident response."}],
  narratives:[{ref:"n",text:"Bob has incident response expertise.",subjectRefs:["bob"],eventRef:"e",quote:"Bob specializes in incident response."}],
  stableAttributes:[{subjectRef:"bob",kind:"expertise" as const,text:"Incident response specialist",quote:"Bob specializes in incident response."}],
};
test("parser normalizes optional fields and UTF-16 evidence while accepting semantic text", async () => {
  const content="😀 Bob specializes in incident response.";
  const parsed=await parseSource({json:async()=>output},source(content),signal());
  expect(parsed.subjects[0]).toMatchObject({position:3,aliases:[],grouping:"independent"});
  expect(parsed.subjects[0].identity).toBeUndefined();
  expect(parsed.narratives[0]).toMatchObject({timeText:"",position:3,text:output.narratives[0].text});
  expect(parsed.stableAttributes[0].text).toBe("Incident response specialist");
  expect(schemas["v2-parser"]).toBe(ParserLLMOutputSchema);
  const schema=outputSchema(ParserLLMOutputSchema) as any;
  expect(schema.properties.subjects.items.properties).not.toHaveProperty("position");
  expect(()=>ParserLLMOutputSchema.parse({...output,subjects:[{...output.subjects[0],position:3}]})).toThrow();
});
test("quote resolution rejects missing, repeated, overlapping and split UTF-16 evidence", async () => {
  expect(resolveQuotePosition("😀 unique", "unique")).toBe(3);
  expect(()=>resolveQuotePosition("Bob. Bob.","Bob")).toThrow("needs_review");
  expect(()=>resolveQuotePosition("aaa","aa")).toThrow("needs_review");
  expect(()=>resolveQuotePosition("Bob","Alice")).toThrow("SPAN_INVALID");
  const raw={...output,subjects:[{...output.subjects[0],quote:"\ude00"}],narratives:[],stableAttributes:[]};
  await expect(parseSource({json:async()=>raw},source("😀"),signal())).rejects.toThrow("SPAN_INVALID");
});
function incoming(identity?:string):Parsed {
  return {subjects:[{ref:"hub",name:"FH",type:"system",identity,aliases:[],grouping:"independent",quote:"FH is the FeatureHub service",position:0}],narratives:[],stableAttributes:[]};
}
const canonical=()=>matchSubjects({...incoming("FeatureHub production service"),subjects:[{...incoming("FeatureHub production service").subjects[0],name:"FeatureHub"}]},[])[0].subject!;
const decide=(decisions:unknown[]):CompilerLLM=>({json:async()=>({decisions})});
test("missing identities never share placeholder keys or auto-match by name", async () => {
  expect(matchSubjects(incoming(),[])[0].status).toBe("unresolved");
  const prior=canonical();
  expect(matchSubjects(incoming(),[prior])[0].status).toBe("unresolved");
  await expect(resolveSubjects(incoming(),[],decide([{ref:"hub",action:"create"}]),signal())).rejects.toThrow("IDENTITY_UNCERTAIN");
  const nameOnly={...incoming("FH")};
  const named=matchSubjects(nameOnly,[])[0].subject!;
  expect(matchSubjects(nameOnly,[named])[0].status).toBe("unresolved");
});
test("semantic matching preserves canonical IDs, key, Wiki, section and aliases", async () => {
  const prior={...canonical(),aliases:["FeatureHub Service"]};
  for(const identity of [undefined,"FH production service"]){
    const input=incoming(identity);
    const matches=await resolveSubjects(input,[prior],decide([{ref:"hub",action:"matched",subjectId:prior.subjectId}]),signal());
    expect(matches[0].subject).toEqual({...prior,aliases:["FeatureHub Service","FH"]});
    expect(input.subjects[0].identity).toBe(identity);
  }
});
test("matcher rejects foreign candidates, duplicate or missing decisions and parent changes", async () => {
  const prior=canonical();
  for(const decisions of [[],[{ref:"hub",action:"matched",subjectId:"foreign"}],[{ref:"hub",action:"unresolved"}],
    [{ref:"hub",action:"matched",subjectId:prior.subjectId},{ref:"hub",action:"create"}]]){
    await expect(resolveSubjects(incoming(),[prior],decide(decisions),signal())).rejects.toThrow();
  }
  await expect(resolveSubjects(incoming(),[{...prior,parentSubjectId:"different-parent"}],decide([{ref:"hub",action:"matched",subjectId:prior.subjectId}]),signal())).rejects.toThrow("parent/type");
});

test("parent grouping is derived with unknown child identity and time references remain structural",async()=>{
  const content="FeatureHub 的本機快取使用 TTL。";
  const raw={subjects:[{ref:"hub",name:"FeatureHub",type:"system",quote:content},
    {ref:"cache",name:"FeatureHub 的快取",type:"component",parentRef:"hub",quote:content}],narratives:[],stableAttributes:[]};
  const parsed=await parseSource({json:async()=>raw},source(content),signal());
  expect(parsed.subjects[1]).toMatchObject({grouping:"component-of",aliases:[],parentRef:"hub"});
  expect(parsed.subjects[1].identity).toBeUndefined();
  const invalid={...output,narratives:[{...output.narratives[0],anchorRef:"missing"}]};
  await expect(parseSource({json:async()=>invalid},source(output.subjects[0].quote),signal())).rejects.toThrow("TEMPORAL_INVALID");
});

test("abstractor maps semantic self edges, state aliases and certainty without changing persisted contracts", async()=>{
  const {abstractRelations}=await import("../server/graph/relation-abstractor");
  const {RelationOutputSchema}=await import("../server/llm/schema/relations");
  const raw=source("Bob specializes in incident response.");
  const parsed=await parseSource({json:async()=>({...output,subjects:[{...output.subjects[0],identity:"Bob"}]})},raw,signal());
  const matches=matchSubjects(parsed,[]);
  const proposal={narrativeRef:"n",fromRef:"bob",toRef:"bob",relationLabel:"supports incident response",description:"Bob has expertise supporting incident response.",factKind:"association",certainty:"inferred"};
  const compile=(extra:Record<string,unknown>={})=>abstractRelations({json:async()=>({edges:[{...proposal,...extra}]})},parsed,matches,raw,undefined,signal());
  const {edges:[edge]}=await compile();
  expect(edge).toMatchObject({fromSubjectId:edge.toSubjectId,relation:"related_to",relationType:"association",factKind:"event",certainty:"inferred",description:proposal.description});
  expect(edge.stateSlotKey).toBeUndefined();
  expect(edge.evidence[0]).toMatchObject({sourceId:raw.id,sourceVersion:1,quote:raw.content,position:0,attribution:"document_reported"});
  expect(edge.time).toMatchObject({timePrecision:"unknown",confidence:"uncertain"});
  const state=(await compile({factKind:"state",stateProperty:"current_version",relationLabel:"deployed_version",certainty:"disputed"})).edges[0];
  expect(state).toMatchObject({relation:"deployed_version",relationType:"state",factKind:"state",stateSlotKey:edge.fromSubjectId+":deployed_version",certainty:"disputed",status:"disputed"});
  const action=(await compile({factKind:"event",relationLabel:"rolled_back"})).edges[0];
  expect(action).toMatchObject({relation:"rolled_back",relationType:"action",factKind:"event"});
  expect(action.semanticHash).not.toBe(edge.semanticHash);
  expect(()=>RelationOutputSchema.parse({edges:[{...proposal,relation:"related_to"}]})).toThrow();
  await expect(compile({stateProperty:"status"})).rejects.toThrow("STATE_EVENT_CONFLICT");
  await expect(compile({fromRef:"foreign"})).rejects.toThrow("REF_INVALID");
  await expect(abstractRelations({json:async()=>({edges:[proposal]})},parsed,matches,
    {...raw,provenance:{} as RawSource["provenance"],evidence:{user:"",confirmed:false,assistants:[raw.content]}},undefined,signal())).rejects.toThrow("ATTRIBUTION_UNCERTAIN");
});

test("temporal views keep inferred/disputed states and associations out of confirmed state and event anchors", async()=>{
  const {temporalView}=await import("../server/graph/temporal-view");
  const {resolveQueryTime}=await import("../server/graph/query-temporal-resolver");
  const {EdgeSchema}=await import("../server/graph/v2-types");
  const base=EdgeSchema.parse({edgeId:"known",fromSubjectId:"bob",toSubjectId:"bob",relation:"related_to",factKind:"state",stateSlotKey:"bob:status",
    time:{timePrecision:"day",confidence:"certain",occurredFrom:"2026-11-01T00:00:00.000Z"},recordedAt:"2026-12-01T00:00:00.000Z",
    certainty:"reported",status:"active",attribution:"document_reported",semanticHash:"a".repeat(64),description:"Bob is available.",
    evidence:[{sourceId:source("").id,sourceVersion:1,quote:"Bob is available.",quoteHash:"b".repeat(64),position:0,attribution:"document_reported"}]});
  for(const certainty of ["inferred","disputed"] as const){
    const speculative={...base,edgeId:certainty,certainty,time:{...base.time,occurredFrom:"2026-11-02T00:00:00.000Z"}};
    for(const intent of [{mode:"current" as const},{mode:"as_of" as const,at:"2026-11-03T00:00:00.000Z"}]){
      const rows=temporalView([base,speculative],intent);
      expect(rows.find(r=>r.edge.edgeId===certainty)).toMatchObject({view:"uncertain",changes:[]});
      expect(rows.find(r=>r.edge.edgeId==="known")?.changes).toEqual([]);
    }
    expect(resolveQueryTime({kind:"after_event",confidence:"uncertain"},undefined,[speculative]).confidence).toBe("uncertain");
  }
  const association={...base,edgeId:"association",factKind:"event" as const,stateSlotKey:undefined,relationType:"association" as const};
  expect(temporalView([base,association],{mode:"current"}).find(r=>r.edge.edgeId==="known")?.view).toBe("latest");
  expect(resolveQueryTime({kind:"after_event",confidence:"uncertain"},undefined,[association]).confidence).toBe("uncertain");
});
