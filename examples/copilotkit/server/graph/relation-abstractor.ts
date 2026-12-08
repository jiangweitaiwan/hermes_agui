import { validateRelation } from "../llm/validation/relation";
import { requireAccepted, issue, result } from "../llm/validation/pipeline";
import { promptFor } from "../llm/prompts/registry";
import type { CompilerLLM } from "./compiler";
import type { Parsed } from "./parser";
import { evidence } from "./parser";
import type { RawSource } from "./ingest-queue";
import type { Match } from "./subject-matcher";
import { EdgeSchema, type FactEdge, type MemoryEvent } from "./v2-types";
import { resolveTime, type ReferenceTime } from "./temporal-resolver";
import { digest } from "./wiki-store";
import { outputSchema } from "../llm/schema/registry";
import { RelationOutputSchema as Output } from "../llm/schema/relations";
export async function abstractRelations(llm: CompilerLLM, parsed: Parsed, matches: Match[], source: RawSource, reference: ReferenceTime | undefined, signal: AbortSignal) {
  if (!parsed.narratives.length) return {events:[],edges:[]};
  const output = Output.parse(await llm.json("v2-relations", { schema:outputSchema(Output),
    subjects:parsed.subjects,narratives:parsed.narratives,
    rule: promptFor("v2-relations").rule },signal));
  const subjects = new Map(matches.map(m => [m.ref,m.subject]));
  const times = narrativeTimes(parsed,reference);
  const events = new Map<string,MemoryEvent>(); const edges: FactEdge[] = [];
  for (const proposal of output.edges) {
    requireAccepted(validateRelation(parsed,proposal));
    const n = parsed.narratives.find(n => n.ref === proposal.narrativeRef);
    const from = subjects.get(proposal.fromRef), to = subjects.get(proposal.toRef);
    if (!n || !n.subjectRefs.includes(proposal.fromRef) || !n.subjectRefs.includes(proposal.toRef)) throw new Error("Relation outside narrative");
    if (!from || !to) throw new Error("Unresolved relation subject");
    if(evidence(source,{quote:n.quote,position:n.position}).attribution==="assistant_unverified")requireAccepted(result("v2-relations",[issue("v2-relations","evidence","ATTRIBUTION_UNCERTAIN","needs_review")]));
    const time = times.get(n.ref)!;
    const eventId = `event_${digest(JSON.stringify([source.hash,n.eventRef,reference?.instant ?? source.id])).slice(0,32)}`;
    if (!events.has(eventId)) events.set(eventId,{eventId,title:n.text,summary:n.text,time});
    const relation = legacyRelation(proposal.relationLabel);
    const factKind = proposal.factKind === "state" ? "state" : "event";
    const relationType = proposal.factKind === "event" ? "action" : proposal.factKind;
    const stateProperty = proposal.stateProperty ? normalizeStateProperty(proposal.stateProperty) : undefined;
    const semanticHash = digest(JSON.stringify([from.subjectId,to.subjectId,relation,proposal.description,factKind,time,
      // Unknown time cannot establish that independent sessions describe the same event.
      time.occurredFrom ? null : [source.id,n.ref],relationType,proposal.relationLabel]));
    edges.push(EdgeSchema.parse({ edgeId:`edge_${semanticHash}`,eventId,fromSubjectId:from.subjectId,toSubjectId:to.subjectId,
      relation,relationType,relationLabel:proposal.relationLabel,description:proposal.description,factKind,
      stateSlotKey:stateProperty ? `${from.subjectId}:${stateProperty}` : undefined,time,observedAt:reference?.instant,
      recordedAt:new Date().toISOString(),certainty:proposal.certainty,status:proposal.certainty === "disputed" ? "disputed":"active",semanticHash,attribution:evidence(source,{quote:n.quote,position:n.position}).attribution,
      evidence:[evidence(source,{quote:n.quote,position:n.position})] }));
  }
  return {events:[...events.values()],edges};
}

function narrativeTimes(parsed:Parsed,reference:ReferenceTime|undefined) {
  const times = new Map<string,ReturnType<typeof resolveTime>>();
  for (const narrative of parsed.narratives) {
    if (narrative.anchorRef && !times.has(narrative.anchorRef)) throw new Error("Missing temporal anchor");
    if (narrative.anchorRef && !times.get(narrative.anchorRef)?.occurredFrom) {
      times.set(narrative.ref,{timePrecision:"relative",originalTimeText:narrative.timeText,confidence:"uncertain"}); continue;
    }
    times.set(narrative.ref, resolveTime(narrative.timeText,reference,narrative.anchorRef ? times.get(narrative.anchorRef)?.occurredFrom : undefined));
  }
  return times;
}

// Exact labels only: unknown semantics must not be forced into a legacy category.
function legacyRelation(label:string):FactEdge["relation"] {
  const labels:Record<string,FactEdge["relation"]>={
    reported_issue:"reported_issue",caused_degradation:"caused_degradation",rolled_back:"rolled_back",
    restored:"restored",drafted:"drafted",delivered_to:"delivered_to",deployed_version:"deployed_version",
    "報告問題":"reported_issue","導致退化":"caused_degradation","回滾":"rolled_back",
    "恢復":"restored","草擬":"drafted","交付":"delivered_to","部署版本":"deployed_version",
  };
  return labels[label.normalize("NFKC").trim().toLowerCase()] ?? "related_to";
}
function normalizeStateProperty(property:string) {
  return ({current_version:"deployed_version",deployment_version:"deployed_version"} as Record<string,string>)[property] ?? property;
}
