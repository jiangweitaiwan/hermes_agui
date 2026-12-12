import type { RawSource } from "../../graph/ingest-queue";
import type { Parsed } from "../../graph/parser";
import { issue, result, type Issue } from "./pipeline";
/** JavaScript offsets are UTF-16 code units, including astral characters. */
export function validateSpan(source:RawSource,item:{quote:string;position:number},stage="v2-parser") {
  const valid=Number.isSafeInteger(item.position)&&item.position>=0&&item.quote.length>0&&utf16Boundary(source.content,item.position)&&utf16Boundary(source.content,item.position+item.quote.length)&&source.content.slice(item.position,item.position+item.quote.length)===item.quote;
  return result(stage,valid?[]:[issue(stage,"evidence","SPAN_INVALID")]);
}
export function validateParsed(source:RawSource,parsed:Parsed) {
  const stage="v2-parser",issues:Issue[]=[];
  const refs=new Set(parsed.subjects.map(s=>s.ref));
  for(const item of [...parsed.subjects,...parsed.narratives,...parsed.stableAttributes])issues.push(...validateSpan(source,item).issues);
  if(refs.size!==parsed.subjects.length||new Set(parsed.narratives.map(n=>n.ref)).size!==parsed.narratives.length)issues.push(issue(stage,"domain","REF_INVALID"));
  for(const n of parsed.narratives){
    if(n.subjectRefs.some(r=>!refs.has(r)))issues.push(issue(stage,"domain","REF_INVALID"));
    if(n.timeText && !n.quote.includes(n.timeText))issues.push(issue(stage,"domain","TEMPORAL_INVALID"));
    if(n.anchorRef===n.ref || (n.anchorRef && !parsed.narratives.some(a=>a.ref===n.anchorRef)))issues.push(issue(stage,"domain","TEMPORAL_INVALID"));

  }
  for(const a of parsed.stableAttributes){
    if(!refs.has(a.subjectRef))issues.push(issue(stage,"domain","REF_INVALID"));
  }
  return result(stage,issues,["evidence","domain"]);
}

function utf16Boundary(text:string,position:number):boolean {
  const before=text.charCodeAt(position-1),after=text.charCodeAt(position);
  return !(before>=0xd800&&before<=0xdbff&&after>=0xdc00&&after<=0xdfff);
}
