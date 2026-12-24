import type {V6ParserOutput} from "../../server/llm/schema/v6-parser";
/** Test-fixture authoring helper only. It converts declared fixture claims, never infers relations. */
export function v6Fixture(raw:any,data:any={},relations:any[]=[]):V6ParserOutput {
 if(raw.evidence)return structuredClone(raw);
 const evidence:any[]=[],seen=new Map<string,string>();
 const quote=(text:string)=>{
  const message=data.messages?.find((m:any)=>m.content.includes(text));
  const content=message?.content??data.content;
  if(content&&text&&content.indexOf(text)!==content.lastIndexOf(text))text=content;
  const key=JSON.stringify([message?.messageId,text]);let ref=seen.get(key);
  if(!ref){ref=`q${evidence.length+1}`;seen.set(key,ref);evidence.push({ref,quote:text,...(message?{messageId:message.messageId}:{})});}
  return ref;
 };
 const narratives=raw.narratives??[];
 const wikis=(raw.wikis??[]).map((w:any)=>{
  const {quote:q,position:_,attributes,states,...identity}=w;
  return {...identity,aliases:w.aliases??[],evidenceRefs:[quote(q)],attributes:attributes.map((a:any)=>({kind:a.kind,text:a.text,evidenceRefs:[quote(a.quote)]})),states:states.map((s:any)=>{const n=narratives.find((n:any)=>n.ref===s.narrativeRef);return {property:s.property,value:s.value,scope:s.scope,eventRef:s.eventRef??n?.eventRef??"missing",timeText:s.timeText||undefined,certainty:s.certainty,evidenceRefs:[...new Set([quote(s.quote),...(n?[quote(n.quote)]:[])])]};})};
 });
 const events=(raw.events??[]).map((e:any)=>{
  const members=narratives.filter((n:any)=>n.eventRef===e.ref);
  const facts=relations.filter(r=>members.some((n:any)=>n.ref===r.narrativeRef)).map((r,i)=>{
   const n=members.find((n:any)=>n.ref===r.narrativeRef);
   const anchored=n.anchorRef?narratives.find((x:any)=>x.ref===n.anchorRef):undefined;
   return {ref:`f_${r.narrativeRef}_${i}`,fromRef:r.fromRef,toRef:r.toRef,relation:r.relationLabel??r.relation,text:r.description,relationType:r.relationType,certainty:r.certainty,timeText:n.timeText||undefined,...(anchored?{anchorRef:anchored.eventRef}:{}),evidenceRefs:[quote(n.quote)]};
  });
  return {ref:e.ref,title:e.title,summary:e.summary,subjectRefs:[...new Set(members.flatMap((n:any)=>n.subjectRefs))],timeText:members[0]?.timeText||undefined,evidenceRefs:members.map((n:any)=>quote(n.quote)),facts};
 });
 return {evidence,wikis,events};
}
