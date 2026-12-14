import { useEffect, useMemo, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { graph, type FactsResult, type PageDetail, type Scope } from "../api/graph";
import {
  edgeKey,
  edgeLabel,
  type EventItem,
  type FactEdgeItem,
  type SubjectItem,
  type Visibility,
} from "./explorer-types";
import { RelatedEvents, SourcePanel } from "./SourcePanel";

interface SubjectDetailPanelProps {
  bot: string;
  scope: Scope;
  visibility: Visibility;
  subjectId: string;
  pageId: string;
  initialSubject?: SubjectItem;
  onSelectWiki: (visibility: Visibility, pageId: string) => void;
  onSelectSubject: (subject: SubjectItem) => void;
  onSelectEdge: (edge: FactEdgeItem) => void;
  onSelectEvent: (event: EventItem) => void;
  onFailure: (message: string) => void;
}

/** Extracts the Markdown section matching sectionKey or canonicalName if present. */
export function extractWikiSection(body: string, sectionKey: string, canonicalName: string): string | undefined {
  const lines = body.split(/\r?\n/);
  const normalizedKey = sectionKey.trim().toLowerCase();
  const normalizedName = canonicalName.trim().toLowerCase();
  let start = -1;
  let startLevel = 0;

  for (let i = 0; i < lines.length; i++) {
    const match = lines[i].match(/^(#{1,6})\s+(.+?)\s*$/);
    if (!match) continue;
    const level = match[1].length;
    const heading = match[2].trim().toLowerCase();
    const slug = heading.replace(/[^\p{L}\p{N}_-]+/gu, "_").replace(/^_+|_+$/g, "");
    if (start === -1) {
      if (heading === normalizedName || heading === normalizedKey || slug === normalizedKey || heading.includes(normalizedName)) {
        start = i;
        startLevel = level;
      }
    } else if (level <= startLevel) {
      return lines.slice(start, i).join("\n").trim();
    }
  }
  return start >= 0 ? lines.slice(start).join("\n").trim() : undefined;
}

export function SubjectDetailPanel({
  bot,
  scope,
  visibility,
  subjectId,
  pageId,
  initialSubject,
  onSelectWiki,
  onSelectSubject,
  onSelectEdge,
  onSelectEvent,
  onFailure,
}: SubjectDetailPanelProps) {
  const [localView, setLocalView] = useState("current");
  const [cursor, setCursor] = useState("");
  const [facts, setFacts] = useState<FactsResult>();
  const [wiki, setWiki] = useState<PageDetail>();

  useEffect(() => {
    setCursor("");
  }, [bot, visibility, subjectId, localView]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setFacts(undefined);
    const params = new URLSearchParams({ scope: visibility, subjectId, view: localView, limit: "50" });
    if (cursor) params.set("cursor", cursor);
    void graph<FactsResult>(bot, "facts", params, controller.signal)
      .then(v => {
        if (active) setFacts(v);
      })
      .catch(e => {
        if (active) onFailure(e.message);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [bot, visibility, subjectId, localView, cursor]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setWiki(undefined);
    void graph<PageDetail>(bot, `pages/${visibility}/${encodeURIComponent(pageId)}`, new URLSearchParams({ scope }), controller.signal)
      .then(v => {
        if (active) setWiki(v);
      })
      .catch(e => {
        if (active && String(e.message).includes("Unauthorized")) onFailure(e.message);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [bot, scope, visibility, pageId]);

  const subject =
    facts?.subjects.find(s => s.subjectId === subjectId && s.visibility === visibility) ??
    initialSubject;

  const parentSubject = subject?.parentSubjectId
    ? facts?.subjects.find(s => s.subjectId === subject.parentSubjectId && s.visibility === visibility)
    : undefined;

  const sectionMarkdown = useMemo(() => {
    if (!wiki || !subject) return undefined;
    return extractWikiSection(wiki.body, subject.sectionKey, subject.canonicalName);
  }, [wiki, subject]);

  const sortedEdges = facts
    ? facts.edges.slice().sort((a, b) => (a.time.occurredFrom ?? "9999").localeCompare(b.time.occurredFrom ?? "9999"))
    : [];

  return (
    <article aria-label="Subject Detail">
      <h3>Subject Detail</h3>
      {subject ? (
        <>
          <p>
            <strong>{subject.canonicalName}</strong> · {subject.type} · {subject.visibility}
          </p>
          <p>
            subjectId: {subject.subjectId} · wikiPageId:{" "}
            <button type="button" onClick={() => onSelectWiki(visibility, subject.wikiPageId)}>
              {subject.wikiPageId}
            </button>{" "}
            · sectionKey: {subject.sectionKey}
            {subject.parentSubjectId && (
              <>
                {" "}
                · parentSubjectId:{" "}
                {parentSubject ? (
                  <button type="button" onClick={() => onSelectSubject(parentSubject)}>
                    {parentSubject.canonicalName} ({subject.parentSubjectId})
                  </button>
                ) : (
                  subject.parentSubjectId
                )}
              </>
            )}
          </p>
        </>
      ) : (
        <p>
          subjectId: {subjectId} · wikiPageId:{" "}
          <button type="button" onClick={() => onSelectWiki(visibility, pageId)}>
            {pageId}
          </button>
        </p>
      )}

      {wiki && (
        <section aria-label="Related Wiki section">
          <h4>Related Wiki Section</h4>
          <p>
            所屬 Wiki：
            <button type="button" onClick={() => onSelectWiki(visibility, wiki.pageId)}>
              {wiki.title}
            </button>
          </p>
          {sectionMarkdown ? (
            <Markdown remarkPlugins={[remarkGfm]} skipHtml urlTransform={url => (/^https?:/i.test(url) ? url : "")}>
              {sectionMarkdown}
            </Markdown>
          ) : (
            <p>未找到獨立章節標題，請點選上方按鈕檢視完整 Wiki 頁面。</p>
          )}
        </section>
      )}

      <section aria-label="Subject Fact Edges">
        <h4>Fact Edges</h4>
        <label>
          時間檢視（僅影響此詳情）
          <select
            value={localView}
            onChange={e => {
              setLocalView(e.target.value);
              setCursor("");
            }}
          >
            <option value="current">只看最新狀態</option>
            <option value="history">查看歷史</option>
          </select>
        </label>
        {!facts ? (
          <p role="status">Loading subject facts…</p>
        ) : (
          <>
            {!sortedEdges.length && <p>此 Subject 目前範圍沒有相關 Fact Edge。</p>}
            <ol>
              {sortedEdges.map(e => (
                <li key={edgeKey(e.visibility, e.edgeId)}>
                  <button type="button" onClick={() => onSelectEdge(e)}>
                    {e.time.occurredFrom ?? "時間未知"}
                    {e.time.occurredTo ? ` — ${e.time.occurredTo}` : ""} · {e.fromSubject.canonicalName} → {e.toSubject.canonicalName} ·{" "}
                    {edgeLabel(e)} · {e.view}
                  </button>
                  <p>{e.description}</p>
                </li>
              ))}
            </ol>
            {facts.partial && <p role="status">Partial：此 Subject 的 Fact Edges 為有界查詢視窗。</p>}
            {facts.nextCursor && (
              <button
                type="button"
                onClick={() => {
                  setFacts(undefined);
                  setCursor(facts.nextCursor!);
                }}
              >
                下一頁 Fact Edges
              </button>
            )}
          </>
        )}
      </section>

      <RelatedEvents bot={bot} scope={visibility} subjectId={subjectId} onSelectEvent={onSelectEvent} />
      <SourcePanel bot={bot} scope={visibility} subjectId={subjectId} />
    </article>
  );
}
