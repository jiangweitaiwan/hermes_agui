import { promptFor } from "../llm/prompts/registry";
import { outputSchema } from "../llm/schema/registry";
import { V5RelationOutputSchema } from "../llm/schema/v5-relations";
import type { V5Parsed } from "../llm/schema/v5-parser";
import type { CompilerLLM } from "./compiler";
import type { RawSource } from "./ingest-queue";
import { evidence } from "./ingest-parser";
import { resolveTime, type ReferenceTime } from "./temporal-resolver";
import { EdgeSchema, EventSchema, type FactEdge, type MemoryEvent, type Subject } from "./graph-types";
import { EventMembershipSchema, type EventMembership } from "./graph-types";
import { digest } from "./wiki-store";

export interface AssembledEvents {
  events: MemoryEvent[];
  memberships: EventMembership[];
  narrativeEventIds: Map<string, string>;
  narrativeTimes: Map<string, ReturnType<typeof resolveTime>>;
}

/** Deterministic Event Assembler: builds Events and EventMemberships independently of Abstractor edges. */
export function assembleV5Events(
  parsed: V5Parsed,
  subjectsByRef: Map<string, Subject>,
  source: RawSource,
  reference: ReferenceTime | undefined,
): AssembledEvents {
  const narrativeTimes = new Map<string, ReturnType<typeof resolveTime>>();
  for (const n of parsed.narratives) {
    if (n.anchorRef && !narrativeTimes.has(n.anchorRef)) {
      throw new Error(`Missing temporal anchor: ${n.anchorRef}`);
    }
    if (n.anchorRef && !narrativeTimes.get(n.anchorRef)?.occurredFrom) {
      narrativeTimes.set(n.ref, {
        timePrecision: "relative",
        originalTimeText: n.timeText || undefined,
        confidence: "uncertain",
      });
      continue;
    }
    narrativeTimes.set(
      n.ref,
      resolveTime(n.timeText, reference, n.anchorRef ? narrativeTimes.get(n.anchorRef)?.occurredFrom : undefined),
    );
  }

  const events = new Map<string, MemoryEvent>();
  const memberships: EventMembership[] = [];
  const narrativeEventIds = new Map<string, string>();

  // Group narratives by eventRef while preserving source/version isolation in eventId.
  const byEventRef = new Map<string, V5Parsed["narratives"]>();
  for (const n of parsed.narratives) {
    byEventRef.set(n.eventRef, [...(byEventRef.get(n.eventRef) ?? []), n]);
  }

  for (const [eventRef, group] of byEventRef) {
    const draft = parsed.events.find(e => e.ref === eventRef);
    if (!draft) throw new Error("Missing event draft");
    const time = aggregateEventTime(group.map(n => narrativeTimes.get(n.ref)!));
    const eventId = `event_${digest(JSON.stringify(["v5", source.id, source.version, eventRef])).slice(0, 32)}`;
    const combinedNarrative = [...new Set(group.map(g => g.text))].join("\n").slice(0, 8000);
    events.set(
      eventId,
      EventSchema.parse({
        eventId,
        title: draft.title,
        summary: draft.summary,
        time,
        narrative: combinedNarrative,
      }),
    );

    const seenMembership = new Set<string>();
    for (const n of group) {
      narrativeEventIds.set(n.ref, eventId);
      const ev = evidence(source, { quote: n.quote, position: n.position });
      const nTime = narrativeTimes.get(n.ref)!;
      for (const subjectRef of n.subjectRefs) {
        const subject = subjectsByRef.get(subjectRef);
        if (!subject) throw new Error(`Unresolved narrative subjectRef: ${subjectRef}`);
        const key = `${eventId}:${subject.subjectId}:${ev.quoteHash}`;
        if (seenMembership.has(key)) continue;
        seenMembership.add(key);
        memberships.push(
          EventMembershipSchema.parse({
            eventId,
            subjectId: subject.subjectId,
            narrativeText: n.text,
            time: nTime,
            evidence: ev,
          }),
        );
      }
    }
  }

  return { events: [...events.values()], memberships, narrativeEventIds, narrativeTimes };
}

/** V5 Relation Abstractor: only cross-subject action/association Fact Edges; skips LLM if no multi-subject narratives. */
export async function abstractV5Relations(
  llm: CompilerLLM,
  parsed: V5Parsed,
  subjectsByRef: Map<string, Subject>,
  assembled: AssembledEvents,
  source: RawSource,
  reference: ReferenceTime | undefined,
  signal: AbortSignal,
): Promise<FactEdge[]> {
  const multiSubjectNarratives = parsed.narratives.filter(n => new Set(n.subjectRefs).size >= 2);
  if (!multiSubjectNarratives.length) return [];

  const output = V5RelationOutputSchema.parse(
    await llm.json(
      "ingest-abstractor",
      {
        schema: outputSchema(V5RelationOutputSchema),
        subjects: parsed.wikis.map(w => ({ ref: w.ref, name: w.name, type: w.type, identity: w.identity })),
        narratives: multiSubjectNarratives,
        rule: promptFor("ingest-abstractor").rule,
      },
      signal,
    ),
  );

  const byRef = new Map(parsed.narratives.map(n => [n.ref, n]));
  const edges: FactEdge[] = [];
  const seenEdgeIds = new Set<string>();

  for (const proposal of output.edges) {
    if (proposal.fromRef === proposal.toRef) {
      throw new Error("V5 forbids self-edge relations");
    }
    const n = byRef.get(proposal.narrativeRef);
    if (!n || !n.subjectRefs.includes(proposal.fromRef) || !n.subjectRefs.includes(proposal.toRef)) {
      throw new Error("Relation outside narrative subjectRefs");
    }
    const from = subjectsByRef.get(proposal.fromRef);
    const to = subjectsByRef.get(proposal.toRef);
    if (!from || !to) throw new Error("Unresolved relation subject");
    if (from.subjectId === to.subjectId) {
      throw new Error("V5 forbids self-edge on resolved Subject IDs");
    }

    const time = assembled.narrativeTimes.get(n.ref)!;
    const eventId = assembled.narrativeEventIds.get(n.ref)!;
    const relation = legacyRelation(proposal.relationLabel);
    const ev = evidence(source, { quote: n.quote, position: n.position });
    const semanticHash = digest(
      JSON.stringify([
        "v5",
        from.subjectId,
        to.subjectId,
        relation,
        proposal.description,
        "event",
        eventId,
        time,
        time.occurredFrom ? null : [source.id, n.ref],
        proposal.relationType,
        proposal.relationLabel,
      ]),
    );
    const edgeId = `edge_${semanticHash}`;
    if (seenEdgeIds.has(edgeId)) continue;
    seenEdgeIds.add(edgeId);

    edges.push(
      EdgeSchema.parse({
        edgeId,
        eventId,
        fromSubjectId: from.subjectId,
        toSubjectId: to.subjectId,
        relation,
        relationType: proposal.relationType,
        relationLabel: proposal.relationLabel,
        description: proposal.description,
        factKind: "event",
        time,
        observedAt: reference?.instant,
        recordedAt: new Date().toISOString(),
        certainty: proposal.certainty,
        status: proposal.certainty === "disputed" ? "disputed" : "active",
        attribution: ev.attribution,
        semanticHash,
        evidence: [ev],
      }),
    );
  }

  return edges;
}

function legacyRelation(label: string): FactEdge["relation"] {
  const labels: Record<string, FactEdge["relation"]> = {
    reported_issue: "reported_issue",
    caused_degradation: "caused_degradation",
    rolled_back: "rolled_back",
    restored: "restored",
    drafted: "drafted",
    delivered_to: "delivered_to",
    deployed_version: "deployed_version",
    "報告問題": "reported_issue",
    "導致退化": "caused_degradation",
    "回滾": "rolled_back",
    "恢復": "restored",
    "草擬": "drafted",
    "交付": "delivered_to",
    "部署版本": "deployed_version",
  };
  return labels[label.normalize("NFKC").trim().toLowerCase()] ?? "related_to";
}

/** Bounds of observed member times, never an invented instant. Day is bound granularity,
 * not a claim of continuous activity between observations; uncertain denotes coverage. */
export function aggregateEventTime(times: MemoryEvent["time"][]): MemoryEvent["time"] {
  const sorted = times.filter(t => t.occurredFrom).sort((a,b) => a.occurredFrom!.localeCompare(b.occurredFrom!) || JSON.stringify(a).localeCompare(JSON.stringify(b)));
  if (!sorted.length) return { timePrecision: "unknown", confidence: "uncertain" };
  const same = times.every(t => JSON.stringify([t.occurredFrom,t.occurredTo,t.timePrecision,t.confidence,t.timezone]) === JSON.stringify([sorted[0].occurredFrom,sorted[0].occurredTo,sorted[0].timePrecision,sorted[0].confidence,sorted[0].timezone]));
  if (same) return sorted[0];
  const allKnown = sorted.length === times.length;
  const ends = sorted.map(t => t.occurredTo ?? t.occurredFrom!).sort();
  return { occurredFrom: sorted[0].occurredFrom, ...(allKnown ? { occurredTo: ends.at(-1) } : {}), timePrecision: "relative", confidence: "uncertain", originalTimeText: "Bounds of constituent observations; unknown endpoints are not inferred" };
}
