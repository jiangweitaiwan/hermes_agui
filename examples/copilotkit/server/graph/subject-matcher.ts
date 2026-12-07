import { ValidationError, result, issue } from "../llm/validation/pipeline";
import { promptFor } from "../llm/prompts/registry";
import { MatcherDecisionSchema as schema } from "../llm/schema/matcher";
import type { Parsed } from "./parser";
import type { Subject } from "./v2-types";
import { digest } from "./wiki-store";
const normalize = (s: string) => s.normalize("NFKC").trim().toLowerCase();
export interface Match { ref: string; status: "matched" | "create" | "unresolved"; subject?: Subject }
/** Explicit source-supported identity separates homonyms. Ambiguous aliases never collapse identities. */
export function matchSubjects(parsed: Parsed, existing: Subject[], allowCreate = new Set<string>(), selected = new Map<string, Subject>()): Match[] {
  const result = new Map<string, Match>(); const pending = [...parsed.subjects];
  while (pending.length) {
    const index = pending.findIndex(s => !s.parentRef || result.has(s.parentRef));
    if (index < 0) throw new Error("Subject parent cycle");
    const s = pending.splice(index,1)[0];
    const parent = s.parentRef ? result.get(s.parentRef)?.subject : undefined;
    if (s.parentRef && !parent) { result.set(s.ref,{ref:s.ref,status:"unresolved"}); continue; }
    const identityKey = s.identity ? `${s.type}:${normalize(s.identity)}${parent ? `:${parent.subjectId}` : ""}` : undefined;
    const target = selected.get(s.ref);
    if (target) {
      if (target.type !== s.type || target.parentSubjectId !== parent?.subjectId) throw new Error("Invalid matcher parent/type");
      result.set(s.ref, {ref:s.ref,status:"matched",subject:{...target,aliases:[...new Set([...target.aliases,...s.aliases,s.name])].filter(a=>a!==target.canonicalName)}});
      continue;
    }
    const exact = existing.filter(e => e.identityKey === identityKey && e.type === s.type && e.parentSubjectId === parent?.subjectId);
    const aliases = existing.filter(e => e.type === s.type && [e.canonicalName,...e.aliases].some(a => [s.name,...s.aliases].some(b => {
      const left=normalize(a),right=normalize(b);
      return normalize(s.quote).includes(left) || left===right || (Math.min(left.length,right.length)>=3 && (left.includes(right)||right.includes(left)));
    })));
    if (!identityKey || exact.length > 1 || (exact.length === 1 && ["person","system"].includes(s.type) && s.identity && normalize(s.identity) === normalize(s.name)) || (!exact.length && !allowCreate.has(s.ref) && aliases.length && aliases.some(a => a.identityKey !== identityKey))) {
      result.set(s.ref, { ref:s.ref,status:"unresolved" }); continue;
    }
    const subjectId = `subject_${digest(identityKey).slice(0,32)}`;
    const subject: Subject = exact[0] ? {...exact[0],aliases:[...new Set([...exact[0].aliases,...s.aliases,s.name])].filter(a=>a!==exact[0].canonicalName)} : { subjectId, canonicalName:s.name,type:s.type,identityKey,aliases:s.aliases,
      wikiPageId: parent?.wikiPageId ?? `wiki_${digest(identityKey).slice(0,32)}`, parentSubjectId:parent?.subjectId,sectionKey:`section_${digest(identityKey).slice(0,32)}` };
    result.set(s.ref,{ref:s.ref,status:exact.length ? "matched":"create",subject});
    if (!exact.length) existing = [...existing,subject];
  }
  return [...result.values()];
}
/** Candidate discovery is lexical and namespace scoped. No vector index is used. */
export async function resolveSubjects(parsed: Parsed, existing: Subject[], llm: import("./compiler").CompilerLLM, signal: AbortSignal): Promise<Match[]> {
  const initial = matchSubjects(parsed,existing);
  if (!initial.some(m => m.status === "unresolved")) return initial;
  const value = schema.parse(await llm.json("v2-subject-disambiguation",{schema:'{decisions:[{ref,action:"matched"|"create"|"unresolved",subjectId?}]}',
    subjects:parsed.subjects,candidates:existing.map(s=>({subjectId:s.subjectId,name:s.canonicalName,type:s.type,identityKey:s.identityKey,aliases:s.aliases,parentSubjectId:s.parentSubjectId})),
    rule: promptFor("v2-subject-disambiguation").rule},signal));
  const allowCreate=new Set<string>(),selected=new Map<string,Subject>();
  if(new Set(value.decisions.map(d=>d.ref)).size!==value.decisions.length)throw new Error("Duplicate matcher decision");
  for(const decision of value.decisions){
    const input=parsed.subjects.find(s=>s.ref===decision.ref);
    if(!input)throw new Error("Unknown matcher ref");
    if(decision.action==="unresolved")throw new ValidationError(result("v2-subject-disambiguation",[issue("v2-subject-disambiguation","domain","IDENTITY_UNCERTAIN","needs_review")]));
    if(decision.action==="create") {allowCreate.add(input.ref);continue;}
    const target=existing.find(s=>s.subjectId===decision.subjectId && s.type===input.type);
    if(!target)throw new Error("Invalid matcher candidate");
    const prior=initial.find(m=>m.ref===input.ref);
    if(prior?.status!=="unresolved" && prior?.subject?.subjectId!==target.subjectId)throw new Error("Cannot redirect deterministic identity");
    selected.set(input.ref,target);
  }
  const resolved=matchSubjects(parsed,existing,allowCreate,selected);
  if(resolved.some(m=>m.status==="unresolved"))throw new ValidationError(result("v2-subject-disambiguation",[issue("v2-subject-disambiguation","domain","IDENTITY_UNCERTAIN","needs_review")]));
  return resolved;
}
