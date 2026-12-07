import type { z } from "zod";
import type { RelationOutputSchema } from "../schema/relations";
import type { Parsed } from "../../graph/parser";
import { issue, result, type Issue } from "./pipeline";
type Proposal=z.infer<typeof RelationOutputSchema>["edges"][number];
/** The parser supplies evidence; semantic fidelity is constrained by the protected prompt. */
export function validateRelation(parsed:Parsed,p:Proposal){
  const stage="v2-relations",issues:Issue[]=[];
  const n=parsed.narratives.find(n=>n.ref===p.narrativeRef);
  if(!n||![p.fromRef,p.toRef].every(ref=>n.subjectRefs.includes(ref)&&parsed.subjects.some(s=>s.ref===ref)))
    return result(stage,[issue(stage,"domain","REF_INVALID")]);
  if((p.factKind==="state")!==!!p.stateProperty)issues.push(issue(stage,"domain","STATE_EVENT_CONFLICT"));
  return result(stage,issues,["evidence","domain"]);
}
