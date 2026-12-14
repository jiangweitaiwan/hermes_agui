import { useEffect, useState } from "react";
import { graph, type EventsResult, type FactsResult, type PageDetail, type PageSummary, type Scope } from "../api/graph";
import {
  edgeKey,
  edgeLabel,
  eventKey,
  subjectKey,
  type EventItem,
  type FactEdgeItem,
  type SubjectItem,
  type Visibility,
} from "./explorer-types";
import { EventDetail } from "./SourcePanel";
import { WikiPageViewer } from "./WikiPageViewer";

const MAX_WIKI_EVENT_SUBJECTS = 12;
const WIKI_EVENT_CONCURRENCY = 3;

interface WikiDetailPanelProps {
  bot: string;
  scope: Scope;
  visibility: Visibility;
  pageId: string;
  onSelectWiki: (page: PageSummary) => void;
  onSelectSubject: (subject: SubjectItem) => void;
  onSelectEdge: (edge: FactEdgeItem) => void;
  onSelectEvent: (event: EventItem) => void;
  onFailure: (message: string) => void;
}

export function WikiDetailPanel({
  bot,
  scope,
  visibility,
  pageId,
  onSelectWiki,
  onSelectSubject,
  onSelectEdge,
  onSelectEvent,
  onFailure,
}: WikiDetailPanelProps) {
  const [detail, setDetail] = useState<PageDetail>();
  const [facts, setFacts] = useState<FactsResult>();
  const [localView, setLocalView] = useState("current");
  const [localCursor, setLocalCursor] = useState("");
  const [subjectFilter, setSubjectFilter] = useState("");
  const [eventsExpanded, setEventsExpanded] = useState(false);

  useEffect(() => {
    setLocalCursor("");
    setSubjectFilter("");
    setEventsExpanded(false);
  }, [bot, scope, visibility, pageId]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setDetail(undefined);
    void graph<PageDetail>(bot, `pages/${visibility}/${encodeURIComponent(pageId)}`, new URLSearchParams({ scope }), controller.signal)
      .then(value => {
        if (active) setDetail(value);
      })
      .catch(e => {
        if (active) onFailure(e.message);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [bot, scope, visibility, pageId]);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setFacts(undefined);
    const params = new URLSearchParams({ scope: visibility, pageId, view: localView, limit: "50" });
    if (localCursor) params.set("cursor", localCursor);
    void graph<FactsResult>(bot, "facts", params, controller.signal)
      .then(value => {
        if (active) setFacts(value);
      })
      .catch(e => {
        if (active) onFailure(e.message);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [bot, visibility, pageId, localView, localCursor]);

  if (!detail) return <p role="status">Loading Wiki…</p>;

  const subjects = facts?.subjects ?? [];
  const filteredEdges = (facts?.edges ?? [])
    .filter(e => !subjectFilter || e.fromSubject.subjectId === subjectFilter || e.toSubject.subjectId === subjectFilter)
    .slice()
    .sort((a, b) => (a.time.occurredFrom ?? "9999").localeCompare(b.time.occurredFrom ?? "9999"));

  return (
    <div className="wiki-detail-panel">
      <WikiPageViewer page={detail} onSelect={onSelectWiki} />

      <section aria-label="Wiki Subjects">
        <h3>Subjects（{facts ? subjects.length : "…"}）</h3>
        {!facts ? (
          <p role="status">Loading subjects…</p>
        ) : !subjects.length ? (
          <p>此 Wiki 沒有已索引的 Subject。</p>
        ) : (
          <ul>
            {subjects.map(s => (
              <li key={subjectKey(s.visibility, s.subjectId)}>
                <button type="button" onClick={() => onSelectSubject(s)}>
                  {s.canonicalName} · {s.type}
                </button>
                <span>
                  {" "}
                  · section {s.sectionKey}
                  {s.parentSubjectId ? ` · parent ${s.parentSubjectId}` : ""}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      <section aria-label="Wiki Related Facts">
        <h3>Related Facts</h3>
        <label>
          時間檢視
          <select
            value={localView}
            onChange={e => {
              setLocalView(e.target.value);
              setLocalCursor("");
            }}
          >
            <option value="current">只看最新狀態</option>
            <option value="history">查看歷史</option>
          </select>
        </label>
        {!!subjects.length && (
          <label>
            篩選 Subject（僅影響此詳情）
            <select value={subjectFilter} onChange={e => setSubjectFilter(e.target.value)}>
              <option value="">全部 Subjects</option>
              {subjects.map(s => (
                <option key={subjectKey(s.visibility, s.subjectId)} value={s.subjectId}>
                  {s.canonicalName} ({s.type})
                </option>
              ))}
            </select>
          </label>
        )}
        {!facts ? (
          <p role="status">Loading facts…</p>
        ) : (
          <>
            {!filteredEdges.length && <p>此 Wiki 目前範圍沒有相關的 Fact Edge。</p>}
            <ol>
              {filteredEdges.map(e => (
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
            {facts.partial && <p role="status">Partial：此 Wiki 的 Fact Edges 為有界查詢視窗，結果可能不完整。</p>}
            {facts.nextCursor && (
              <button
                type="button"
                onClick={() => {
                  setFacts(undefined);
                  setLocalCursor(facts.nextCursor!);
                }}
              >
                下一頁 Fact Edges
              </button>
            )}
          </>
        )}
      </section>

      <section aria-label="Wiki Related Events">
        <details open={eventsExpanded} onToggle={e => setEventsExpanded(e.currentTarget.open)}>
          <summary>Related Events（按需展開，依此 Wiki 的 Subjects 彙整）</summary>
          {eventsExpanded && (
            <WikiRelatedEvents
              bot={bot}
              visibility={visibility}
              subjects={subjects}
              factsPartial={Boolean(facts?.partial)}
              onSelectSubject={onSelectSubject}
              onSelectEvent={onSelectEvent}
            />
          )}
        </details>
      </section>
    </div>
  );
}

function WikiRelatedEvents({
  bot,
  visibility,
  subjects,
  factsPartial,
  onSelectSubject,
  onSelectEvent,
}: {
  bot: string;
  visibility: Visibility;
  subjects: SubjectItem[];
  factsPartial: boolean;
  onSelectSubject: (subject: SubjectItem) => void;
  onSelectEvent: (event: EventItem) => void;
}) {
  const [events, setEvents] = useState<EventItem[]>();
  const [partial, setPartial] = useState(false);
  const [error, setError] = useState("");
  const subjectIdsKey = subjects.map(s => s.subjectId).join(",");

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setEvents(undefined);
    setError("");
    if (!subjects.length) {
      setEvents([]);
      setPartial(factsPartial);
      return () => {
        active = false;
        controller.abort();
      };
    }

    const targets = subjects.slice(0, MAX_WIKI_EVENT_SUBJECTS);
    let isPartial = factsPartial || subjects.length > MAX_WIKI_EVENT_SUBJECTS;
    const deduped = new Map<string, EventItem>();

    async function run() {
      let nextIndex = 0;
      const worker = async () => {
        while (active && nextIndex < targets.length) {
          const subject = targets[nextIndex++];
          const params = new URLSearchParams({ scope: visibility, subjectId: subject.subjectId, limit: "20" });
          const res = await graph<EventsResult>(bot, "events", params, controller.signal);
          if (res.partial || res.nextCursor) isPartial = true;
          for (const ev of res.events) {
            deduped.set(eventKey(ev.visibility, ev.eventId), ev);
          }
        }
      };
      const workers = Array.from({ length: Math.min(WIKI_EVENT_CONCURRENCY, targets.length) }, () => worker());
      await Promise.all(workers);
      if (!active) return;
      const list = [...deduped.values()].sort((a, b) =>
        (a.time.occurredFrom ?? "9999").localeCompare(b.time.occurredFrom ?? "9999") || a.eventId.localeCompare(b.eventId),
      );
      setEvents(list);
      setPartial(isPartial);
    }

    void run().catch(e => {
      if (active) setError((e as Error).message);
    });

    return () => {
      active = false;
      controller.abort();
    };
  }, [bot, visibility, subjectIdsKey, factsPartial]);

  return (
    <div>
      {error && <p role="alert">{error}</p>}
      {!events && !error && <p role="status">Loading related events…</p>}
      {events && !events.length && <p>此 Wiki 的 Subjects 目前沒有相關事件。</p>}
      {events?.map(ev => (
        <EventDetail key={eventKey(ev.visibility, ev.eventId)} bot={bot} event={ev} onSelectEvent={onSelectEvent} />
      ))}
      {partial && (
        <p role="status">
          Partial：僅彙整前 {Math.min(subjects.length, MAX_WIKI_EVENT_SUBJECTS)} 個 Subject 的首批事件，清單可能不完整；可點選個別 Subject 查看完整事件分頁：
          {subjects.map(s => (
            <button key={subjectKey(s.visibility, s.subjectId)} type="button" onClick={() => onSelectSubject(s)}>
              {s.canonicalName}
            </button>
          ))}
        </p>
      )}
    </div>
  );
}
