import type { FactsResult } from "../api/graph";
import { edgeKey, edgeLabel, subjectKey, type FactEdgeItem, type SubjectItem } from "./explorer-types";

export const MAX_EVENT_GRAPH_PAGES = 10;

export interface EventGraphNode {
  id: string;
  subject: SubjectItem;
}

export interface EventGraphEdge {
  id: string;
  source: string;
  target: string;
  label: string;
  edge: FactEdgeItem;
}

export interface EventGraphModel {
  nodes: EventGraphNode[];
  edges: EventGraphEdge[];
}

export interface EventNetworkLoadResult {
  graph: EventGraphModel;
  edges: FactEdgeItem[];
  partial: boolean;
  reason?: "backend_partial" | "duplicate_cursor" | "page_limit";
  pagesLoaded: number;
}

/**
 * Pure builder deriving a Subject-level directed subgraph from authorized Event member edges.
 * Subjects are keyed by (visibility, subjectId) and never collapsed by wikiPageId.
 * Parallel edges and self-loops are preserved by (visibility, edgeId).
 */
export function buildEventGraph(facts: FactEdgeItem[]): EventGraphModel {
  const nodeMap = new Map<string, EventGraphNode>();
  const edgeMap = new Map<string, EventGraphEdge>();

  for (const edge of facts) {
    const eKey = edgeKey(edge.visibility, edge.edgeId);
    if (edgeMap.has(eKey)) continue;

    const fromSubject: SubjectItem = { ...edge.fromSubject, visibility: edge.visibility };
    const toSubject: SubjectItem = { ...edge.toSubject, visibility: edge.visibility };
    const fromId = subjectKey(edge.visibility, fromSubject.subjectId);
    const toId = subjectKey(edge.visibility, toSubject.subjectId);

    if (!nodeMap.has(fromId)) nodeMap.set(fromId, { id: fromId, subject: fromSubject });
    if (!nodeMap.has(toId)) nodeMap.set(toId, { id: toId, subject: toSubject });

    edgeMap.set(eKey, {
      id: eKey,
      source: fromId,
      target: toId,
      label: edgeLabel(edge),
      edge,
    });
  }

  return {
    nodes: [...nodeMap.values()],
    edges: [...edgeMap.values()],
  };
}

/**
 * Paginates `facts?eventId=...&view=history&limit=100` with deduplication, duplicate-cursor
 * detection, and a bounded page cap so partial results are always surfaced explicitly.
 */
export async function loadEventNetwork(
  fetchPage: (cursor: string) => Promise<FactsResult>,
  maxPages = MAX_EVENT_GRAPH_PAGES,
): Promise<EventNetworkLoadResult> {
  const seenCursors = new Set<string>();
  const deduped = new Map<string, FactEdgeItem>();
  let cursor = "";
  let pagesLoaded = 0;
  let partial = false;
  let reason: EventNetworkLoadResult["reason"];

  while (pagesLoaded < maxPages) {
    const page = await fetchPage(cursor);
    pagesLoaded++;
    for (const edge of page.edges) {
      const key = edgeKey(edge.visibility, edge.edgeId);
      if (!deduped.has(key)) deduped.set(key, edge);
    }

    if (!page.nextCursor) {
      if (page.partial) {
        partial = true;
        reason = "backend_partial";
      }
      break;
    }

    if (seenCursors.has(page.nextCursor)) {
      partial = true;
      reason = "duplicate_cursor";
      break;
    }

    if (pagesLoaded >= maxPages) {
      partial = true;
      reason = "page_limit";
      break;
    }

    seenCursors.add(page.nextCursor);
    cursor = page.nextCursor;
  }

  const edges = [...deduped.values()];
  return {
    graph: buildEventGraph(edges),
    edges,
    partial,
    reason,
    pagesLoaded,
  };
}
