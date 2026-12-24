import { useEffect, useState } from "react";
import { graph, type FactsResult } from "../api/graph";
import { edgeKey, edgeLabel, type EventItem, type FactEdgeItem, type SubjectItem, type Visibility } from "./explorer-types";
import { RawDataPanel } from "./RawDataPanel";
import { RelatedEvents, SourcePanel, type RelatedEventsState } from "./SourcePanel";

interface EdgeDetailPanelProps {
  bot: string;
  visibility: Visibility;
  edgeId: string;
  initialEdge?: FactEdgeItem;
  onEdgeLoaded?: (edge: FactEdgeItem) => void;
  onEventsStateChange?: (state: RelatedEventsState) => void;
  onSelectWiki: (visibility: Visibility, pageId: string) => void;
  onSelectSubject: (subject: SubjectItem) => void;
  onSelectEdgeId: (visibility: Visibility, edgeId: string) => void;
  onSelectEvent: (event: EventItem) => void;
  onFailure: (message: string) => void;
}

export function EdgeDetailPanel({
  bot,
  visibility,
  edgeId,
  initialEdge,
  onEdgeLoaded,
  onEventsStateChange,
  onSelectWiki,
  onSelectSubject,
  onSelectEdgeId,
  onSelectEvent,
  onFailure,
}: EdgeDetailPanelProps) {
  const [evidenceStart, setEvidenceStart] = useState(0);
  const [result, setResult] = useState<FactsResult>();
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState("");
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    setEvidenceStart(0);
    setError("");
  }, [bot, visibility, edgeId]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setLoading(true);
    setError("");
    const params = new URLSearchParams({
      scope: visibility,
      edgeId,
      view: "history",
      limit: "10",
      evidenceStart: String(evidenceStart),
    });
    void graph<FactsResult>(bot, "facts", params, controller.signal)
      .then(v => {
        if (!active) return;
        setResult(v);
        const found = v.edges.find(e => e.edgeId === edgeId && e.visibility === visibility);
        if (found) onEdgeLoaded?.(found);
      })
      .catch(e => {
        if (!active) return;
        const msg = (e as Error).message;
        if (msg.includes("Unauthorized")) onFailure(msg);
        else setError(msg);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [bot, visibility, edgeId, evidenceStart, retryNonce]);

  const edge = result?.edges.find(e => e.edgeId === edgeId && e.visibility === visibility) ?? (evidenceStart === 0 ? initialEdge : undefined);
  const fromSubject: SubjectItem | undefined = edge ? { ...edge.fromSubject, visibility: edge.visibility } : undefined;
  const toSubject: SubjectItem | undefined = edge ? { ...edge.toSubject, visibility: edge.visibility } : undefined;

  const semanticCues: string[] = [];
  if (edge) {
    if (edge.view === "history") semanticCues.push("歷史狀態（非目前最新）");
    if (edge.status && edge.status !== "active") semanticCues.push(`狀態：${edge.status}`);
    if (edge.certainty && edge.certainty !== "reported") {
      semanticCues.push(`不確定性：${edge.certainty}`);
    }
    if (edge.uncertainty) semanticCues.push(`不確定說明：${edge.uncertainty}`);
  }

  return (
    <article aria-label="Fact Edge Detail">
      <h3>Fact Edge Detail</h3>
      {loading && !edge && <p role="status">Loading Fact Edge…</p>}
      {error && (
        <p role="alert">
          {error}{" "}
          <button type="button" onClick={() => setRetryNonce(n => n + 1)}>
            重試
          </button>
        </p>
      )}
      {!loading && !error && !edge && <p role="status">找不到此 Fact Edge 或已無權存取。</p>}
      {edge && (
        <>
          <p className="edge-semantic-header">
            {fromSubject && (
              <button type="button" onClick={() => onSelectSubject(fromSubject)}>
                {fromSubject.canonicalName}
              </button>
            )}{" "}
            →{" "}
            {toSubject && (
              <button type="button" onClick={() => onSelectSubject(toSubject)}>
                {toSubject.canonicalName}
              </button>
            )}{" "}
            · <strong>{edgeLabel(edge)}</strong>
            {" · "}
            <span>
              {edge.time.occurredFrom ?? "時間未知"}
              {edge.time.occurredTo ? ` — ${edge.time.occurredTo}` : ""}
            </span>
          </p>
          <p className="edge-semantic-narrative">{edge.description}</p>
          {!!semanticCues.length && (
            <p role="status" className="semantic-cue">
              語意提示：{semanticCues.join(" · ")}
            </p>
          )}
          <p>
            Wiki：
            {edge.fromSubject.wikiPageId && (
              <button type="button" onClick={() => onSelectWiki(edge.visibility, edge.fromSubject.wikiPageId)}>
                {edge.fromSubject.wikiPageId}
              </button>
            )}
            {edge.toSubject.wikiPageId && edge.toSubject.wikiPageId !== edge.fromSubject.wikiPageId && (
              <>
                {" / "}
                <button type="button" onClick={() => onSelectWiki(edge.visibility, edge.toSubject.wikiPageId)}>
                  {edge.toSubject.wikiPageId}
                </button>
              </>
            )}
          </p>

          <RelatedEvents
            bot={bot}
            scope={edge.visibility}
            edgeId={edge.edgeId}
            onSelectEvent={onSelectEvent}
            onStateChange={onEventsStateChange}
          />

          <RawDataPanel
            selectionKey={edgeKey(visibility, edgeId)}
            title="Raw Data, Evidence & Sources"
            data={result ?? edge}
            partial={Boolean(result?.partial || edge.evidenceStart + edge.evidence.length < edge.evidenceTotal)}
            note={`Evidence ${edge.evidenceStart + 1}–${Math.min(edge.evidenceStart + edge.evidence.length, edge.evidenceTotal)} / ${edge.evidenceTotal}`}
          >
            <section aria-label="Edge technical metadata">
              <h4>Technical Metadata</h4>
              <p>
                edgeId: {edge.edgeId} · visibility: {edge.visibility} · relation: {edge.relation} · factKind: {edge.factKind} · relationType:{" "}
                {edge.relationType ?? "—"} · view: {edge.view} · certainty: {edge.certainty} · status: {edge.status} · attribution:{" "}
                {edge.attribution}
              </p>
              <p>
                precision: {edge.time.timePrecision}
                {edge.time.originalTimeText ? ` · 原文時間: ${edge.time.originalTimeText}` : ""} · recordedAt: {edge.recordedAt}
              </p>
            </section>

            {!!edge.changes.length && (
              <section aria-label="Earlier states">
                <h4>較早狀態</h4>
                <ul>
                  {edge.changes.map(c => (
                    <li key={c.edgeId}>
                      <button type="button" onClick={() => onSelectEdgeId(edge.visibility, c.edgeId)}>
                        {c.time.occurredFrom ?? "時間未知"} · {c.description}
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
            )}

            <section aria-label="Edge evidence">
              <h4>Evidence</h4>
              <ul>
                {edge.evidence.map((v, i) => (
                  <li key={`${v.sourceId}:${v.sourceVersion}:${v.quoteHash}:${i}`}>
                    <blockquote>{v.quote}</blockquote>
                    {v.messageId ? `Message ${v.messageId} · ` : ""}Source {v.sourceId} v{v.sourceVersion} · position {v.position} · {v.attribution}
                  </li>
                ))}
              </ul>
              <p>
                Evidence {edge.evidenceStart + 1}–{Math.min(edge.evidenceStart + edge.evidence.length, edge.evidenceTotal)} / {edge.evidenceTotal}
              </p>
              {edge.evidenceStart + 4 < edge.evidenceTotal && (
                <button type="button" disabled={loading} onClick={() => setEvidenceStart(edge.evidenceStart + 4)}>
                  更多來源證據
                </button>
              )}
            </section>

            <section aria-label="Edge provenance">
              <h4>Provenance</h4>
              <ul>
                {edge.provenance.map((p, i) => (
                  <li key={i}>{"kind" in p ? `Document ${p.title} v${p.version}` : `Bot ${p.botId} · thread ${p.threadId} · run ${p.runId}`}</li>
                ))}
              </ul>
            </section>

            <SourcePanel bot={bot} scope={edge.visibility} edgeId={edge.edgeId} />
          </RawDataPanel>
        </>
      )}
    </article>
  );
}
