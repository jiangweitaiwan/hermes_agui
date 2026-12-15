import { useEffect, useId, useMemo, useRef, useState } from "react";
import type { NetworkResult, PageSummary } from "../api/graph";
import { buildEdgeCurve, edgeKey, edgeLabel, groupParallelEdges, type FactEdgeItem, type Point } from "./explorer-types";

interface GraphViewProps {
  network: NetworkResult;
  selectedWikiKey?: string;
  selectedEdgeKey?: string;
  highlightWikiKeys?: Set<string>;
  highlightEdgeKeys?: Set<string>;
  onSelectWiki: (page: PageSummary) => void;
  onSelectEdge: (edge: FactEdgeItem) => void;
}

export function GraphView({
  network,
  selectedWikiKey,
  selectedEdgeKey,
  highlightWikiKeys,
  highlightEdgeKeys,
  onSelectWiki,
  onSelectEdge,
}: GraphViewProps) {
  const rawUid = useId();
  const markerPrefix = `l1-${rawUid.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const arrowDefaultId = `${markerPrefix}-fact-arrow-default`;
  const arrowHoverId = `${markerPrefix}-fact-arrow-hover`;
  const arrowSelectedId = `${markerPrefix}-fact-arrow-selected`;
  const [points, setPoints] = useState<Record<string, Point>>({});
  const [camera, setCamera] = useState({ x: 0, y: 0, zoom: 1 });
  const [degreeSize, setDegreeSize] = useState(true);
  const [hoveredEdgeKey, setHoveredEdgeKey] = useState<string>();
  const animation = useRef(0);
  const drag = useRef<
    { id?: string; x: number; y: number; startX: number; startY: number; moved: boolean; captured: boolean; pointerId: number } | undefined
  >(undefined);
  const suppressClick = useRef(false);

  useEffect(() => {
    const positions = Object.fromEntries(
      network.nodes.map((n, i) => [n.id, { x: 400 + 200 * Math.cos(i * 2.4), y: 240 + 180 * Math.sin(i * 2.4) }]),
    );
    const links = [
      ...network.edges,
      ...(network.factEdges ?? []).map(e => ({
        source: `${e.visibility}:${e.fromSubject.wikiPageId}`,
        target: `${e.visibility}:${e.toSubject.wikiPageId}`,
      })),
    ];
    let frame = 0;
    let ticks = 0;
    function step() {
      const nodes = network.nodes;
      for (let i = 0; i < nodes.length; i++) {
        for (let j = i + 1; j < nodes.length; j++) {
          const a = positions[nodes[i].id];
          const b = positions[nodes[j].id];
          const dx = a.x - b.x;
          const dy = a.y - b.y;
          const distance = Math.max(40, dx * dx + dy * dy);
          a.x += (dx * 80) / distance;
          a.y += (dy * 80) / distance;
          b.x -= (dx * 80) / distance;
          b.y -= (dy * 80) / distance;
        }
      }
      for (const edge of links) {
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
        p.x += (400 - p.x) * 0.003;
        p.y += (240 - p.y) * 0.003;
      }
      setPoints(Object.fromEntries(Object.entries(positions).map(([id, p]) => [id, { ...p }])));
      if (++ticks < 160) animation.current = frame = requestAnimationFrame(step);
    }
    setCamera({ x: 0, y: 0, zoom: 1 });
    animation.current = frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [network]);

  const factEdges = network.factEdges ?? [];
  const parallelMeta = useMemo(
    () =>
      groupParallelEdges(factEdges, e => ({
        source: `${e.visibility}:${e.fromSubject.wikiPageId}`,
        target: `${e.visibility}:${e.toSubject.wikiPageId}`,
      })),
    [factEdges],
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

  function nodeRadius(nodeId: string) {
    if (!degreeSize) return 9;
    const wikiDegree = network.edges.filter(e => e.source === nodeId || e.target === nodeId).length;
    const factDegree = factEdges.filter(
      e => `${e.visibility}:${e.fromSubject.wikiPageId}` === nodeId || `${e.visibility}:${e.toSubject.wikiPageId}` === nodeId,
    ).length;
    return 7 + Math.min(12, wikiDegree + factDegree);
  }

  return (
    <section aria-label="Knowledge graph" data-layer="l1">
      <h3>Knowledge graph</h3>
      <p>
        ● 藍色 Bot Private · ● 橘色 Shared · ┄ 灰線 Wiki link · ⟶ 紫線 Fact Edge · {network.nodes.length} Wiki nodes / {network.edges.length} links /{" "}
        {factEdges.length} facts
      </p>
      <button onClick={() => zoom(1.25)} aria-label="Zoom in">
        ＋
      </button>
      <button onClick={() => zoom(0.8)} aria-label="Zoom out">
        －
      </button>
      <button onClick={fit}>Fit graph</button>
      <label>
        <input type="checkbox" checked={degreeSize} onChange={e => setDegreeSize(e.target.checked)} />
        Degree size
      </label>
      <svg
        className="memory-graph"
        viewBox="0 0 800 480"
        role="img"
        aria-label="可拖曳圖譜；點選 Wiki 節點或紫色 Fact Edge 查看詳情；鍵盤請使用下方清單"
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
          <marker id={arrowDefaultId} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="6" markerHeight="6" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#8b5cf6" />
          </marker>
          <marker id={arrowHoverId} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#6d28d9" />
          </marker>
          <marker id={arrowSelectedId} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
            <path d="M 0 1 L 10 5 L 0 9 z" fill="#c026d3" />
          </marker>
        </defs>
        <g transform={`translate(${camera.x} ${camera.y}) translate(400 240) scale(${camera.zoom}) translate(-400 -240)`}>
          {network.edges.map(e => (
            <line
              key={`${e.source}/${e.target}`}
              x1={points[e.source]?.x}
              y1={points[e.source]?.y}
              x2={points[e.target]?.x}
              y2={points[e.target]?.y}
              stroke="#94a3b8"
              strokeWidth="1.2"
              strokeDasharray="4 3"
              opacity={highlightEdgeKeys?.size ? 0.25 : 0.75}
            />
          ))}
          {factEdges.map(e => {
            const sourceId = `${e.visibility}:${e.fromSubject.wikiPageId}`;
            const targetId = `${e.visibility}:${e.toSubject.wikiPageId}`;
            const from = points[sourceId];
            const to = points[targetId];
            if (!from || !to) return null;
            const key = edgeKey(e.visibility, e.edgeId);
            const meta = parallelMeta.get(e) ?? { pairIndex: 0, pairCount: 1, isSelfLoop: sourceId === targetId, flipped: false };
            const curve = buildEdgeCurve(from, to, meta.pairIndex, meta.pairCount, meta.isSelfLoop, nodeRadius(targetId));
            const isSelected = selectedEdgeKey === key;
            const isHovered = hoveredEdgeKey === key;
            const isHighlighted = highlightEdgeKeys?.has(key);
            const dimmed = Boolean(highlightEdgeKeys?.size && !isHighlighted && !isSelected);
            const stroke = isSelected ? "#c026d3" : isHovered ? "#6d28d9" : "#8b5cf6";
            const marker = isSelected ? `url(#${arrowSelectedId})` : isHovered ? `url(#${arrowHoverId})` : `url(#${arrowDefaultId})`;
            const label = edgeLabel(e);
            return (
              <g
                key={`fact/${key}`}
                className="memory-graph-edge"
                data-edge-key={key}
                data-edge-id={e.edgeId}
                opacity={dimmed ? 0.22 : 1}
                onMouseEnter={() => setHoveredEdgeKey(key)}
                onMouseLeave={() => setHoveredEdgeKey(cur => (cur === key ? undefined : cur))}
                onClick={ev => {
                  ev.stopPropagation();
                  if (suppressClick.current) {
                    suppressClick.current = false;
                    return;
                  }
                  onSelectEdge(e);
                }}
              >
                <title>
                  {e.fromSubject.canonicalName} → {e.toSubject.canonicalName} · {label}: {e.description} · {e.time.occurredFrom ?? "時間未知"} ·{" "}
                  {e.view}
                </title>
                <path d={curve.path} fill={meta.isSelfLoop ? "transparent" : "none"} stroke="transparent" strokeWidth="14" />
                <path
                  d={curve.path}
                  fill="none"
                  stroke={stroke}
                  strokeWidth={isSelected ? 3.5 : isHovered || isHighlighted ? 2.8 : 2}
                  markerEnd={marker}
                />
                {(isSelected || isHovered) && (
                  <text x={curve.labelX} y={curve.labelY} textAnchor="middle" fill={stroke} fontSize="11" fontWeight="600">
                    {label}
                  </text>
                )}
              </g>
            );
          })}
          {network.nodes.map(n => {
            const isSelected = selectedWikiKey === n.id;
            const isHighlighted = highlightWikiKeys?.has(n.id);
            const dimmed = Boolean(highlightWikiKeys?.size && !isHighlighted && !isSelected);
            const r = nodeRadius(n.id);
            return (
              <g
                key={n.id}
                className="memory-graph-node"
                data-wiki-key={n.id}
                opacity={dimmed ? 0.3 : 1}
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
                  onSelectWiki(n);
                }}
              >
                {isSelected && <circle r={r + 4} fill="none" stroke="#193e34" strokeWidth="2.5" />}
                <circle r={r} fill={n.visibility === "bot_private" ? "#408edd" : "#e6a13d"} />
                <text y={-(r + 5)} textAnchor="middle" fill="currentColor" fontSize="12" fontWeight={isSelected ? "700" : "400"} pointerEvents="none">
                  {n.title}
                </text>
              </g>
            );
          })}
        </g>
      </svg>
    </section>
  );
}
