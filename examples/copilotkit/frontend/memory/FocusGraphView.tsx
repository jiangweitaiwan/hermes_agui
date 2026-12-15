import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  buildEdgeCurve,
  groupParallelEdges,
  wikiKey,
  type FactEdgeItem,
  type FocusContext,
  type Point,
  type SubjectItem,
  type Visibility,
} from "./explorer-types";
import type { FocusGraphModel, FocusGraphNode } from "./wiki-focus-graph";

export interface FocusGraphViewProps {
  focus: FocusContext;
  graph: FocusGraphModel;
  title?: string;
  subtitle?: string;
  loading: boolean;
  error: string;
  partial?: boolean;
  partialNote?: string;
  emptyMessage?: string;
  toolbar?: ReactNode;
  selectedWikiKey?: string;
  selectedSubjectKey?: string;
  selectedEdgeKey?: string;
  canGoBack: boolean;
  onGoBack: () => void;
  onRetry?: () => void;
  onSelectWiki: (visibility: Visibility, pageId: string) => void;
  onSelectSubject: (subject: SubjectItem) => void;
  onSelectEdge: (edge: FactEdgeItem) => void;
}

function nodeRadius(node: FocusGraphNode): number {
  return node.kind === "wiki" ? 18 : 11;
}

export function FocusGraphView({
  focus,
  graph,
  title,
  subtitle,
  loading,
  error,
  partial,
  partialNote,
  emptyMessage,
  toolbar,
  selectedWikiKey,
  selectedSubjectKey,
  selectedEdgeKey,
  canGoBack,
  onGoBack,
  onRetry,
  onSelectWiki,
  onSelectSubject,
  onSelectEdge,
}: FocusGraphViewProps) {
  const rawUid = useId();
  const markerPrefix = `fg-${rawUid.replace(/[^a-zA-Z0-9_-]/g, "")}`;
  const arrowDefaultId = `${markerPrefix}-arrow-default`;
  const arrowHoverId = `${markerPrefix}-arrow-hover`;
  const arrowSelectedId = `${markerPrefix}-arrow-selected`;

  const [points, setPoints] = useState<Record<string, Point>>({});
  const [camera, setCamera] = useState({ x: 0, y: 0, zoom: 1 });
  const [hoveredEdgeKey, setHoveredEdgeKey] = useState<string>();
  const animation = useRef(0);
  const drag = useRef<
    { id?: string; x: number; y: number; startX: number; startY: number; moved: boolean; captured: boolean; pointerId: number } | undefined
  >(undefined);
  const suppressClick = useRef(false);

  // Recompute layout ONLY when graph structure changes — never on selection/highlight changes.
  useEffect(() => {
    if (focus.kind === "none" || !graph.nodes.length) {
      setPoints({});
      setCamera({ x: 0, y: 0, zoom: 1 });
      return;
    }

    const positions: Record<string, Point> = {};
    const wikiNodes = graph.nodes.filter(n => n.kind === "wiki");
    const internalSubjects = graph.nodes.filter(n => n.kind === "subject" && !n.isExternal);
    const externalSubjects = graph.nodes.filter(n => n.kind === "subject" && n.isExternal);

    if (focus.kind === "wiki" && wikiNodes.length) {
      // Deterministic layered initial positions: Wiki container at top-center, internal subjects in middle arc, external subjects around outer ring.
      positions[wikiNodes[0].id] = { x: 400, y: 95 };
      internalSubjects.forEach((n, i) => {
        const spread = Math.min(540, Math.max(180, internalSubjects.length * 130));
        const x = internalSubjects.length === 1 ? 400 : 400 - spread / 2 + (spread * i) / (internalSubjects.length - 1);
        positions[n.id] = { x, y: 235 + (i % 2) * 28 };
      });
      externalSubjects.forEach((n, i) => {
        const spread = Math.min(620, Math.max(200, externalSubjects.length * 140));
        const x = externalSubjects.length === 1 ? 400 : 400 - spread / 2 + (spread * i) / (externalSubjects.length - 1);
        positions[n.id] = { x, y: 385 - (i % 2) * 24 };
      });
    } else if (focus.kind === "edge") {
      if (graph.nodes.length === 1) {
        positions[graph.nodes[0].id] = { x: 400, y: 240 };
      } else {
        positions[graph.nodes[0].id] = { x: 250, y: 240 };
        positions[graph.nodes[1].id] = { x: 550, y: 240 };
      }
    } else {
      graph.nodes.forEach((n, i) => {
        positions[n.id] = {
          x: 400 + 185 * Math.cos(i * 2.4),
          y: 240 + 155 * Math.sin(i * 2.4),
        };
      });
    }

    const allLinks = [
      ...graph.containmentLinks.map(l => ({ source: l.source, target: l.target, strength: 0.014 })),
      ...graph.edges.map(e => ({ source: e.source, target: e.target, strength: 0.011 })),
    ];

    let frame = 0;
    let ticks = 0;
    const maxTicks = focus.kind === "edge" ? 1 : 120;

    function step() {
      const nodes = graph.nodes;
      if (focus.kind !== "edge") {
        for (let i = 0; i < nodes.length; i++) {
          for (let j = i + 1; j < nodes.length; j++) {
            const a = positions[nodes[i].id];
            const b = positions[nodes[j].id];
            const dx = a.x - b.x;
            const dy = a.y - b.y;
            const distance = Math.max(60, dx * dx + dy * dy);
            a.x += (dx * 120) / distance;
            a.y += (dy * 120) / distance;
            b.x -= (dx * 120) / distance;
            b.y -= (dy * 120) / distance;
          }
        }
        for (const link of allLinks) {
          const a = positions[link.source];
          const b = positions[link.target];
          if (!a || !b || a === b) continue;
          const dx = (b.x - a.x) * link.strength;
          const dy = (b.y - a.y) * link.strength;
          a.x += dx;
          a.y += dy;
          b.x -= dx;
          b.y -= dy;
        }
        for (const n of nodes) {
          const p = positions[n.id];
          const targetY = n.kind === "wiki" ? 110 : 245;
          p.x += (400 - p.x) * 0.004;
          p.y += (targetY - p.y) * 0.004;
        }
      }
      setPoints(Object.fromEntries(Object.entries(positions).map(([id, p]) => [id, { ...p }])));
      if (++ticks < maxTicks) animation.current = frame = requestAnimationFrame(step);
    }

    setCamera({ x: 0, y: 0, zoom: 1 });
    animation.current = frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [focus.kind, graph]);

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
    const nextZoom = Math.min(2, 680 / Math.max(1, right - left + 80), 360 / Math.max(1, bottom - top + 80));
    setCamera({ zoom: nextZoom, x: (400 - (left + right) / 2) * nextZoom, y: (240 - (top + bottom) / 2) * nextZoom });
  }

  if (focus.kind === "none") {
    return (
      <section aria-label="Focus graph" className="focus-graph-section" data-layer="l3" data-focus-kind="none">
        <h3>Focus Graph (Subject-level)</h3>
        <p role="status">點選上方 Knowledge Graph 的 Wiki 節點、Fact Edge，或從詳情中的 Related Events 開啟局部 Subject-level Focus Graph。</p>
      </section>
    );
  }

  const modeLabel =
    focus.kind === "wiki" ? "Wiki Focus" : focus.kind === "event" ? "Event Focus" : "Edge Focus";
  const subjectCount = graph.nodes.filter(n => n.kind === "subject").length;
  const externalCount = graph.nodes.filter(n => n.kind === "subject" && n.isExternal).length;

  return (
    <section
      aria-label="Focus graph"
      className="focus-graph-section"
      data-layer="l3"
      data-focus-kind={focus.kind}
    >
      <div className="focus-graph-header">
        <div>
          <h3>
            {modeLabel}
            {title ? `：${title}` : ""}
          </h3>
          {subtitle && <p className="focus-graph-subtitle">{subtitle}</p>}
        </div>
        <div className="focus-graph-actions">
          <button type="button" disabled={!canGoBack} onClick={onGoBack}>
            Back to previous focus
          </button>
        </div>
      </div>

      {toolbar && <div className="focus-graph-toolbar">{toolbar}</div>}

      <p className="focus-graph-legend">
        {focus.kind === "wiki" && "▢ 綠框 Wiki 容器 · ┄ 虛線包含（非 Fact） · "}
        ● 實心圓 內部 Subject
        {focus.kind === "wiki" && ` · ◌ 虛線框 外部 Subject (${externalCount})`}
        {" · ⟶ 紫線 Fact Edge · "}
        {subjectCount} Subject nodes / {graph.edges.length} Fact edges
      </p>

      {loading && <p role="status">Loading focus graph…</p>}
      {error && (
        <div role="alert" className="focus-graph-error">
          <span>{error}</span>
          {onRetry && (
            <button type="button" onClick={onRetry}>
              重試 Focus Graph
            </button>
          )}
        </div>
      )}
      {partial && (
        <p role="status" className="focus-graph-partial">
          {partialNote || "Partial：目前僅顯示已載入的部分局部圖譜，結果可能不完整。"}
        </p>
      )}
      {!loading && !error && !graph.nodes.length && (
        <p role="status">{emptyMessage || "目前焦點沒有可存取的節點或邊。"}</p>
      )}

      {!!graph.nodes.length && (
        <>
          <div className="focus-graph-controls">
            <button type="button" onClick={() => zoom(1.25)} aria-label="Focus zoom in">
              ＋
            </button>
            <button type="button" onClick={() => zoom(0.8)} aria-label="Focus zoom out">
              －
            </button>
            <button type="button" onClick={fit}>
              Fit focus graph
            </button>
          </div>
          <svg
            className="focus-graph-svg"
            viewBox="0 0 800 480"
            role="img"
            aria-label={`${modeLabel} Subject-level 局部圖譜；點選節點或邊只更新 L2 詳情與高亮，不重建此圖`}
            onPointerDown={e => {
              suppressClick.current = false;
              drag.current = {
                x: e.clientX,
                y: e.clientY,
                startX: e.clientX,
                startY: e.clientY,
                moved: false,
                captured: false,
                pointerId: e.pointerId,
              };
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
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#7c3aed" />
              </marker>
              <marker id={arrowHoverId} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#5b21b6" />
              </marker>
              <marker id={arrowSelectedId} viewBox="0 0 10 10" refX="8" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse">
                <path d="M 0 1 L 10 5 L 0 9 z" fill="#c026d3" />
              </marker>
            </defs>
            <g transform={`translate(${camera.x} ${camera.y}) translate(400 240) scale(${camera.zoom}) translate(-400 -240)`}>
              {/* UI-only containment links: Wiki container -> internal Subjects (not Facts) */}
              {graph.containmentLinks.map(link => {
                const from = points[link.source];
                const to = points[link.target];
                if (!from || !to) return null;
                return (
                  <line
                    key={link.id}
                    className="focus-containment-link"
                    data-containment-link={link.id}
                    x1={from.x}
                    y1={from.y}
                    x2={to.x}
                    y2={to.y}
                    stroke="#64748b"
                    strokeWidth="1.4"
                    strokeDasharray="5 4"
                    opacity="0.7"
                    pointerEvents="none"
                  />
                );
              })}

              {/* Subject-to-Subject Fact Edges */}
              {graph.edges.map(e => {
                const from = points[e.source];
                const to = points[e.target];
                if (!from || !to) return null;
                const meta = parallelMeta.get(e) ?? { pairIndex: 0, pairCount: 1, isSelfLoop: e.source === e.target, flipped: false };
                const curve = buildEdgeCurve(from, to, meta.pairIndex, meta.pairCount, meta.isSelfLoop, 12);
                const isSelected = selectedEdgeKey === e.id;
                const isHovered = hoveredEdgeKey === e.id;
                const stroke = isSelected ? "#c026d3" : isHovered ? "#5b21b6" : "#7c3aed";
                const marker = isSelected ? `url(#${arrowSelectedId})` : isHovered ? `url(#${arrowHoverId})` : `url(#${arrowDefaultId})`;
                return (
                  <g
                    key={e.id}
                    className="focus-graph-edge"
                    data-edge-key={e.id}
                    data-edge-id={e.edge.edgeId}
                    data-selected={isSelected ? "true" : "false"}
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
                    {isSelected && <path d={curve.path} fill="none" stroke="#f5d0fe" strokeWidth="7" opacity="0.85" />}
                    <path
                      d={curve.path}
                      fill="none"
                      stroke={stroke}
                      strokeWidth={isSelected ? 3.5 : isHovered ? 2.8 : 2.2}
                      markerEnd={marker}
                    />
                    <text
                      x={curve.labelX}
                      y={curve.labelY}
                      textAnchor="middle"
                      fill={stroke}
                      fontSize="11"
                      fontWeight={isSelected ? "700" : "500"}
                      textDecoration={isSelected ? "underline" : undefined}
                    >
                      {e.label}
                    </text>
                  </g>
                );
              })}

              {/* Wiki container and Subject nodes */}
              {graph.nodes.map(n => {
                const pos = points[n.id];
                const x = pos?.x ?? 400;
                const y = pos?.y ?? 240;

                if (n.kind === "wiki") {
                  const wKey = wikiKey(n.visibility, n.pageId);
                  const isSelected = selectedWikiKey === wKey;
                  return (
                    <g
                      key={n.id}
                      className="focus-graph-node focus-wiki-node"
                      data-node-kind="wiki"
                      data-wiki-key={wKey}
                      data-selected={isSelected ? "true" : "false"}
                      transform={`translate(${x} ${y})`}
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
                        onSelectWiki(n.visibility, n.pageId);
                      }}
                    >
                      <title>Wiki 容器：{n.title} ({n.pageId})</title>
                      {isSelected && (
                        <rect x="-56" y="-22" width="112" height="44" rx="10" fill="none" stroke="#193e34" strokeWidth="3" strokeDasharray="4 2" />
                      )}
                      <rect
                        x="-50"
                        y="-16"
                        width="100"
                        height="32"
                        rx="8"
                        fill={n.visibility === "bot_private" ? "#e0f2fe" : "#fef3c7"}
                        stroke={n.visibility === "bot_private" ? "#0369a1" : "#b45309"}
                        strokeWidth={isSelected ? 2.5 : 1.8}
                      />
                      <text y="4" textAnchor="middle" fill="#0f172a" fontSize="11" fontWeight="700" pointerEvents="none">
                        {n.title.length > 14 ? `${n.title.slice(0, 13)}…` : n.title}
                      </text>
                    </g>
                  );
                }

                const isSelected = selectedSubjectKey === n.id;
                const r = nodeRadius(n);
                const fill = n.isExternal
                  ? "#f8fafc"
                  : n.subject.visibility === "bot_private"
                    ? "#2563eb"
                    : "#d97706";
                const strokeColor = n.subject.visibility === "bot_private" ? "#1d4ed8" : "#b45309";
                return (
                  <g
                    key={n.id}
                    className={`focus-graph-node ${n.isExternal ? "focus-subject-external" : "focus-subject-internal"}`}
                    data-node-kind="subject"
                    data-external={n.isExternal ? "true" : "false"}
                    data-subject-key={n.id}
                    data-subject-id={n.subject.subjectId}
                    data-selected={isSelected ? "true" : "false"}
                    transform={`translate(${x} ${y})`}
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
                      {n.subject.canonicalName} ({n.subject.type}) · {n.isExternal ? "外部 Subject" : "本頁 Subject"} · Wiki: {n.subject.wikiPageId}
                    </title>
                    {isSelected && <circle r={r + 5} fill="none" stroke="#193e34" strokeWidth="2.8" strokeDasharray="4 2" />}
                    <circle
                      r={r}
                      fill={fill}
                      stroke={strokeColor}
                      strokeWidth={n.isExternal ? 2 : isSelected ? 2 : 1}
                      strokeDasharray={n.isExternal ? "3 2" : undefined}
                    />
                    <text
                      y={-(r + 5)}
                      textAnchor="middle"
                      fill="currentColor"
                      fontSize="12"
                      fontWeight={isSelected ? "700" : "500"}
                      textDecoration={isSelected ? "underline" : undefined}
                      pointerEvents="none"
                    >
                      {n.subject.canonicalName}
                      {n.isExternal ? " ↗" : ""}
                    </text>
                  </g>
                );
              })}
            </g>
          </svg>
        </>
      )}
    </section>
  );
}
