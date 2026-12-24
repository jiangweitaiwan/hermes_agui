import {isDeepStrictEqual} from "node:util";
import { GraphDataSchema, EvidenceSchema, WikiStateClaimSchema, type GraphPublication } from "../../graph/graph-types";
import type { RawSource } from "../../graph/ingest-queue";
import { digest } from "../../graph/wiki-store";
import { validateSpan } from "./evidence";
import { result, issue, type Issue } from "./pipeline";
export function validateIntegrity(p:GraphPublication,source:RawSource){
  const stage="graph_assembly",issues:Issue[]=[];
  const fail=(code:"REF_INVALID"|"SOURCE_CHANGED"|"TEMPORAL_INVALID"="REF_INVALID")=>issues.push(issue(stage,code==="SOURCE_CHANGED"?"evidence":"domain",code));
  if(p.compilerVersion!=="v6"||!GraphDataSchema.safeParse({subjects:p.subjects,attributes:p.attributes,edges:p.edges,events:p.events}).success||!Array.isArray(p.evidence)||p.evidence.length>384||(p.states?.length??0)>96)return result(stage,[issue(stage,"domain","REF_INVALID")]);
  const subjects=new Set(p.subjects.map(s=>s.subjectId)),events=new Map(p.events.map(e=>[e.eventId,e])),ev=new Map(p.evidence.map(e=>[e.evidenceId,e]));
  for(const ids of [p.subjects.map(s=>s.subjectId),p.events.map(e=>e.eventId),p.edges.map(e=>e.edgeId),p.evidence.map(e=>e.evidenceId),p.attributes.map(a=>a.attributeId),(p.states??[]).map(s=>s.stateId)])if(new Set(ids).size!==ids.length)fail();
  const spans=new Set<string>();
  for(const e of p.evidence){
    if(!EvidenceSchema.safeParse(e).success||!e.evidenceId)fail();
    issues.push(...validateSpan(source,e,stage).issues);
    if(e.sourceId!==source.id||e.sourceVersion!==source.version||e.quoteHash!==digest(e.quote))fail("SOURCE_CHANGED");
    const key=JSON.stringify([e.messageId,e.position,e.quote.length]);if(spans.has(key))fail();spans.add(key);
  }
  const time=(t:GraphPublication["events"][number]["time"])=>{if(t.occurredFrom&&t.occurredTo&&Date.parse(t.occurredFrom)>Date.parse(t.occurredTo))fail("TEMPORAL_INVALID");};
  const refs=(r:string[]|undefined)=>{if(!r?.length||new Set(r).size!==r.length||r.some(x=>!ev.has(x)))fail();};
  const expected=new Set<string>();
  for(const e of p.events){
    refs(e.evidenceRefs);time(e.time);
    if(new Set(e.subjectIds).size!==e.subjectIds.length||e.subjectIds.some(s=>!subjects.has(s)))fail();
    for(const s of e.subjectIds)expected.add(`${e.eventId}:${s}`);
    if(new Set(e.facts.map(f=>f.factRef)).size!==e.facts.length)fail();
    for(const f of e.facts){
      refs(f.evidenceRefs);time(f.time);
      if(f.fromSubjectId===f.toSubjectId||![f.fromSubjectId,f.toSubjectId].every(s=>e.subjectIds.includes(s))||f.evidenceRefs.some(r=>!e.evidenceRefs.includes(r)))fail();
      const edges=p.edges.filter(edge=>edge.eventId===e.eventId&&edge.factRef===f.factRef);
      if(edges.length!==1)fail();
      const edge=edges[0];
      if(edge){time(edge.time);if(edge.status!==f.status||edge.evidence.some(e=>!isDeepStrictEqual(e,ev.get(e.evidenceId))))fail();}
      if(edge&&(edge.fromSubjectId!==f.fromSubjectId||edge.toSubjectId!==f.toSubjectId||edge.relation!==f.relation||edge.description!==f.text||!isDeepStrictEqual(edge.time,f.time)||edge.certainty!==f.certainty||edge.relationType!==f.relationType||JSON.stringify(edge.evidence.map(e=>e.evidenceId).sort())!==JSON.stringify([...f.evidenceRefs].sort())))fail();
    }
  }
  if(p.edges.length!==p.events.reduce((n,e)=>n+e.facts.length,0))fail();
  const actual=(p.memberships??[]).map(m=>`${m.eventId}:${m.subjectId}`);
  if(actual.length!==expected.size||new Set(actual).size!==actual.length||actual.some(x=>!expected.has(x)))fail();
  for(const a of [...p.attributes,...p.states??[]]){
    refs(a.evidenceRefs);if(!isDeepStrictEqual(a.evidence,ev.get(a.evidence.evidenceId)))fail();if(!subjects.has(a.subjectId)||!a.evidenceRefs?.includes(a.evidence.evidenceId!))fail();
  }
  for(const s of p.states??[]){if(!WikiStateClaimSchema.safeParse(s).success)fail();const e=events.get(s.eventId!);if(!e?.subjectIds.includes(s.subjectId)||s.evidenceRefs?.some(r=>!e.evidenceRefs.includes(r)))fail();time(s.time);}
  return result(stage,issues,["evidence","domain"]);
}
