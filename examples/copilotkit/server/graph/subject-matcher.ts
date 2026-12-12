import type { Parsed } from "./parser";
import type { Subject } from "./v2-types";
import { digest } from "./wiki-store";
const normalize = (s: string) => s.normalize("NFKC").trim().toLowerCase();
export const matcherAlgorithmVersion = "2";
export interface Match { ref: string; status: "matched" | "create"; subject: Subject }
/** Namespace-scoped exact identity matching. Aliases are metadata only. */
export function matchSubjects(parsed: Parsed, existing: Subject[]): Match[] {
  const matches = new Map<string, Match>();
  const subjects = matchingPool(parsed,existing);
  const pending=[...parsed.subjects];
  while(pending.length){
    const index=pending.findIndex(s=>!s.parentRef || matches.has(s.parentRef));
    if(index<0)throw new Error("Subject parent cycle");
    const s=pending.splice(index,1)[0];
    const parent=s.parentRef?matches.get(s.parentRef)!.subject:undefined;
    if((!!parent)!==(s.grouping==="component-of"))throw new Error("Invalid parent grouping");
    const identity=normalize(s.identity??s.name);
    if(!identity)throw new Error("Empty subject identity");
    const identityKey=`${s.type}:${identity}${parent?`:${parent.subjectId}`:""}`;
    const exact=[...subjects.values()].filter(e=>e.identityKey===identityKey);
    if(exact.length>1)throw new Error("Duplicate subject identity key");
    const prior=exact[0];
    if(prior && (prior.type!==s.type || prior.parentSubjectId!==parent?.subjectId))throw new Error("Invalid subject parent/type");
    const subjectId=`subject_${digest(identityKey).slice(0,32)}`;
    if(!prior && subjects.has(subjectId))throw new Error("Subject ID conflict");
    const subject:Subject=prior??{subjectId,canonicalName:s.name,type:s.type,identityKey,aliases:[],
      wikiPageId:parent?.wikiPageId??`wiki_${digest(identityKey).slice(0,32)}`,parentSubjectId:parent?.subjectId,sectionKey:`section_${digest(identityKey).slice(0,32)}`};
    // Keep one shared value so every ref publishes the full accumulated alias set.
    const updated={...subject,aliases:[...new Set([...subject.aliases,...s.aliases,s.name])].filter(a=>a!==subject.canonicalName)};
    subjects.set(updated.subjectId,updated);
    for(const match of matches.values())if(match.subject.subjectId===updated.subjectId)match.subject=updated;
    matches.set(s.ref,{ref:s.ref,status:prior?"matched":"create",subject:updated});
  }
  return [...matches.values()];
}

function matchingPool(parsed:Parsed,existing:Subject[]):Map<string,Subject>{
  const subjects = new Map<string, Subject>();
  const keys = new Map<string,string>();
  for(const subject of existing){
    if(keys.has(subject.identityKey) && keys.get(subject.identityKey)!==subject.subjectId)throw new Error("Duplicate subject identity key");
    keys.set(subject.identityKey,subject.subjectId);
    const prior=subjects.get(subject.subjectId);
    if(prior && (prior.identityKey!==subject.identityKey || prior.type!==subject.type || prior.parentSubjectId!==subject.parentSubjectId))throw new Error("Subject ID conflict");
    subjects.set(subject.subjectId,subject);
  }
  const refs=new Set(parsed.subjects.map(s=>s.ref));
  if(refs.size!==parsed.subjects.length)throw new Error("Duplicate subject ref");
  if(parsed.subjects.some(s=>s.parentRef && !refs.has(s.parentRef)))throw new Error("Missing subject parent");
  return subjects;
}
