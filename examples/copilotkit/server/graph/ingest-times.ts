import type {V6ParserOutput} from "../llm/schema/v6-parser";
import type {RawSource} from "./ingest-queue";
import type {MemoryEvent} from "./graph-types";
import {resolveTime} from "./temporal-resolver";
import {ValidationError,result,issue} from "../llm/validation/pipeline";
export const stateTimeKey=(wiki:string,index:number)=>`${wiki}:state:${index}`;
/** Validate ALL draft times before optional claim exclusion; never use ingestion time. */
export function resolveDraftTimes(raw:V6ParserOutput,source:RawSource){
 const times=new Map<string,MemoryEvent["time"]>();
 const evidence=new Map(raw.evidence.map(e=>[e.ref,e]));
 const resolve=(item:{timeText?:string;anchorRef?:string;evidenceRefs:string[]},fallback?:MemoryEvent["time"])=>{
  if(!item.timeText)return fallback??{timePrecision:"unknown" as const,confidence:"uncertain" as const};
  const anchor=item.anchorRef?times.get(item.anchorRef)?.occurredFrom:undefined;
  if(item.anchorRef&&!anchor)return {timePrecision:"relative" as const,confidence:"uncertain" as const,originalTimeText:item.timeText};
  const message=source.evidence?.messages?.find(m=>m.messageId===evidence.get(item.evidenceRefs[0])?.messageId);
  return resolveTime(item.timeText,message?.timestamp?{instant:message.timestamp,timezone:"UTC"}:source.referenceTime,anchor);
 };
 for(const e of raw.events){times.set(e.ref,resolve(e));for(const f of e.facts)times.set(f.ref,resolve(f,times.get(e.ref)));}
 for(const w of raw.wikis)for(const [i,s]of w.states.entries()){
  const event=times.get(s.eventRef)!,time=resolve(s,event);times.set(stateTimeKey(w.ref,i),time);
  if(time.confidence==="certain"&&event.confidence==="certain"&&time.occurredFrom&&event.occurredFrom){
   const end=(t:typeof time)=>Date.parse(t.occurredTo??t.occurredFrom!)+(t.timePrecision==="day"?86400000-1:0);
   if(Date.parse(time.occurredFrom)>end(event)||end(time)<Date.parse(event.occurredFrom))throw new ValidationError(result("ingest-parser",[issue("ingest-parser","domain","TEMPORAL_INVALID")]));
  }
 }
 return times;
}
