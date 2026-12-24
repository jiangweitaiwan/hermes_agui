import { readCanonicalKnowledge } from "./canonical-wiki-knowledge";
import { sourceProvenance } from "./wiki-renderer";
import type { GraphScope } from "../graph-memory";
import type { Namespace } from "./types";
import type { MemoryEvent, Subject } from "./graph-types";
import type { MemoryQueryPlan, QueryTime } from "./query-types";
import type { ReferenceTime } from "./temporal-resolver";
import { resolveQueryTime, queryTemporalView } from "./query-temporal-resolver";
import { resolveWikiStateView } from "./state-temporal-view";
import type { TemporalIntent } from "./temporal-view";
import type { V2RetrievalStore, ReadEdge, ReadEvent } from "./graph-retrieval-store";
import type { QueryParser } from "./query-parser";
import { KeywordMatcher } from "./keyword-matcher";
import { EventVectorIndex, cosine, eventEmbeddingText, eventNarrative, queryEmbeddingTextV3 } from "./event-embedding";
import { V4RetrievalSettings, type V4RetrievalConfig } from "./query-config";
import type { ActivatedEvent, V4MemoryNet, V4NetEdge, V4NetResult, NetSubjectKnowledge, V4WikiState } from "./memory-net";
import { digest, namespaceKey } from "./wiki-store";

const NET_BYTE_LIMIT = 65536;
const MAX_WIKI_PAGES = 16;

function subjectKey(ns: Namespace, subjectId: string) {
  return `${namespaceKey(ns)}:${subjectId}`;
}
function eventKey(ns: Namespace, eventId: string) {
  return `${namespaceKey(ns)}:${eventId}`;
}
export function opaqueEventRef(ns: Namespace, eventId: string) {
  return `ev:${digest(JSON.stringify([namespaceKey(ns), eventId])).slice(0, 12)}`;
}
export function opaqueWikiRef(ns: Namespace, pageId: string, sectionKey: string) {
  return `wiki:${digest(JSON.stringify([namespaceKey(ns), pageId, sectionKey])).slice(0, 12)}`;
}
function opaqueStateRef(ns: Namespace, stateId: string) {
  return `state:${digest(JSON.stringify([namespaceKey(ns), stateId])).slice(0, 12)}`;
}
function toTemporalIntent(q: QueryTime): TemporalIntent {
  if (q.kind === "as_of") return { mode: "as_of", at: q.to ?? q.from };
  if (q.kind === "history" || q.kind === "range") return { mode: "history", from: q.from, to: q.to };
  return { mode: "current" };
}

function eventTimeCompatible(event: MemoryEvent, time: QueryTime): boolean {
  if (time.kind === "unspecified" || time.kind === "current" || time.kind === "unknown") return true;
  const from = event.time.occurredFrom;
  const to = event.time.occurredTo ?? from;
  if (!from) return true; // Unknown event time is preserved as uncertain rather than silently dropped.
  if (time.to && from > time.to) return false;
  if (time.from && to && to < time.from) return false;
  return true;
}

function addTruncation(net: V4MemoryNet, reason: string) {
  net.truncated = true;
  if (!net.truncationReasons.includes(reason)) net.truncationReasons.push(reason);
}

/**
 * V4 Event-based Spreading Activation retriever.
 * Never uses Subject embeddings or global Narrative -> Edge seed search.
 */
export class EventExpander {
  readonly config: V4RetrievalConfig;
  readonly matcher: KeywordMatcher;
  private readonly issued = new WeakMap<V4MemoryNet, { scope: string; plan: MemoryQueryPlan; reference?: ReferenceTime }>();

  constructor(
    readonly store: V2RetrievalStore,
    readonly parser: QueryParser,
    readonly eventVectors?: EventVectorIndex,
    config?: Partial<V4RetrievalConfig>,
    readonly refresh: () => void | Promise<void> = () => {},
  ) {
    this.config = V4RetrievalSettings.parse(config ?? {});
    this.matcher = new KeywordMatcher(store);
  }

  async query(scope: GraphScope, standaloneQuery: string, signal: AbortSignal, reference?: ReferenceTime): Promise<V4NetResult> {
    await this.refresh();
    const parsed = await this.parser.parse(standaloneQuery, signal);
    if (parsed.status !== "ok") {
      return { status: "empty", reason: "parser_failed", warnings: parsed.warnings };
    }
    return this.build(scope, parsed.plan, signal, reference);
  }

  async validateNet(scope: GraphScope, net: V4MemoryNet, signal: AbortSignal): Promise<V4NetResult> {
    const issued = this.issued.get(net);
    if (!issued || issued.scope !== JSON.stringify(scope)) {
      return { status: "rejected", reason: "unauthorized" };
    }
    // Always rebuild from the private plan; never trust caller-supplied claims, refs, or scope.
    return this.build(scope, issued.plan, signal, issued.reference);
  }

  private async build(
    scope: GraphScope,
    plan: MemoryQueryPlan,
    signal: AbortSignal,
    reference?: ReferenceTime,
  ): Promise<V4NetResult> {
    const namespaces: Namespace[] = (["bot_private", "project_shared"] as const).map(visibility => ({
      principal: scope.principal,
      projectId: scope.projectId,
      botId: scope.botId,
      visibility,
    }));

    if (!plan.subjects.length) {
      return { status: "empty", reason: "no_query_subjects", warnings: [] };
    }

    const matched = await this.matcher.match(namespaces, plan.subjects, this.config.matcherTopK, signal);
    if (!matched.matches.length) {
      return { status: "empty", reason: "no_matched_subjects", warnings: matched.warnings };
    }

    const matchKinds = { exact: 0, normalized_exact: 0, partial: 0 };
    for (const m of matched.matches) matchKinds[m.matchKind]++;

    const net: V4MemoryNet = {
      query: structuredClone(plan),
      temporal: resolveQueryTime(plan.temporal, reference),
      seeds: matched.matches,
      subjects: [],
      events: [],
      edges: [],
      subjectKnowledge: [],
      provenance: [],
      activationPaths: [],
      truncated: matched.truncated,
      truncationReasons: [...matched.warnings],
      stats: {
        querySubjectCount: plan.subjects.length,
        matchedSeedCount: matched.matches.length,
        matchKinds,
        depthCandidates: [],
        missingVectorEvents: 0,
      },
    };

    // Add matched seed subjects to Net first.
    const subjectSet = new Set<string>();
    const addSubjectToNet = (ns: Namespace, subject: Subject) => {
      const k = subjectKey(ns, subject.subjectId);
      if (subjectSet.has(k)) return;
      subjectSet.add(k);
      net.subjects.push({ ...subject, namespace: ns });
    };
    const frontierInit: Array<{ ns: Namespace; subject: Subject }> = [];
    for (const m of matched.matches) {
      const entry = matched.subjects.get(subjectKey(m.namespace, m.subjectId));
      if (!entry) continue;
      if (net.subjects.length >= this.config.maxSubjects) {
        addTruncation(net, "subject_budget");
        break;
      }
      addSubjectToNet(entry.namespace, entry.subject);
      frontierInit.push({ ns: entry.namespace, subject: entry.subject });
    }

    // Only expand events when query narratives AND eventVectors are available.
    if (plan.narratives.length > 0 && this.eventVectors) {
      const resolvedTimes = plan.narratives.map(n =>
        n.time.kind === "unspecified" ? net.temporal : resolveQueryTime(n.time, reference),
      );
      const queryTexts = plan.narratives.map((n, i) => queryEmbeddingTextV3(n.text, resolvedTimes[i]));
      let queryVectors: number[][] = [];
      try {
        queryVectors = await this.eventVectors.encode(queryTexts, signal);
      } catch {
        if (signal.aborted) addTruncation(net, "deadline");
        else addTruncation(net, "query_embedding_failed");
      }

      if (queryVectors.length === plan.narratives.length) {
        await this.expandBfs(net, frontierInit, queryVectors, resolvedTimes, subjectSet, addSubjectToNet, signal);
      }
    } else if (plan.narratives.length > 0 && !this.eventVectors) {
      addTruncation(net, "event_vectors_unavailable");
    }

    await this.attachCanonicalWikiKnowledge(net, signal);

    // Final revalidation before returning Net (§8).
    await this.revalidateInPlace(net, signal);

    this.issued.set(net, { scope: JSON.stringify(scope), plan: structuredClone(plan), reference });
    return { status: "ok", net };
  }

  private async expandBfs(
    net: V4MemoryNet,
    initialFrontier: Array<{ ns: Namespace; subject: Subject }>,
    queryVectors: number[][],
    resolvedTimes: QueryTime[],
    subjectSet: Set<string>,
    addSubjectToNet: (ns: Namespace, subject: Subject) => void,
    signal: AbortSignal,
  ) {
    let frontier = [...initialFrontier];
    const discoveredSubjects = new Set<string>(frontier.map(f => subjectKey(f.ns, f.subject.subjectId)));
    const expandedSubjects = new Set<string>();
    const activatedEvents = new Set<string>();
    const edgeSet = new Set<string>();
    const provSet = new Set<string>();
    const scoreCache = new Map<string, { score: number; matchedNarrativeIndex: number } | null>();

    for (let depth = 0; depth < this.config.maxExpansionDepth && frontier.length > 0; depth++) {
      let depthCandidateCount = 0;
      const nextFrontier: Array<{ ns: Namespace; subject: Subject }> = [];

      for (const item of frontier) {
        if (signal.aborted) {
          addTruncation(net, "deadline");
          net.stats.depthCandidates.push(depthCandidateCount);
          return;
        }
        const sKey = subjectKey(item.ns, item.subject.subjectId);
        if (expandedSubjects.has(sKey)) continue;
        expandedSubjects.add(sKey);

        const { events: candidates, truncated: relTrunc } = await this.store.relatedEvents(item.ns, item.subject.subjectId);
        depthCandidateCount += candidates.length;
        if (relTrunc) addTruncation(net, "related_events_limit");
        if (!candidates.length) continue;

        const cacheKeyOf = (ev: MemoryEvent) => `${eventKey(item.ns, ev.eventId)}:${digest(eventEmbeddingText(ev))}`;
        const uncached = candidates.filter(ev => !scoreCache.has(cacheKeyOf(ev)));
        const vectorMap = uncached.length ? await this.eventVectors!.vectors(item.ns, uncached) : new Map<string, number[]>();

        const scored: Array<{ event: MemoryEvent; score: number; matchedNarrativeIndex: number }> = [];
        for (const ev of candidates) {
          const cKey = cacheKeyOf(ev);
          let cached = scoreCache.get(cKey);
          if (cached === undefined) {
            const vec = vectorMap.get(ev.eventId);
            if (!vec) {
              net.stats.missingVectorEvents++;
              scoreCache.set(cKey, null);
              continue;
            }
            let bestScore = -Infinity;
            let bestIdx = -1;
            for (let i = 0; i < queryVectors.length; i++) {
              if (!eventTimeCompatible(ev, resolvedTimes[i])) continue;
              const sc = cosine(queryVectors[i], vec);
              if (sc > bestScore) {
                bestScore = sc;
                bestIdx = i;
              }
            }
            cached = bestIdx >= 0 ? { score: bestScore, matchedNarrativeIndex: bestIdx } : null;
            scoreCache.set(cKey, cached);
          }
          if (cached && cached.score >= this.config.eventActivationThreshold) {
            scored.push({ event: ev, score: cached.score, matchedNarrativeIndex: cached.matchedNarrativeIndex });
          }
        }

        scored.sort((a, b) => b.score - a.score || a.event.eventId.localeCompare(b.event.eventId));
        const topEvents = scored.slice(0, this.config.eventTopKPerSubject);

        for (const top of topEvents) {
          if (signal.aborted) {
            addTruncation(net, "deadline");
            net.stats.depthCandidates.push(depthCandidateCount);
            return;
          }
          const validEvent = await this.store.readEvent(item.ns, top.event.eventId);
          if (!validEvent) continue;
          const incidentEdge = validEvent.edges.some(
            re => re.edge.fromSubjectId === item.subject.subjectId || re.edge.toSubjectId === item.subject.subjectId,
          );
          const incidentMember = validEvent.participants?.some(p => p.subjectId === item.subject.subjectId) ?? false;
          if (!incidentEdge && !incidentMember) continue;

          // Apply temporal view to this event's edges under the matched narrative's resolved time.
          const targetTime = resolvedTimes[top.matchedNarrativeIndex] ?? net.temporal;
          const temporalRows = queryTemporalView(validEvent.edges.map(re => re.edge), targetTime);
          const allowedEdgeMap = new Map(temporalRows.map(r => [r.edge.edgeId, r.view]));
          const validEdges = validEvent.edges.filter(re => allowedEdgeMap.has(re.edge.edgeId));
          const hasMembershipEvidence = (validEvent.membershipEvidence?.length ?? 0) > 0;
          if (!validEdges.length && !hasMembershipEvidence) continue;

          const evKey = eventKey(item.ns, validEvent.event.eventId);
          if (!activatedEvents.has(evKey)) {
            if (!this.canFitEvent(net, item.ns, validEvent.event, validEdges, subjectSet, edgeSet)) {
              addTruncation(net, "net_budget");
              continue;
            }
            this.addEventAtomically(
              net,
              item.ns,
              validEvent,
              validEdges,
              allowedEdgeMap,
              top.score,
              depth + 1,
              item.subject.subjectId,
              top.matchedNarrativeIndex,
              addSubjectToNet,
              edgeSet,
              provSet,
            );
            activatedEvents.add(evKey);
          }

          // Propagate ONLY along edges directly incident to the current frontier subject (§7.2).
          // 0-edge membership events never propagate across subjects.
          for (const re of validEdges) {
            let neighbor: Subject | undefined;
            if (re.edge.fromSubjectId === item.subject.subjectId && re.edge.toSubjectId !== item.subject.subjectId) {
              neighbor = re.to;
            } else if (re.edge.toSubjectId === item.subject.subjectId && re.edge.fromSubjectId !== item.subject.subjectId) {
              neighbor = re.from;
            }
            if (!neighbor) continue;
            const nKey = subjectKey(item.ns, neighbor.subjectId);
            if (discoveredSubjects.has(nKey)) continue;
            discoveredSubjects.add(nKey);
            nextFrontier.push({ ns: item.ns, subject: neighbor });
            net.activationPaths.push({
              namespace: item.ns,
              fromSubjectId: item.subject.subjectId,
              toSubjectId: neighbor.subjectId,
              eventId: validEvent.event.eventId,
              edgeId: re.edge.edgeId,
              depth: depth + 1,
            });
          }
        }
      }

      net.stats.depthCandidates.push(depthCandidateCount);
      frontier = nextFrontier;
    }
  }

  private canFitEvent(
    net: V4MemoryNet,
    ns: Namespace,
    _event: MemoryEvent,
    validEdges: ReadEdge[],
    subjectSet: Set<string>,
    edgeSet: Set<string>,
  ): boolean {
    if (net.events.length + 1 > this.config.maxActivatedEvents) return false;
    let addedEdges = 0;
    const addedSubjects = new Set<string>();
    for (const re of validEdges) {
      const eKey = `${namespaceKey(ns)}:${re.edge.edgeId}`;
      if (!edgeSet.has(eKey)) addedEdges++;
      for (const s of [re.from, re.to]) {
        const sKey = subjectKey(ns, s.subjectId);
        if (!subjectSet.has(sKey)) addedSubjects.add(sKey);
      }
    }
    if (net.edges.length + addedEdges > this.config.maxFactEdges) return false;
    if (net.subjects.length + addedSubjects.size > this.config.maxSubjects) return false;
    const estimatedBytes = Buffer.byteLength(JSON.stringify(net)) + Buffer.byteLength(JSON.stringify(validEdges)) + 512;
    return estimatedBytes <= NET_BYTE_LIMIT;
  }

  private addEventAtomically(
    net: V4MemoryNet,
    ns: Namespace,
    readEvent: ReadEvent,
    validEdges: ReadEdge[],
    views: Map<string, V4NetEdge["view"]>,
    score: number,
    depth: number,
    activatedBySubjectId: string,
    matchedNarrativeIndex: number,
    addSubjectToNet: (ns: Namespace, subject: Subject) => void,
    edgeSet: Set<string>,
    provSet: Set<string>,
  ) {
    const event = readEvent.event;
    const nsKey = namespaceKey(ns);
    const eventEdgeIds: string[] = [];
    const eventEvidenceRefs: string[] = [];

    for (const re of validEdges) {
      addSubjectToNet(ns, re.from);
      addSubjectToNet(ns, re.to);
      const evidenceRefs: string[] = [];
      re.edge.evidence.forEach((ev, idx) => {
        const ref = digest(JSON.stringify([nsKey, ev]));
        evidenceRefs.push(ref);
        if (!eventEvidenceRefs.includes(ref)) eventEvidenceRefs.push(ref);
        if (!provSet.has(ref)) {
          provSet.add(ref);
          net.provenance.push({ ref, namespace: ns, source: re.sources[idx], evidence: ev });
        }
      });
      eventEdgeIds.push(re.edge.edgeId);
      const eKey = `${nsKey}:${re.edge.edgeId}`;
      if (!edgeSet.has(eKey)) {
        edgeSet.add(eKey);
        const { evidence: _e, ...rest } = re.edge;
        net.edges.push({
          ...rest,
          eventId: event.eventId,
          namespace: ns,
          evidenceRefs,
          view: views.get(re.edge.edgeId) ?? "event",
        });
      }
    }

    // For V5 0-edge (or membership-backed) events, include membership provenance & participants
    for (const p of readEvent.participants ?? []) {
      addSubjectToNet(ns, p);
    }
    for (const m of readEvent.membershipEvidence ?? []) {
      const ref = digest(JSON.stringify([nsKey, m.evidence]));
      if (!eventEvidenceRefs.includes(ref)) eventEvidenceRefs.push(ref);
      if (!provSet.has(ref)) {
        provSet.add(ref);
        net.provenance.push({ ref, namespace: ns, source: m.source, evidence: m.evidence });
      }
    }

    const activated: ActivatedEvent = {
      namespace: ns,
      eventId: event.eventId,
      ref: opaqueEventRef(ns, event.eventId),
      title: event.title,
      narrative: eventNarrative(event),
      time: event.time,
      activationScore: score,
      depth,
      activatedBySubjectId,
      matchedNarrativeIndex,
      edgeIds: eventEdgeIds,
      evidenceRefs: eventEvidenceRefs,
    };
    net.events.push(activated);
  }

  private async attachCanonicalWikiKnowledge(net: V4MemoryNet, signal: AbortSignal) {
    const seedKeys = new Set(net.seeds.map(s => subjectKey(s.namespace,s.subjectId)));
    const ordered = [...net.subjects].sort((a,b) => Number(seedKeys.has(subjectKey(b.namespace,b.subjectId))) - Number(seedKeys.has(subjectKey(a.namespace,a.subjectId))) || subjectKey(a.namespace,a.subjectId).localeCompare(subjectKey(b.namespace,b.subjectId)));
    const seen = new Set<string>();
    const provSet = new Set(net.provenance.map(p => p.ref));
    for (const s of ordered) {
      signal.throwIfAborted();
      const loaded = await readCanonicalKnowledge(this.store,s.namespace,s.subjectId);
      if (!loaded) { net.stats.missingProjections = (net.stats.missingProjections ?? 0) + 1; addTruncation(net,"missing_or_stale_projection"); continue; }
      const k = loaded.knowledge, nsKey = namespaceKey(s.namespace);
      const key = subjectKey(s.namespace,k.subjectId);
      if (seen.has(key)) continue;
      seen.add(key);
      if (net.subjectKnowledge.length >= MAX_WIKI_PAGES) { addTruncation(net,"knowledge_limit"); break; }
      const isSeed = seedKeys.has(key);
      const provenance: V4MemoryNet["provenance"] = [];
      const addSource = (sourceId:string,version:number,evidence?: import("./graph-types").Evidence) => {
        const raw = loaded.sources.get(`${sourceId}:${version}`)!;
        const source = sourceProvenance(raw,s.namespace);
        const ref = digest(JSON.stringify([nsKey,evidence ?? source]));
        if (!provenance.some(p => p.ref === ref)) provenance.push({ref,namespace:s.namespace,source,...(evidence ? {evidence} : {})});
        return ref;
      };
      const identityRefs = loaded.snapshot.identities.map(i => addSource(i.sourceId,i.version));
      const attrRefs = new Map<string,string[]>();
      for (const a of loaded.snapshot.attributes) attrRefs.set(a.attributeId,[...(attrRefs.get(a.attributeId) ?? []),addSource(a.evidence.sourceId,a.evidence.sourceVersion,a.evidence)]);
      const stateEvidence=new Map<string,string[]>();
      for(const state of loaded.snapshot.states)stateEvidence.set(state.stateId,[...(stateEvidence.get(state.stateId)??[]),addSource(state.evidence.sourceId,state.evidence.sourceVersion,state.evidence)]);
      const states: V4WikiState[] = resolveWikiStateView(loaded.snapshot.states.filter(st => k.stateRefs.includes(st.stateId)).map(claim => ({claim,canonicalSubjectId:k.subjectId})),toTemporalIntent(net.temporal)).map(row => ({
        ref:opaqueStateRef(s.namespace,row.claim.stateId),stateId:row.claim.stateId,subjectId:k.subjectId,subjectName:k.canonicalName,
        property:row.claim.property,value:row.claim.value,...(row.claim.scope ? {scope:row.claim.scope} : {}),time:row.claim.time,certainty:row.claim.certainty,view:row.view,namespace:s.namespace,isSeed,
        evidenceRefs:[...new Set(stateEvidence.get(row.claim.stateId)??[])],
      }));
      const evidenceRefs = [...new Set([...identityRefs,...[...attrRefs.values()].flat(),...states.flatMap(st => st.evidenceRefs)])];
      const knowledge: NetSubjectKnowledge = {
        ref:opaqueWikiRef(s.namespace,k.wikiPageId,k.revision),subjectId:k.subjectId,subjectName:k.canonicalName,namespace:s.namespace,revision:k.revision,evidenceFingerprint:k.evidenceFingerprint,isSeed,
        ...(k.identity ? {identity:k.identity} : {}),aliases:k.aliases,...(k.summary ? {summary:k.summary} : {}),
        attributes:k.attributes.map(a => ({ref:a.attributeRef,kind:a.kind,text:a.text,claimRefs:a.claimRefs,evidenceRefs:[...new Set(a.claimRefs.flatMap(ref => attrRefs.get(ref)!))]})),states,evidenceRefs,
      };
      if (knowledge.attributes.length + states.length > 256 || Buffer.byteLength(JSON.stringify(net)) + Buffer.byteLength(JSON.stringify(knowledge)) + Buffer.byteLength(JSON.stringify(provenance)) > NET_BYTE_LIMIT) {
        addTruncation(net,"knowledge_byte_or_record_budget"); continue;
      }
      net.subjectKnowledge.push(knowledge);
      for (const p of provenance) if (!provSet.has(p.ref)) { provSet.add(p.ref); net.provenance.push(p); }
    }
  }

  private async revalidateInPlace(net: V4MemoryNet, signal: AbortSignal) {
    await this.refresh();
    // Revalidate edges; drop any edge whose source/evidence/ACL changed.
    const liveEdges: V4NetEdge[] = [];
    const liveEdgeKeys = new Set<string>();
    for (const edge of net.edges) {
      signal.throwIfAborted();
      const fresh = await this.store.read(edge.namespace, edge.edgeId, edge.eventId);
      if (!fresh) continue;
      const refs = fresh.edge.evidence.map(ev => digest(JSON.stringify([namespaceKey(edge.namespace), ev])));
      if (JSON.stringify(refs) !== JSON.stringify(edge.evidenceRefs)) continue;
      liveEdges.push(edge);
      liveEdgeKeys.add(`${namespaceKey(edge.namespace)}:${edge.edgeId}`);
    }
    net.edges = liveEdges;

    // Keep events that still have at least one live validated edge OR live V5 membership evidence.
    const liveEvents: ActivatedEvent[] = [];
    for (const ev of net.events) {
      signal.throwIfAborted();
      const validEdgeIds = ev.edgeIds.filter(id => liveEdgeKeys.has(`${namespaceKey(ev.namespace)}:${id}`));
      if (validEdgeIds.length > 0) {
        liveEvents.push({ ...ev, edgeIds: validEdgeIds });
        continue;
      }
      // 0-edge event: re-verify live membership evidence
      const freshEvent = await this.store.readEvent(ev.namespace, ev.eventId);
      if (freshEvent && (freshEvent.membershipEvidence?.length ?? 0) > 0) {
        liveEvents.push({ ...ev, edgeIds: [] });
      }
    }
    net.events = liveEvents;

    const liveKnowledge: NetSubjectKnowledge[] = [];
    for (const k of net.subjectKnowledge) {
      signal.throwIfAborted();
      const fresh = await readCanonicalKnowledge(this.store,k.namespace,k.subjectId);
      if (fresh && fresh.knowledge.subjectId === k.subjectId && fresh.knowledge.revision === k.revision && fresh.knowledge.evidenceFingerprint === k.evidenceFingerprint) liveKnowledge.push(k);
    }
    net.subjectKnowledge = liveKnowledge;

    // Revalidate subjects.
    const liveSubjects = [];
    for (const subject of net.subjects) {
      signal.throwIfAborted();
      const fresh = await this.store.subject(subject.namespace, subject.subjectId);
      if (fresh) liveSubjects.push({ ...fresh, namespace: subject.namespace });
    }
    net.subjects = liveSubjects;

    // Prune unreferenced provenance.
    const usedRefs = new Set([
      ...net.edges.flatMap(e => e.evidenceRefs),
      ...net.events.flatMap(e => e.evidenceRefs),
      ...net.subjectKnowledge.flatMap(k => k.evidenceRefs),
    ]);
    net.provenance = net.provenance.filter(p => usedRefs.has(p.ref));
  }
}
