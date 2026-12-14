import { useEffect, useState } from "react";
import { graph, type FactsResult, type Scope } from "../api/graph";
import { edgeKey, edgeLabel, type FactEdgeItem, type SubjectItem } from "./explorer-types";

interface FactTimelineProps {
  bot: string;
  scope: Scope;
  query: string;
  view: string;
  selectedEdgeKey?: string;
  onViewChange: (view: string) => void;
  onSelectEdge: (edge: FactEdgeItem) => void;
  onSelectSubject?: (subject: SubjectItem) => void;
  onFailure: (message: string) => void;
}

export function FactTimeline({
  bot,
  scope,
  query,
  view,
  selectedEdgeKey,
  onViewChange,
  onSelectEdge,
  onSelectSubject,
  onFailure,
}: FactTimelineProps) {
  const [result, setResult] = useState<FactsResult>();
  const [cursor, setCursor] = useState("");

  useEffect(() => {
    setCursor("");
  }, [bot, scope, query, view]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setResult(undefined);
    const params = new URLSearchParams({ scope, view, limit: "50" });
    if (query) params.set("q", query);
    if (cursor) params.set("cursor", cursor);
    void graph<FactsResult>(bot, "facts", params, controller.signal)
      .then(v => {
        if (active) setResult(v);
      })
      .catch(e => {
        if (active) onFailure(e.message);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [bot, scope, query, view, cursor]);

  const sortedEdges = result
    ? result.edges.slice().sort((a, b) => (a.time.occurredFrom ?? "9999").localeCompare(b.time.occurredFrom ?? "9999"))
    : [];

  return (
    <section aria-label="Fact timeline">
      <h3>Fact Edges</h3>
      <p>
        搜尋範圍：{scope} · 檢視：{view === "current" ? "最新狀態" : "歷史"}（不套用 Wiki Page type / Verification 篩選）
      </p>
      <label>
        時間檢視
        <select
          value={view}
          onChange={e => {
            onViewChange(e.target.value);
            setCursor("");
          }}
        >
          <option value="current">只看最新狀態</option>
          <option value="history">查看歷史</option>
        </select>
      </label>
      {!result ? (
        <p role="status">Loading facts…</p>
      ) : (
        <>
          {!!result.subjects.length && onSelectSubject && (
            <details>
              <summary>符合的 Subjects（{result.subjects.length}）</summary>
              <ul>
                {result.subjects.map(s => (
                  <li key={`${s.visibility}:${s.subjectId}`}>
                    <button type="button" onClick={() => onSelectSubject(s)}>
                      {s.canonicalName} · {s.type} · Wiki {s.wikiPageId}
                    </button>
                  </li>
                ))}
              </ul>
            </details>
          )}
          {!sortedEdges.length && <p role="status">此範圍沒有可用的 Fact Edge。</p>}
          <ol aria-label="Fact edges">
            {sortedEdges.map(e => {
              const key = edgeKey(e.visibility, e.edgeId);
              const isSelected = selectedEdgeKey === key;
              return (
                <li key={key}>
                  <button type="button" aria-pressed={isSelected} onClick={() => onSelectEdge(e)}>
                    {e.time.occurredFrom ?? "時間未知"}
                    {e.time.occurredTo ? ` — ${e.time.occurredTo}` : ""} · {e.fromSubject.canonicalName} → {e.toSubject.canonicalName} ·{" "}
                    {edgeLabel(e)} · {e.view}
                  </button>
                  <p>{e.description}</p>
                </li>
              );
            })}
          </ol>
          {result.partial && <p role="status">Partial：目前為有界查詢視窗，結果可能不完整。</p>}
          {result.nextCursor && (
            <button
              onClick={() => {
                setResult(undefined);
                setCursor(result.nextCursor!);
              }}
            >
              下一頁 Fact Edges
            </button>
          )}
        </>
      )}
    </section>
  );
}
