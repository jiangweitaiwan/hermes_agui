import {resolveDraftTimes,stateTimeKey} from "./ingest-times";
import type { V6Parsed } from "../llm/schema/v6-parser";
import { evidence } from "./ingest-parser";
import { SubjectSchema, AttributeSchema, WikiStateClaimSchema, normalizeStateProperty, normalizeStateScope, type GraphPublication, type Evidence, type MemoryEvent, type FactEdge } from "./graph-types";
import type { RawSource } from "./ingest-queue";
import { digest, namespaceKey } from "./wiki-store";
import type { Namespace } from "./types";
/** The only graph construction path. No model, global identity matching, or co-occurrence edges. */
export function assembleGraph(ns:Namespace,source:RawSource,parsed:V6Parsed):GraphPublication {
  const key=namespaceKey(ns);
  const id=(kind:string,ref:unknown)=>`${kind}_${digest(JSON.stringify(["v6",key,source.id,source.version,ref])).slice(0,32)}`;
  const evidenceByRef=new Map<string,Evidence>(),unique=new Map<string,Evidence>();
  for(const draft of parsed.evidence){
    const ev=evidence(source,draft);
    const evidenceId=id("ev",[ev.messageId??null,ev.position,ev.quote.length]);
    const record={...ev,evidenceId};unique.set(evidenceId,record);evidenceByRef.set(draft.ref,record);
  }
  const refs=(r:string[])=>[...new Set(r.map(x=>evidenceByRef.get(x)!.evidenceId!))].sort();
  const subjects=parsed.wikis.map(w=>SubjectSchema.parse({subjectId:id("subj",w.ref),canonicalName:w.name,type:w.type,wikiPageId:`page_${id("subj",w.ref)}`,sectionKey:id("subj",w.ref),identityKey:`v6:${id("subj",w.ref)}`,identity:w.identity,aliases:[...new Set(w.aliases.filter(a=>a!==w.name))],...(w.parentRef?{parentSubjectId:id("subj",w.parentRef)}:{})}));
  const subjectId=(ref:string)=>id("subj",ref);
  const times=resolveDraftTimes(parsed,source);
  const events:MemoryEvent[]=[],edges:FactEdge[]=[];
  for(const e of parsed.events){
    const eventId=id("event",e.ref),time=times.get(e.ref)!;
    const facts=e.facts.map(f=>{
      const ft=times.get(f.ref)!;
      return {factRef:id("fact",f.ref),fromSubjectId:subjectId(f.fromRef),toSubjectId:subjectId(f.toRef),relation:f.relation,text:f.text,relationType:f.relationType,time:ft,certainty:f.certainty,status:f.certainty==="disputed"?"disputed" as const:"active" as const,evidenceRefs:refs(f.evidenceRefs)};
    });
    const event={eventId,title:e.title,summary:e.summary,time,subjectIds:e.subjectRefs.map(subjectId),evidenceRefs:refs([...e.evidenceRefs,...e.facts.flatMap(f=>f.evidenceRefs),...parsed.wikis.flatMap(w=>w.states.filter(s=>s.eventRef===e.ref).flatMap(s=>s.evidenceRefs))]),facts};
    events.push(event);
    for(const f of facts){
      const ev=f.evidenceRefs.map(r=>unique.get(r)!);
      // Legacy-shaped read DTO is a projection only; it is never persisted as authority.
      edges.push({edgeId:id("edge",[e.ref,f.factRef]),eventId,factRef:f.factRef,fromSubjectId:f.fromSubjectId,toSubjectId:f.toSubjectId,relation:f.relation,relationLabel:f.relation,relationType:f.relationType,description:f.text,factKind:"event",time:f.time,recordedAt:new Date().toISOString(),certainty:f.certainty,status:f.status,attribution:ev.some(x=>x.attribution==="assistant_unverified")?"assistant_unverified":ev.every(x=>x.attribution==="user_stated")?"user_stated":"document_reported",semanticHash:digest(JSON.stringify([eventId,f.factRef])),evidence:ev});
    }
  }
  const attributes=parsed.wikis.flatMap(w=>w.attributes.map((a,i)=>AttributeSchema.parse({attributeId:id("attr",[w.ref,i]),subjectId:subjectId(w.ref),kind:a.kind,text:a.text,evidenceRefs:refs(a.evidenceRefs),evidence:evidenceByRef.get(a.evidenceRefs[0])!})));
  const states=parsed.wikis.flatMap(w=>w.states.map((s,i)=>{
    const event=events.find(e=>e.eventId===id("event",s.eventRef))!;
    const time=times.get(stateTimeKey(w.ref,i))!;
    return WikiStateClaimSchema.parse({stateId:id("state",[w.ref,i]),subjectId:subjectId(w.ref),property:normalizeStateProperty(s.property),value:s.value,scope:normalizeStateScope(s.scope)||undefined,time,certainty:s.certainty,status:s.certainty==="disputed"?"disputed":"active",eventId:event.eventId,recordedAt:new Date().toISOString(),evidenceRefs:refs(s.evidenceRefs),evidence:evidenceByRef.get(s.evidenceRefs[0])!});
  }));
  return {compilerVersion:"v6",pages:[],subjects,attributes,states,events,edges,evidence:[...unique.values()],memberships:events.flatMap(e=>e.subjectIds.map(subjectId=>({eventId:e.eventId,subjectId})))};
}
