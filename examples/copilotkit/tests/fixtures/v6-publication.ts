import type {DatabaseSync} from "node:sqlite";
import {writeGraphSqlite} from "../../server/graph/graph-store";
import type {RawSource} from "../../server/graph/ingest-queue";
import {digest} from "../../server/graph/wiki-store";
/** Author synthetic retrieval fixtures through the SAME strict V6 writer, with explicit edge semantics. */
export function writeFixtureGraph(db:DatabaseSync,ns:string,p:any,source:RawSource){
 const unique=new Map<string,any>();
 const ev=(e:any)=>{const evidenceId=`ev_${digest(JSON.stringify([ns,e.sourceId,e.sourceVersion,e.messageId??null,e.position,e.quote.length])).slice(0,32)}`;const out={...e,evidenceId};unique.set(evidenceId,out);return out;};
 for(const e of p.evidence??[])ev(e);
 for(const edge of p.edges){edge.evidence=edge.evidence.map(ev);edge.factRef??=`fact_${edge.edgeId}`;}
 for(const claim of [...p.attributes,...p.states??[]]){claim.evidence=ev(claim.evidence);claim.evidenceRefs=[claim.evidence.evidenceId];}
 for(const m of p.memberships??[])if(m.evidence)ev(m.evidence);
 if(!unique.size&&p.events.length)ev({sourceId:source.id,sourceVersion:source.version,quote:source.content,quoteHash:digest(source.content),position:0,attribution:"document_reported"});
 for(const event of p.events){
  delete event.narrative;
  const edges=p.edges.filter((e:any)=>e.eventId===event.eventId);
  event.subjectIds=[...new Set([...event.subjectIds??[],...edges.flatMap((e:any)=>[e.fromSubjectId,e.toSubjectId]),...(p.memberships??[]).filter((m:any)=>m.eventId===event.eventId).map((m:any)=>m.subjectId)])];
  event.evidenceRefs=[...unique.keys()].sort();
  event.facts=edges.map((e:any)=>({factRef:e.factRef,fromSubjectId:e.fromSubjectId,toSubjectId:e.toSubjectId,relation:e.relation,text:e.description,time:e.time,certainty:e.certainty,status:e.status,relationType:e.relationType,evidenceRefs:e.evidence.map((x:any)=>x.evidenceId).sort()}));
 }
 p.evidence=[...unique.values()];p.memberships=p.events.flatMap((e:any)=>e.subjectIds.map((subjectId:string)=>({eventId:e.eventId,subjectId})));p.knowledge=undefined;
 return writeGraphSqlite(db,ns,p,source);
}
