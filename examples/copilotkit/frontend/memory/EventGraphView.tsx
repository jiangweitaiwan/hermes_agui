import { useEffect, useMemo, useRef, useState } from "react";
import type { EventGraphModel } from "./event-graph";
import {
  buildEdgeCurve,
  groupParallelEdges,
  type EventItem,
  type FactEdgeItem,
  type Point,
  type SubjectItem,
} from "./explorer-types";

interface EventGraphViewProps {
  event: EventItem;
  graph: EventGraphModel;
  loading: boolean;
  error: string;
  partial: boolean;
  pagesLoaded: number;
  selectedSubjectKey?: string;
  selectedEdgeKey?: string;
  onSelectSubject: (subject: SubjectItem) => void;
  onSelectEdge: (edge: FactEdgeItem) => void;
  onExitFocus: () => void;
}

export function EventGraphView({
  event,
  graph,
  loading,
  error,
  partial,
  pagesLoaded,
  selectedSubjectKey,
  selectedEdgeKey,
  onSelectSubject,
  onSelectEdge,
  onExitFocus,
}: EventGraphViewProps) {
  const [points, setPoints] = useState<Record<string, Point>>({});
  const [camera, setCamera] = useState({ x: 0, y: 0, zoom: 1 });
  const [hoveredEdgeKey, setHoveredEdgeKey] = useState<string>();
  const animation = useRef(0);
  const drag = useRef<
    { id?: string; x: number; y: number; startX: number; startY: number; moved: boolean; captured: boolean; pointerId: number } | undefined
  >(undefined);
  const suppressClick = useRef(false);

  useEffect(() => {
    const positions = Object.fromEntries(
      graph.nodes.map((n, i) => [n.id, { x: 400 + 190 * Math.cos(i * 2.4), y: 240 + 165 * Math.sin(i * 2.4) }]),
    );
    let frame = 0;
    let ticks = 0;
    function step() {
      const nodes = graph.nodes;
      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          const a = positions[nodes[i].id];
          const b = positions[nodes[j].id];
          const dx = a.x - b.x;
          const dy = a.y - b.y;
          const distance = Math.max(50, dx * dx + dy * dy);
          a.x += (dx * 110) / distance;
          a.y += (dy * 110) / distance;
          b.x -= (dx * 110) / distance;
          b.y -= (dy * 110) / distance;
        }
      }
      for (const edge of graph.edges) {
        const a = positions[edge.source];
        const b = positions[edge.target];
        if (!a || !b || a === b) continue;
        const dx = (b.x - a.x) * 0.012;
        const dy = (b.y - a.y) * 0.012;
        a.x += dx;
        a.y += dy;
        b.x -= dx;
        b.y -= dy;
      }
      for (const p of Object.values(positions)) {
        p.x += (400 - p.x) * 0.004;
        p.y += (240 - p.y) * 0.004;
      }
      setPoints(Object.fromEntries(Object.entries(positions).map(([id, p]) => [id, { ...p }])));
      if (++ticks < 160) animation.current = frame = requestAnimationFrame(step);
    }
    setCamera({ x: 0, y: 0, zoom: 1 });
    animation.current = frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [graph]);

  const parallelMeta = useMemo(
    () => groupParallelEdges(graph.edges, e => ({ source: e.source, target: e.target })),
    [graph.edges],
  );

  function zoom(factor: number) {
    setCamera(c => ({ ...c, zoom: Math.min(4, Math.max(0.25, c.zoom * factor)) }));
  }

  function fit() {
    const values = Object.values(points);
    if (!values.length) return;
    const xs = values.map(p => p.x);
    const ys = values.map(p => p.y);
    const left = Math.min(...xs);
    const right = Math.max(...xs);
    const top = Math.min(...ys);
    const bottom = Math.max(...ys);
    const nextZoom = Math.min(2, 700 / Math.max(1, right - left), 380 / Math.max(1, bottom - top));
    setCamera({ zoom: nextZoom, x: (400 - (left + right) / 2) * nextZoom, y: (240 - (top + bottom) / 2) * nextZoom });
  }

  const timeText = event.time.occurredFrom
    ? event.time.occurredTo
      ? `${event.time.occurredFrom} — ${event.time.occurredTo}`
      : event.time.occurredFrom
    : "時間未知";

  return (
    <section aria-label="Knowledge graph" data-mode="event-focus">
      <div className="event-focus-header">
        <h3>Event Focus：{event.title}</h3>
        <button type="button" onClick={onExitFocus}>
          Back to global graph
        </button>
      </div>
      <p>{event.summary}</p>
      <p>
        時間：{timeText} · {event.visibility} · {graph.nodes.length} Subject nodes / {graph.edges.length} member edges（已載入 {pagesLoaded} 頁；事件標題與摘要取自首個建立邊的敘事，僅供導航參考）
      </p>
      {loading && <p role="status">Loading event subgraph…</p>}
      {error && <p role="alert">{error}</p>}
      {partial && (
        <p role="status">
          部分事件網絡：受查詢上限、重複 cursor 或分頁保護限制，僅顯示已載入的有效成員。
        </p>
      )}
      {!loading && !error && !graph.edges.length && <p role="status">此事件沒有可存取的有效成員邊。</p>}
      <button onClick={() => zoom(1.25)} aria-label="Zoom in">
        ＋
      </button>
      <button onClick={() => zoom(0.8)} aria-label="Zoom out">
        －
      </button>
      <button onClick={fit}>Fit graph</button>
      <svg
        className="memory-graph event-focus-graph"
        viewBox="0 0 800 480"
        role="img"
        aria-label="Event Focus Subject 子圖；點選 Subject 節點或 Fact Edge 查看詳情"
        onPointerDown={e => {
          suppressClick.current = false;
          drag.current = { x: e.clientX, y: e.clientY, startX: e.clientX, startY: e.clientY, moved: false, captured: false, pointerId: e.pointerId };
        }}
        onPointerMove={e => {
          const d = drag.current;
          if (!d) return;
          const totalMoved = Math.hypot(e.clientX - d.startX, e.clientY - d.startY);
          if (!d.moved && totalMoved > 4) {
            d.moved = true;
            if (!d.captured) {
              try {
                e.currentTarget.setPointerCapture(d.pointerId);
                d.captured = true;
              } catch {
                // Ignore synthetic pointer events without an active pointerId.
              }
            }
          }
          if (!d.moved) return;
          const rect = e.currentTarget.getBoundingClientRect();
          const dx = ((e.clientX - d.x) * 800) / Math.max(1, rect.width);
          const dy = ((e.clientY - d.y) * 480) / Math.max(1, rect.height);
          if (d.id) {
            setPoints(p => {
              const cur = p[d.id!];
              return cur ? { ...p, [d.id!]: { x: cur.x + dx / camera.zoom, y: cur.y + dy / camera.zoom } } : p;
            });
          } else {
            setCamera(c => ({ ...c, x: c.x + dx, y: c.y + dy }));
          }
          d.x = e.clientX;
          d.y = e.clientY;
        }}
        onPointerUp={() => {
          if (drag.current?.moved) suppressClick.current = true;
          drag.current = undefined;
        }}
        onPointerCancel={() => {
          drag.current = undefined;
        }}
      >
        <defs>
          <marker id="event-arrow-default" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#7c3aed" />
          </marker>
          <marker id="event-arrow-hover" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#5b21b6" />
          </marker>
          <marker id="event-arrow-selected" viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#c026d3" />
          </marker>
        </defs>
        <g transform={`translate(${camera.x} ${camera.y}) translate(400 240) scale(${camera.zoom}) translate(-400 -240)`}>
          {graph.edges.map(e => {
            const from = points[e.source];
            const to = points[e.target];
            if (!from || !to) return null;
            const meta = parallelMeta.get(e) ?? { pairIndex: 0, pairCount: 1, isSelfLoop: e.source === e.target, flipped: false };
            const curve = buildEdgeCurve(from, to, meta.pairIndex, meta.pairCount, meta.isSelfLoop, 12);
            const isSelected = selectedEdgeKey === e.id;
            const isHovered = hoveredEdgeKey === e.id;
            const stroke = isSelected ? "#c026d3" : isHovered ? "#5b21b6" : "#7c3aed";
            const marker = isSelected ? "url(#event-arrow-selected)" : isHovered ? "url(#event-arrow-hover)" : "url(#event-arrow-default)";
            return (
              <g
                key={e.id}
                className="memory-graph-edge"
                data-edge-key={e.id}
                data-edge-id={e.edge.edgeId}
                onMouseEnter={() => setHoveredEdgeKey(e.id)}
                onMouseLeave={() => setHoveredEdgeKey(cur => (cur === e.id ? undefined : cur))}
                onClick={ev => {
                  ev.stopPropagation();
                  if (suppressClick.current) {
                    suppressClick.current = false;
                    return;
                  }
                  onSelectEdge(e.edge);
                }}
              >
                <title>
                  {e.edge.fromSubject.canonicalName} → {e.edge.toSubject.canonicalName} · {e.label}: {e.edge.description}
                </title>
                <path d={curve.path} fill={meta.isSelfLoop ? "transparent" : "none"} stroke="transparent" strokeWidth="14" />
                <path d={curve.path} fill="none" stroke={stroke} strokeWidth={isSelected ? 3.5 : isHovered ? 2.8 : 2.2} markerEnd={marker} />
                <text x={curve.labelX} y={curve.labelY} textAnchor="middle" fill={stroke} fontSize="11" fontWeight={isSelected ? "700" : "500"}>
                  {e.label}
                </text>
              </g>
            );
          })}
          {graph.nodes.map(n => {
            const isSelected = selectedSubjectKey === n.id;
            return (
              <g
                key={n.id}
                className="memory-graph-node"
                data-subject-key={n.id}
                data-subject-id={n.subject.subjectId}
                transform={`translate(${points[n.id]?.x ?? 400} ${points[n.id]?.y ?? 240})`}
                onPointerDown={e => {
                  cancelAnimationFrame(animation.current);
                  e.stopPropagation();
                  suppressClick.current = false;
                  drag.current = {
                    id: n.id,
                    x: e.clientX,
                    y: e.clientY,
                    startX: e.clientX,
                    startY: e.clientY,
                    moved: false,
                    captured: false,
                    pointerId: e.pointerId,
                  };
                }}
                onClick={e => {
                  e.stopPropagation();
                  if (suppressClick.current) {
                    suppressClick.current = false;
                    return;
                  }
                  onSelectSubject(n.subject);
                }}
              >
                <title>
                  {n.subject.canonicalName} ({n.subject.type}) · Wiki: {n.subject.wikiPageId} · section: {n.subject.sectionKey}
                </title>
                {isSelected && <circle r="15" fill="none" stroke="#193e34" strokeWidth="2.5" />}
                <circle r="11" fill={n.subject.visibility === "bot_private" ? "#2563eb" : "#d97706"} />
                <text y="-16" textAnchor="middle" fill="currentColor" fontSize="12" fontWeight={isSelected ? "700" : "500"} pointerEvents="none">
                  {n.subject.canonicalName}
                </text>
              </g>
            );
          })}
        </g>
      </svg>
    </section>
  );
}
