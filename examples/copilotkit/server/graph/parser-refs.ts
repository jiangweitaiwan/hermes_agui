import { ValidationError, result, issue, type IssueCode } from "../llm/validation/pipeline";
import type { V6ParserOutput } from "../llm/schema/v6-parser";
function invalid(code: IssueCode = "REF_INVALID"): never { throw new ValidationError(result("ingest-parser", [issue("ingest-parser", "domain", code)])); }
/** Validate unfiltered structure first: quote exclusion must never conceal malformed refs or time. */
export function validateParserRefs(raw: V6ParserOutput) {
  const refs = [...raw.evidence.map(e=>e.ref),...raw.wikis.map(w=>w.ref),...raw.events.flatMap(e=>[e.ref,...e.facts.map(f=>f.ref)])];
  if(new Set(refs).size!==refs.length || raw.events.reduce((n,e)=>n+e.facts.length,0)>96 || raw.wikis.reduce((n,w)=>n+w.attributes.length,0)>96 || raw.wikis.reduce((n,w)=>n+w.states.length,0)>96)invalid();
  const evidence = new Map(raw.evidence.map(e=>[e.ref,e]));
  const wikis = new Map(raw.wikis.map(w=>[w.ref,w]));
  const events = new Map(raw.events.map(e=>[e.ref,e]));
  const checkEvidence=(r:string[])=>{if(new Set(r).size!==r.length||r.some(x=>!evidence.has(x)))invalid();};
  const checkTime=(item:{timeText?:string; evidenceRefs:string[]})=>{if(item.timeText&&!item.evidenceRefs.some(r=>evidence.get(r)!.quote.includes(item.timeText!)))invalid("TEMPORAL_INVALID");};
  const prior = new Set<string>();
  for(const e of raw.events){
    checkEvidence(e.evidenceRefs);checkTime(e);
    if(new Set(e.subjectRefs).size!==e.subjectRefs.length||e.subjectRefs.some(s=>!wikis.has(s)))invalid();
    if(e.anchorRef&&!prior.has(e.anchorRef))invalid("TEMPORAL_INVALID");
    const anchors = new Set(prior);anchors.add(e.ref);
    for(const f of e.facts){
      checkEvidence(f.evidenceRefs);checkTime(f);
      if(f.fromRef===f.toRef||![f.fromRef,f.toRef].every(s=>e.subjectRefs.includes(s)))invalid();
      if(f.anchorRef&&!anchors.has(f.anchorRef))invalid("TEMPORAL_INVALID");
      anchors.add(f.ref);
    }
    prior.add(e.ref);
  }
  for(const w of raw.wikis){
    checkEvidence(w.evidenceRefs);
    const seen = new Set([w.ref]);let parent=w.parentRef;
    while(parent){if(seen.has(parent)||!wikis.has(parent))invalid();seen.add(parent);parent=wikis.get(parent)!.parentRef;}
    for(const a of w.attributes)checkEvidence(a.evidenceRefs);
    for(const s of w.states){
      checkEvidence(s.evidenceRefs);checkTime(s);
      const event=events.get(s.eventRef);
      if(!event||!event.subjectRefs.includes(w.ref))invalid();
      if(s.anchorRef&&s.anchorRef!==s.eventRef&&!raw.events.slice(0,raw.events.indexOf(event)).some(e=>e.ref===s.anchorRef))invalid("TEMPORAL_INVALID");
    }
  }
}
