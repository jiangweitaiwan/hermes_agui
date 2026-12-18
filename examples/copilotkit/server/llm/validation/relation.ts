import type { z } from "zod";
import type { V5RelationOutputSchema } from "../schema/v5-relations";
import type { V5Parsed } from "../schema/v5-parser";
import { issue, result, type Issue } from "./pipeline";
type Proposal = z.infer<typeof V5RelationOutputSchema>["edges"][number];
/** The parser supplies evidence; semantic fidelity is constrained by the protected prompt. */
export function validateRelation(parsed: V5Parsed, p: Proposal) {
  const stage = "ingest-abstractor", issues: Issue[] = [];
  const n = parsed.narratives.find(n => n.ref === p.narrativeRef);
  if (!n || ![p.fromRef, p.toRef].every(ref => n.subjectRefs.includes(ref) && parsed.wikis.some(w => w.ref === ref))) {
    return result(stage, [issue(stage, "domain", "REF_INVALID")]);
  }
  if (p.fromRef === p.toRef) issues.push(issue(stage, "domain", "REF_INVALID"));
  return result(stage, issues, ["evidence", "domain"]);
}
