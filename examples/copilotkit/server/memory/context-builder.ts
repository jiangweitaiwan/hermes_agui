import type { GraphHit, GraphScope } from "../graph-memory";
import type { Provenance } from "../graph/provenance";
import type { V4MemoryNet } from "../graph/memory-net";
import type { ContextAssembler } from "./assembler";
import type { MemoryContext } from "./types";
import type { V4StoryResult } from "./storyteller";
import { namespaceKey } from "../graph/wiki-store";

function uniqueSources(refs: string[], net: V4MemoryNet): Provenance[] {
  const byRef = new Map(net.provenance.map(p => [p.ref, p.source]));
  const map = new Map<string, Provenance>();
  for (const ref of refs) {
    const s = byRef.get(ref);
    if (!s) return [];
    map.set(JSON.stringify(s), s);
  }
  return [...map.values()];
}

function groupByVisibilityAndBot(
  items: Array<{ visibility: "bot_private" | "project_shared"; sources: Provenance[]; ref: string; body?: string }>,
) {
  const groups: Array<{ visibility: "bot_private" | "project_shared"; botId: string; sources: Provenance[]; refs: string[]; bodies: string[] }> = [];
  for (const item of items) {
    if (!item.sources.length || item.sources.length > 20) continue;
    const botId = item.sources[0].botId;
    if (item.sources.some(s => s.botId !== botId)) continue;
    let group = groups.find(g => g.visibility === item.visibility && g.botId === botId);
    if (!group) {
      group = { visibility: item.visibility, botId, sources: [], refs: [], bodies: [] };
      groups.push(group);
    }
    const merged = [...new Map([...group.sources, ...item.sources].map(s => [JSON.stringify(s), s])).values()];
    if (merged.length > 20) continue;
    group.sources = merged;
    if (!group.refs.includes(item.ref)) group.refs.push(item.ref);
    if (item.body) group.bodies.push(item.body);
  }
  return groups;
}

/**
 * Canonical knowledge Context Assembler:
 * 1. [Graph Memory — Event Story] (from Storyteller or deterministic facts fallback)
 * 2/3. Canonical attributes and temporal State views from the same validated Net.
 *
 * Strictly adheres to existing ContextAssembler UTF-8 byte & record budgets and MemoryContext v2 schema.
 */
export function assembleV4Context(
  net: V4MemoryNet,
  storyResult: V4StoryResult,
  scope: GraphScope,
  assembler: ContextAssembler,
): MemoryContext {
  const storyHits: GraphHit[] = [];
  if (storyResult.status !== "skipped" && storyResult.story.trim() && storyResult.eventRefs.length > 0) {
    const citedSet = new Set(storyResult.eventRefs);
    const citedEvents = net.events.filter(e => citedSet.has(e.ref));
    const citedKnowledge = net.subjectKnowledge.filter(k => storyResult.wikiRefs.includes(k.ref));
    const dependencies = [...new Set([...citedEvents.flatMap(e => e.evidenceRefs),...citedKnowledge.flatMap(k => k.evidenceRefs)])];
    const namespaces = [...citedEvents.map(e => e.namespace),...citedKnowledge.map(k => k.namespace)];
    const sameNamespace = namespaces.length && namespaces.every(ns => namespaceKey(ns) === namespaceKey(namespaces[0]));
    const groups = sameNamespace ? groupByVisibilityAndBot([{
      visibility:namespaces[0].visibility,sources:uniqueSources(dependencies,net),ref:citedEvents.map(e => e.ref).join(", "),
    }]) : [];
    groups.forEach((group, idx) => {
      const content = `[Graph Memory — Event Story]\n${storyResult.story.trim()}\nEvents: ${group.refs.join(", ")}`;
      storyHits.push({
        recordId: `v4:story:${idx}`,
        content,
        source: group.sources[0],
        sources: group.sources,
        visibility: group.visibility,
        principal: scope.principal,
        projectId: scope.projectId,
      });
    });
  }

  // Structured three-section context:
  // 1. [Graph Memory — Event Story]
  // 2. [Graph Memory — Subject Attributes]
  // 3. [Graph Memory — Subject States]
  const orderedAttrs = net.subjectKnowledge.flatMap(k => [...k.attributes.map(a => ({...a,namespace:k.namespace,isSeed:k.isSeed,subjectName:k.subjectName})), ...(k.identity || k.summary ? [{ref:k.ref,text:[k.identity,k.summary].filter(Boolean).join("; "),evidenceRefs:k.evidenceRefs,namespace:k.namespace,isSeed:k.isSeed,subjectName:k.subjectName}] : [])]).sort((a, b) =>
    (Number(b.isSeed) - Number(a.isSeed)) || a.subjectName.localeCompare(b.subjectName) || a.ref.localeCompare(b.ref),
  );
  const viewPriority = (v: "latest" | "history" | "uncertain") =>
    net.temporal.kind === "history" ? 0 : (v === "latest" ? 0 : v === "uncertain" ? 1 : 2);
  const orderedStates = net.subjectKnowledge.flatMap(k => k.states).sort((a, b) =>
    (Number(b.isSeed) - Number(a.isSeed)) ||
    (viewPriority(a.view) - viewPriority(b.view)) ||
    a.subjectName.localeCompare(b.subjectName) ||
    a.property.localeCompare(b.property) ||
    (a.scope ?? "").localeCompare(b.scope ?? "") ||
    (a.time.occurredFrom ?? "9999").localeCompare(b.time.occurredFrom ?? "9999"),
  );

  const buildAttrHits = (attrs: typeof orderedAttrs): GraphHit[] => {
    if (!attrs.length) return [];
    const items = attrs.map(a => ({
      visibility: a.namespace.visibility,
      sources: uniqueSources(a.evidenceRefs, net),
      ref: a.ref,
      body: `${a.subjectName}: ${a.text.trim()}`,
    }));
    return groupByVisibilityAndBot(items).map((group, idx) => ({
      recordId: `v5:attr:${idx}`,
      content: `[Graph Memory — Subject Attributes]\n${group.bodies.join("\n")}\nSources: ${group.refs.join(", ")}`,
      source: group.sources[0],
      sources: group.sources,
      visibility: group.visibility,
      principal: scope.principal,
      projectId: scope.projectId,
    }));
  };

  const buildStateHits = (states: typeof orderedStates): GraphHit[] => {
    if (!states.length) return [];
    const items = states.map(s => {
      const scopeLabel = s.scope ? ` [${s.scope}]` : "";
      const timeLabel = s.time.occurredFrom
        ? s.time.occurredFrom.slice(0, 10)
        : s.time.originalTimeText ?? "unknown time";
      const viewLabel = s.view === "latest" ? "latest known" : s.view;
      return {
        visibility: s.namespace.visibility,
        sources: uniqueSources(s.evidenceRefs, net),
        ref: s.ref,
        body: `${s.subjectName} / ${s.property}${scopeLabel}:\n  ${timeLabel} ${s.value} (${viewLabel})`,
      };
    });
    return groupByVisibilityAndBot(items).map((group, idx) => ({
      recordId: `v5:state:${idx}`,
      content: `[Graph Memory — Subject States]\n${group.bodies.join("\n")}\nSources: ${group.refs.join(", ")}`,
      source: group.sources[0],
      sources: group.sources,
      visibility: group.visibility,
      principal: scope.principal,
      projectId: scope.projectId,
    }));
  };

  // Fit states first (latest priority), then attributes, alongside story within ContextAssembler budget.
  const selectedStates: typeof orderedStates = [];
  for (const st of orderedStates) {
    const cand = [...selectedStates, st];
    const hits = [...storyHits, ...buildStateHits(cand)];
    if (assembler.assemble(hits).records.length === hits.length) selectedStates.push(st);
  }
  const selectedAttrs: typeof orderedAttrs = [];
  for (const attr of orderedAttrs) {
    const cand = [...selectedAttrs, attr];
    const hits = [...storyHits, ...buildAttrHits(cand), ...buildStateHits(selectedStates)];
    if (assembler.assemble(hits).records.length === hits.length) selectedAttrs.push(attr);
  }

  const finalHits = [...storyHits, ...buildAttrHits(selectedAttrs), ...buildStateHits(selectedStates)];
  if (!finalHits.length) return { version: 2, records: [] };
  const assembled = assembler.assemble(finalHits);
  if (assembled.records.length > 0) return assembled;
  const fallback = [...buildStateHits(selectedStates), ...buildAttrHits(selectedAttrs)];
  return fallback.length ? assembler.assemble(fallback) : { version: 2, records: [] };
}
