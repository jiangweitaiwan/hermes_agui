import type { EventGraphModel } from "./event-graph";
import {
  edgeKey,
  edgeLabel,
  subjectKey,
  wikiKey,
  type FactEdgeItem,
  type SubjectItem,
  type Visibility,
} from "./explorer-types";

export interface FocusWikiNode {
  id: string;
  kind: "wiki";
  visibility: Visibility;
  pageId: string;
  title: string;
}

export interface FocusSubjectNode {
  id: string;
  kind: "subject";
  subject: SubjectItem;
  isExternal: boolean;
}

export type FocusGraphNode = FocusWikiNode | FocusSubjectNode;

export interface FocusContainmentLink {
  id: string;
  source: string;
  target: string;
}

export interface FocusGraphEdge {
  id: string;
  source: string;
  target: string;
  label: string;
  edge: FactEdgeItem;
}

export interface FocusGraphModel {
  nodes: FocusGraphNode[];
  containmentLinks: FocusContainmentLink[];
  edges: FocusGraphEdge[];
}

export const EMPTY_FOCUS_GRAPH: FocusGraphModel = {
  nodes: [],
  containmentLinks: [],
  edges: [],
};

export interface BuildWikiFocusGraphInput {
  visibility: Visibility;
  pageId: string;
  pageTitle?: string;
  subjects: SubjectItem[];
  edges: FactEdgeItem[];
  subjectFilter?: string;
}

/**
 * Pure builder for Subject-level Wiki Focus Graph:
 * - One Wiki container node (keyed by visibility + pageId).
 * - All loaded internal Subjects belonging to this Wiki (including isolated Subjects without facts).
 * - Dashed UI-only containment links from Wiki container -> internal Subjects.
 * - Real Subject-to-Subject Fact Edges (never projected onto the Wiki container).
 * - External endpoint Subjects marked isExternal=true without expanding their neighbors.
 * - Deduplicates Subjects by (visibility, subjectId) and Edges by (visibility, edgeId); never merges by name.
 */
export function buildWikiFocusGraph({
  visibility,
  pageId,
  pageTitle,
  subjects,
  edges,
  subjectFilter,
}: BuildWikiFocusGraphInput): FocusGraphModel {
  const wikiNodeId = `wiki:${wikiKey(visibility, pageId)}`;
  const wikiNode: FocusWikiNode = {
    id: wikiNodeId,
    kind: "wiki",
    visibility,
    pageId,
    title: pageTitle?.trim() || pageId,
  };

  const subjectNodes = new Map<string, FocusSubjectNode>();
  const internalKeys = new Set<string>();
  const containmentLinks: FocusContainmentLink[] = [];

  for (const s of subjects) {
    if (s.visibility !== visibility) continue;
    const sKey = subjectKey(s.visibility, s.subjectId);
    const isInternal = s.wikiPageId === pageId;
    if (isInternal) internalKeys.add(sKey);
    if (!subjectNodes.has(sKey)) {
      subjectNodes.set(sKey, {
        id: sKey,
        kind: "subject",
        subject: s,
        isExternal: !isInternal,
      });
      if (isInternal) {
        containmentLinks.push({
          id: `contain:${wikiNodeId}->${sKey}`,
          source: wikiNodeId,
          target: sKey,
        });
      }
    }
  }

  const edgeMap = new Map<string, FocusGraphEdge>();
  for (const edge of edges) {
    if (edge.visibility !== visibility) continue;
    if (
      subjectFilter &&
      edge.fromSubject.subjectId !== subjectFilter &&
      edge.toSubject.subjectId !== subjectFilter
    ) {
      continue;
    }

    const eKey = edgeKey(edge.visibility, edge.edgeId);
    if (edgeMap.has(eKey)) continue;

    const fromSubject: SubjectItem = { ...edge.fromSubject, visibility: edge.visibility };
    const toSubject: SubjectItem = { ...edge.toSubject, visibility: edge.visibility };
    const fromId = subjectKey(edge.visibility, fromSubject.subjectId);
    const toId = subjectKey(edge.visibility, toSubject.subjectId);

    for (const [id, subj] of [
      [fromId, fromSubject] as const,
      [toId, toSubject] as const,
    ]) {
      if (!subjectNodes.has(id)) {
        const isInternal = subj.wikiPageId === pageId;
        if (isInternal) internalKeys.add(id);
        subjectNodes.set(id, {
          id,
          kind: "subject",
          subject: subj,
          isExternal: !isInternal,
        });
        if (isInternal) {
          containmentLinks.push({
            id: `contain:${wikiNodeId}->${id}`,
            source: wikiNodeId,
            target: id,
          });
        }
      }
    }

    edgeMap.set(eKey, {
      id: eKey,
      source: fromId,
      target: toId,
      label: edgeLabel(edge),
      edge,
    });
  }

  // Keep all internal subjects (even isolated ones), plus external subjects connected to at least one visible edge.
  const connectedIds = new Set<string>();
  for (const e of edgeMap.values()) {
    connectedIds.add(e.source);
    connectedIds.add(e.target);
  }

  const filteredSubjects = [...subjectNodes.values()].filter(
    node => internalKeys.has(node.id) || connectedIds.has(node.id),
  );

  return {
    nodes: [wikiNode, ...filteredSubjects],
    containmentLinks,
    edges: [...edgeMap.values()],
  };
}

/**
 * Adapts an EventGraphModel (built by buildEventGraph) to FocusGraphModel.
 * Event Focus contains only authorized member Subject nodes and Fact Edges (no Wiki container or containment links).
 */
export function buildEventFocusGraph(eventGraph: EventGraphModel): FocusGraphModel {
  return {
    nodes: eventGraph.nodes.map(n => ({
      id: n.id,
      kind: "subject" as const,
      subject: n.subject,
      isExternal: false,
    })),
    containmentLinks: [],
    edges: eventGraph.edges.map(e => ({
      id: e.id,
      source: e.source,
      target: e.target,
      label: e.label,
      edge: e.edge,
    })),
  };
}

/**
 * Pure builder for Edge Focus Graph:
 * Presents only the single Fact Edge and its endpoint Subject(s).
 * Self-loops render a single Subject node. Falls back safely if endpoint metadata is incomplete.
 */
export function buildEdgeFocusGraph(edge: FactEdgeItem | undefined): FocusGraphModel {
  if (!edge) return EMPTY_FOCUS_GRAPH;

  const fromIdRaw = edge.fromSubject?.subjectId || edge.fromSubjectId;
  const toIdRaw = edge.toSubject?.subjectId || edge.toSubjectId;
  if (!fromIdRaw || !toIdRaw) return EMPTY_FOCUS_GRAPH;

  const fromSubject: SubjectItem = {
    subjectId: fromIdRaw,
    canonicalName: edge.fromSubject?.canonicalName || fromIdRaw,
    type: edge.fromSubject?.type ?? "concept",
    wikiPageId: edge.fromSubject?.wikiPageId ?? "",
    parentSubjectId: edge.fromSubject?.parentSubjectId,
    sectionKey: edge.fromSubject?.sectionKey ?? "",
    visibility: edge.visibility,
  };
  const toSubject: SubjectItem = {
    subjectId: toIdRaw,
    canonicalName: edge.toSubject?.canonicalName || toIdRaw,
    type: edge.toSubject?.type ?? "concept",
    wikiPageId: edge.toSubject?.wikiPageId ?? "",
    parentSubjectId: edge.toSubject?.parentSubjectId,
    sectionKey: edge.toSubject?.sectionKey ?? "",
    visibility: edge.visibility,
  };

  const fromId = subjectKey(edge.visibility, fromSubject.subjectId);
  const toId = subjectKey(edge.visibility, toSubject.subjectId);
  const nodes: FocusGraphNode[] = [
    { id: fromId, kind: "subject", subject: fromSubject, isExternal: false },
  ];
  if (toId !== fromId) {
    nodes.push({ id: toId, kind: "subject", subject: toSubject, isExternal: false });
  }

  return {
    nodes,
    containmentLinks: [],
    edges: [
      {
        id: edgeKey(edge.visibility, edge.edgeId),
        source: fromId,
        target: toId,
        label: edgeLabel(edge),
        edge,
      },
    ],
  };
}

/**
 * Merges a new page of Wiki facts into an existing accumulated list, deduplicating
 * subjects by (visibility, subjectId) and edges by (visibility, edgeId).
 */
export function mergeWikiFactsPage(
  existing: { subjects: SubjectItem[]; edges: FactEdgeItem[] },
  incoming: { subjects: SubjectItem[]; edges: FactEdgeItem[] },
): { subjects: SubjectItem[]; edges: FactEdgeItem[] } {
  const subjectMap = new Map<string, SubjectItem>();
  for (const s of existing.subjects) subjectMap.set(subjectKey(s.visibility, s.subjectId), s);
  for (const s of incoming.subjects) {
    const key = subjectKey(s.visibility, s.subjectId);
    if (!subjectMap.has(key)) subjectMap.set(key, s);
  }

  const edgeMap = new Map<string, FactEdgeItem>();
  for (const e of existing.edges) edgeMap.set(edgeKey(e.visibility, e.edgeId), e);
  for (const e of incoming.edges) {
    const key = edgeKey(e.visibility, e.edgeId);
    if (!edgeMap.has(key)) edgeMap.set(key, e);
  }

  return {
    subjects: [...subjectMap.values()],
    edges: [...edgeMap.values()],
  };
}
