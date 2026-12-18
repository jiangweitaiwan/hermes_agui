import type { GraphHit, GraphScope } from "../graph-memory";
import type { Provenance } from "../graph/provenance";
import type { V4MemoryNet } from "../graph/v4-net";
import type { ContextAssembler } from "./assembler";
import type { MemoryContext } from "./types";
import type { V4StoryResult } from "./v4-storyteller";
import { namespaceKey } from "../graph/wiki-store";

function uniqueSources(refs: string[], net: V4MemoryNet): Provenance[] {
  const byRef = new Map(net.provenance.map(p => [p.ref, p.source]));
  const map = new Map<string, Provenance>();
  for (const ref of refs) {
    const s = byRef.get(ref);
    if (s) map.set(JSON.stringify(s), s);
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
 * Dual-section V4 Context Assembler:
 * 1. [Graph Memory — Event Story] (from Storyteller or deterministic facts fallback)
 * 2. [Graph Memory — Subject Knowledge] (verbatim authorized Wiki sections, never LLM-rewritten)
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
    const eventItems = citedEvents.map(ev => ({
      visibility: ev.namespace.visibility,
      sources: uniqueSources(ev.evidenceRefs, net),
      ref: ev.ref,
    }));
    const groups = groupByVisibilityAndBot(eventItems);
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

  // V5 structured three-section context when wikiAttributes or wikiStates are present:
  // 1. [Graph Memory — Event Story]
  // 2. [Graph Memory — Subject Attributes]
  // 3. [Graph Memory — Subject States]
  const hasStructuredV5 = (net.wikiAttributes?.length ?? 0) > 0 || (net.wikiStates?.length ?? 0) > 0;
  if (hasStructuredV5) {
    const orderedAttrs = [...(net.wikiAttributes ?? [])].sort((a, b) =>
      (Number(b.isSeed) - Number(a.isSeed)) || a.subjectName.localeCompare(b.subjectName) || a.ref.localeCompare(b.ref),
    );
    const viewPriority = (v: "latest" | "history" | "uncertain") =>
      net.temporal.kind === "history" ? 0 : (v === "latest" ? 0 : v === "uncertain" ? 1 : 2);
    const orderedStates = [...(net.wikiStates ?? [])].sort((a, b) =>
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

    const finalV5Hits = [...storyHits, ...buildAttrHits(selectedAttrs), ...buildStateHits(selectedStates)];
    if (!finalV5Hits.length) return { version: 2, records: [] };
    const assembledV5 = assembler.assemble(finalV5Hits);
    if (assembledV5.records.length > 0) return assembledV5;
    const fallbackV5 = [...buildStateHits(selectedStates), ...buildAttrHits(selectedAttrs)];
    return fallbackV5.length ? assembler.assemble(fallbackV5) : { version: 2, records: [] };
  }

  // Legacy V4 dual-section path: Order Wiki sections: seed subjects first, then cited wikiRefs, then remaining.
  const citedWikiSet = new Set(storyResult.wikiRefs);
  const orderedWiki = [...net.wikiSections].sort((a, b) =>
    (Number(b.isSeed) - Number(a.isSeed)) ||
    (Number(citedWikiSet.has(b.ref)) - Number(citedWikiSet.has(a.ref))) ||
    a.ref.localeCompare(b.ref),
  );
  const subjectNames = new Map(net.subjects.map(s => [`${namespaceKey(s.namespace)}:${s.subjectId}`, s.canonicalName]));

  // Pack whole Wiki sections incrementally within the remaining ContextAssembler budget.
  const buildWikiHits = (sections: typeof orderedWiki): GraphHit[] => {
    const wikiItems = sections.map(w => {
      const nsKey = namespaceKey(w.namespace);
      const names = w.subjectIds.map(id => subjectNames.get(`${nsKey}:${id}`) ?? id).join(", ");
      return {
        visibility: w.namespace.visibility,
        sources: uniqueSources(w.evidenceRefs, net),
        ref: w.ref,
        body: `${names}:\n${w.text.trim()}`,
      };
    });
    return groupByVisibilityAndBot(wikiItems).map((group, idx) => ({
      recordId: `v4:wiki:${idx}`,
      content: `[Graph Memory — Subject Knowledge]\n${group.bodies.join("\n\n")}\nSources: ${group.refs.join(", ")}`,
      source: group.sources[0],
      sources: group.sources,
      visibility: group.visibility,
      principal: scope.principal,
      projectId: scope.projectId,
    }));
  };

  // Reserve room for both sections when both exist: first try fitting story + as many whole Wiki sections as fit.
  const selectedWiki: typeof orderedWiki = [];
  for (const section of orderedWiki) {
    const candidateWiki = [...selectedWiki, section];
    const candidateHits = [...storyHits, ...buildWikiHits(candidateWiki)];
    const testCtx = assembler.assemble(candidateHits);
    if (testCtx.records.length === candidateHits.length) {
      selectedWiki.push(section);
    }
  }

  const finalHits = [...storyHits, ...buildWikiHits(selectedWiki)];
  if (!finalHits.length) return { version: 2, records: [] };
  const assembled = assembler.assemble(finalHits);
  if (assembled.records.length > 0) return assembled;

  // If story exceeded the full budget on its own, try wiki-only so we never drop valid knowledge silently.
  if (selectedWiki.length > 0) return assembler.assemble(buildWikiHits(selectedWiki));
  return { version: 2, records: [] };
}
