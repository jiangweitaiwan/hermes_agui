import { useEffect, useState } from "react";
import { graph, type FactsResult } from "../api/graph";
import { edgeLabel, type EventItem, type FactEdgeItem, type SubjectItem, type Visibility } from "./explorer-types";
import { RelatedEvents, SourcePanel } from "./SourcePanel";

interface EdgeDetailPanelProps {
  bot: string;
  visibility: Visibility;
  edgeId: string;
  initialEdge?: FactEdgeItem;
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
  onSelectWiki,
  onSelectSubject,
  onSelectEdgeId,
  onSelectEvent,
  onFailure,
}: EdgeDetailPanelProps) {
  const [evidenceStart, setEvidenceStart] = useState(0);
  const [result, setResult] = useState<FactsResult>();
  const [loading, setLoading] = useState(true);

  useEffect(() => {
    setEvidenceStart(0);
  }, [bot, visibility, edgeId]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setLoading(true);
    const params = new URLSearchParams({
      scope: visibility,
      edgeId,
      view: "history",
      limit: "10",
      evidenceStart: String(evidenceStart),
    });
    void graph<FactsResult>(bot, "facts", params, controller.signal)
      .then(v => {
        if (active) setResult(v);
      })
      .catch(e => {
        if (active) onFailure(e.message);
      })
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [bot, visibility, edgeId, evidenceStart]);

  const edge = result?.edges.find(e => e.edgeId === edgeId && e.visibility === visibility) ?? (evidenceStart === 0 ? initialEdge : undefined);
  const fromSubject: SubjectItem | undefined = edge ? { ...edge.fromSubject, visibility: edge.visibility } : undefined;
  const toSubject: SubjectItem | undefined = edge ? { ...edge.toSubject, visibility: edge.visibility } : undefined;

  return (
    <article aria-label="Fact Edge Detail">
      <h3>Fact Edge Detail</h3>
      {loading && !edge && <p role="status">Loading Fact Edge…</p>}
      {!loading && !edge && <p role="status">找不到此 Fact Edge 或已無權存取。</p>}
      {edge && (
        <>
          <p>
            <strong>{edgeLabel(edge)}</strong>
            {edge.relationLabel && edge.relationLabel !== edge.relation ? ` (${edge.relation})` : ""} · {edge.visibility}
          </p>
          <p>
            Endpoints:{" "}
            {fromSubject && (
              <button type="button" onClick={() => onSelectSubject(fromSubject)}>
                {fromSubject.canonicalName}
              </button>
            )}{" "}
            <button type="button" onClick={() => onSelectWiki(edge.visibility, edge.fromSubject.wikiPageId)}>
              Wiki: {edge.fromSubject.wikiPageId}
            </button>{" "}
            →{" "}
            {toSubject && (
              <button type="button" onClick={() => onSelectSubject(toSubject)}>
                {toSubject.canonicalName}
              </button>
            )}{" "}
            <button type="button" onClick={() => onSelectWiki(edge.visibility, edge.toSubject.wikiPageId)}>
              Wiki: {edge.toSubject.wikiPageId}
            </button>
          </p>
          <p>{edge.description}</p>
          <p>
            factKind: {edge.factKind} · relationType: {edge.relationType ?? "—"} · view: {edge.view} · certainty: {edge.certainty} · attribution:{" "}
            {edge.attribution}
          </p>
          <p>
            Time: {edge.time.occurredFrom ?? "時間未知"}
            {edge.time.occurredTo ? ` — ${edge.time.occurredTo}` : ""} · precision: {edge.time.timePrecision}
            {edge.time.originalTimeText ? ` · 原文時間: ${edge.time.originalTimeText}` : ""}
          </p>
          {edge.uncertainty && <p role="status">時間或主張不確定：{edge.uncertainty}</p>}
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
                  Source {v.sourceId} v{v.sourceVersion} · position {v.position} · {v.attribution}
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
          <RelatedEvents bot={bot} scope={edge.visibility} edgeId={edge.edgeId} onSelectEvent={onSelectEvent} />
          <SourcePanel bot={bot} scope={edge.visibility} edgeId={edge.edgeId} />
        </>
      )}
    </article>
  );
}
