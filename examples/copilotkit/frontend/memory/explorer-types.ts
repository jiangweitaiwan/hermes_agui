import type { EventsResult, FactsResult, PageSummary } from "../api/graph";

export type Visibility = "bot_private" | "project_shared";
export type FactEdgeItem = FactsResult["edges"][number];
export type SubjectItem = FactsResult["subjects"][number];
export type EventItem = EventsResult["events"][number];

export type Selection =
  | { kind: "none" }
  | { kind: "wiki"; visibility: Visibility; pageId: string; summary?: PageSummary }
  | { kind: "subject"; visibility: Visibility; subjectId: string; pageId: string; subject?: SubjectItem }
  | { kind: "edge"; visibility: Visibility; edgeId: string; edge?: FactEdgeItem }
  | { kind: "event"; visibility: Visibility; eventId: string; event?: EventItem };

export type FocusContext =
  | { kind: "none" }
  | { kind: "wiki"; visibility: Visibility; pageId: string; title?: string }
  | { kind: "event"; visibility: Visibility; eventId: string; event?: EventItem }
  | { kind: "edge"; visibility: Visibility; edgeId: string; edge?: FactEdgeItem };

export interface FocusSnapshot {
  focus: FocusContext;
  selection: Selection;
  wikiView?: "current" | "history";
  wikiSubjectFilter?: string;
}

export const wikiKey = (visibility: Visibility, pageId: string) => `${visibility}:${pageId}`;
export const subjectKey = (visibility: Visibility, subjectId: string) => `${visibility}:${subjectId}`;
export const edgeKey = (visibility: Visibility, edgeId: string) => `${visibility}:${edgeId}`;
export const eventKey = (visibility: Visibility, eventId: string) => `${visibility}:${eventId}`;

export function focusKey(focus: FocusContext): string {
  switch (focus.kind) {
    case "none":
      return "none";
    case "wiki":
      return `wiki:${wikiKey(focus.visibility, focus.pageId)}`;
    case "event":
      return `event:${eventKey(focus.visibility, focus.eventId)}`;
    case "edge":
      return `edge:${edgeKey(focus.visibility, focus.edgeId)}`;
  }
}

export function edgeLabel(edge: Pick<FactEdgeItem, "relation" | "relationLabel">): string {
  return edge.relationLabel || edge.relation;
}

export interface Point {
  x: number;
  y: number;
}

export interface EdgeCurve {
  path: string;
  labelX: number;
  labelY: number;
}

/**
 * Computes SVG path for directed edges, supporting parallel edges (symmetric quadratic Bezier
 * curves) and self-loops so overlapping edges remain individually visible and clickable.
 */
export function buildEdgeCurve(
  from: Point,
  to: Point,
  pairIndex: number,
  pairCount: number,
  isSelfLoop: boolean,
  nodeRadius = 11,
): EdgeCurve {
  if (isSelfLoop) {
    const spread = 28 + pairIndex * 18;
    const height = 34 + pairIndex * 18;
    const sx = from.x - nodeRadius * 0.65;
    const sy = from.y - nodeRadius * 0.75;
    const ex = from.x + nodeRadius * 0.65;
    const ey = from.y - nodeRadius * 0.75;
    const cx1 = from.x - spread;
    const cy1 = from.y - height;
    const cx2 = from.x + spread;
    const cy2 = from.y - height;
    return {
      path: `M ${sx} ${sy} C ${cx1} ${cy1}, ${cx2} ${cy2}, ${ex} ${ey}`,
      labelX: from.x,
      labelY: from.y - height - 4,
    };
  }

  const dx = to.x - from.x;
  const dy = to.y - from.y;
  const dist = Math.hypot(dx, dy) || 1;
  const ux = dx / dist;
  const uy = dy / dist;
  // Offset start/end slightly so arrowheads meet the node circumference cleanly.
  const pad = Math.min(nodeRadius + 2, dist * 0.35);
  const sx = from.x + ux * pad;
  const sy = from.y + uy * pad;
  const ex = to.x - ux * (pad + 3);
  const ey = to.y - uy * (pad + 3);

  const offsetStep = pairCount <= 1 ? 0 : (pairIndex - (pairCount - 1) / 2) * 28;
  if (Math.abs(offsetStep) < 0.5) {
    return {
      path: `M ${sx} ${sy} L ${ex} ${ey}`,
      labelX: (sx + ex) / 2,
      labelY: (sy + ey) / 2 - 6,
    };
  }
  const nx = -uy;
  const ny = ux;
  const mx = (sx + ex) / 2 + nx * offsetStep;
  const my = (sy + ey) / 2 + ny * offsetStep;
  return {
    path: `M ${sx} ${sy} Q ${mx} ${my}, ${ex} ${ey}`,
    labelX: 0.25 * sx + 0.5 * mx + 0.25 * ex,
    labelY: 0.25 * sy + 0.5 * my + 0.25 * ey - 4,
  };
}

/**
 * Groups edges by unordered endpoint pair (keeping self-loops grouped by their single node)
 * so parallel edges receive deterministic non-overlapping curve indices.
 */
export function groupParallelEdges<T>(
  edges: T[],
  getEndpoints: (edge: T) => { source: string; target: string },
): Map<T, { pairIndex: number; pairCount: number; isSelfLoop: boolean; flipped: boolean }> {
  const buckets = new Map<string, T[]>();
  const meta = new Map<T, { source: string; target: string; isSelfLoop: boolean; canonicalKey: string }>();
  for (const edge of edges) {
    const { source, target } = getEndpoints(edge);
    const isSelfLoop = source === target;
    const canonicalKey = isSelfLoop ? `self:${source}` : source < target ? `${source}|${target}` : `${target}|${source}`;
    meta.set(edge, { source, target, isSelfLoop, canonicalKey });
    const list = buckets.get(canonicalKey) ?? [];
    list.push(edge);
    buckets.set(canonicalKey, list);
  }
  const result = new Map<T, { pairIndex: number; pairCount: number; isSelfLoop: boolean; flipped: boolean }>();
  for (const list of buckets.values()) {
    list.forEach((edge, idx) => {
      const m = meta.get(edge)!;
      // Flip normal direction for reverse-directed edges in the same bucket so opposite
      // parallel edges curve on opposite sides instead of collapsing onto the same arc.
      const flipped = !m.isSelfLoop && m.source > m.target;
      const pairIndex = flipped ? list.length - 1 - idx : idx;
      result.set(edge, { pairIndex, pairCount: list.length, isSelfLoop: m.isSelfLoop, flipped });
    });
  }
  return result;
}
