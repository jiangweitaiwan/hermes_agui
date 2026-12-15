import { useEffect, useState } from "react";
import { graph, type EventsResult, type FactsResult, type PageDetail, type PageSummary, type Scope } from "../api/graph";
import {
  eventKey,
  subjectKey,
  wikiKey,
  type EventItem,
  type FactEdgeItem,
  type SubjectItem,
  type Visibility,
} from "./explorer-types";
import { RawDataPanel } from "./RawDataPanel";
import { EventDetail } from "./SourcePanel";
import { ProvenancePanel, WikiPageViewer } from "./WikiPageViewer";

const MAX_WIKI_EVENT_SUBJECTS = 12;
const WIKI_EVENT_CONCURRENCY = 3;

export interface SharedWikiFocusData {
  key: string;
  page?: PageDetail;
  pageLoading: boolean;
  pageError: string;
  subjects: SubjectItem[];
  edges: FactEdgeItem[];
  factsLoading: boolean;
  factsError: string;
  partial: boolean;
  pagesLoaded: number;
}

interface WikiDetailPanelProps {
  bot: string;
  scope: Scope;
  visibility: Visibility;
  pageId: string;
  sharedData?: SharedWikiFocusData;
  isFocusedInL3?: boolean;
  onOpenWikiFocus?: (visibility: Visibility, pageId: string, title?: string) => void;
  onSelectWiki: (page: PageSummary) => void;
  onSelectSubject: (subject: SubjectItem) => void;
  onSelectEvent: (event: EventItem) => void;
  onRetryShared?: () => void;
  onFailure: (message: string) => void;
}

export function WikiDetailPanel({
  bot,
  scope,
  visibility,
  pageId,
  sharedData,
  isFocusedInL3 = false,
  onOpenWikiFocus,
  onSelectWiki,
  onSelectSubject,
  onSelectEvent,
  onRetryShared,
  onFailure,
}: WikiDetailPanelProps) {
  const currentKey = wikiKey(visibility, pageId);
  const useShared = sharedData?.key === currentKey;

  const [localDetail, setLocalDetail] = useState<PageDetail>();
  const [localPageLoading, setLocalPageLoading] = useState(!useShared);
  const [localPageError, setLocalPageError] = useState("");
  const [localFacts, setLocalFacts] = useState<FactsResult>();
  const [localFactsLoading, setLocalFactsLoading] = useState(!useShared);
  const [localFactsError, setLocalFactsError] = useState("");
  const [localRetryNonce, setLocalRetryNonce] = useState(0);
  const [eventsExpanded, setEventsExpanded] = useState(false);

  useEffect(() => {
    setEventsExpanded(false);
  }, [bot, scope, visibility, pageId]);

  useEffect(() => {
    if (useShared) return;
    let active = true;
    const controller = new AbortController();
    setLocalDetail(undefined);
    setLocalPageLoading(true);
    setLocalPageError("");
    void graph<PageDetail>(bot, `pages/${visibility}/${encodeURIComponent(pageId)}`, new URLSearchParams({ scope }), controller.signal)
      .then(value => {
        if (active) setLocalDetail(value);
      })
      .catch(e => {
        if (!active) return;
        const msg = (e as Error).message;
        if (msg.includes("Unauthorized")) onFailure(msg);
        else setLocalPageError(msg);
      })
      .finally(() => {
        if (active) setLocalPageLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [useShared, bot, scope, visibility, pageId, localRetryNonce]);

  useEffect(() => {
    if (useShared) return;
    let active = true;
    const controller = new AbortController();
    setLocalFacts(undefined);
    setLocalFactsLoading(true);
    setLocalFactsError("");
    const params = new URLSearchParams({ scope: visibility, pageId, view: "current", limit: "50" });
    void graph<FactsResult>(bot, "facts", params, controller.signal)
      .then(value => {
        if (active) setLocalFacts(value);
      })
      .catch(e => {
        if (!active) return;
        const msg = (e as Error).message;
        if (msg.includes("Unauthorized")) onFailure(msg);
        else setLocalFactsError(msg);
      })
      .finally(() => {
        if (active) setLocalFactsLoading(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [useShared, bot, visibility, pageId, localRetryNonce]);

  const detail = useShared ? sharedData.page : localDetail;
  const pageLoading = useShared ? sharedData.pageLoading : localPageLoading;
  const pageError = useShared ? sharedData.pageError : localPageError;
  const subjects = useShared ? sharedData.subjects : (localFacts?.subjects ?? []);
  const edges = useShared ? sharedData.edges : (localFacts?.edges ?? []);
  const factsLoading = useShared ? sharedData.factsLoading : localFactsLoading;
  const factsError = useShared ? sharedData.factsError : localFactsError;
  const factsPartial = useShared ? sharedData.partial : Boolean(localFacts?.partial || localFacts?.nextCursor);
  const pagesLoaded = useShared ? sharedData.pagesLoaded : (localFacts ? 1 : 0);

  if (pageLoading && !detail) return <p role="status">Loading Wiki…</p>;
  if (pageError && !detail) {
    return (
      <div role="alert">
        {pageError}{" "}
        <button type="button" onClick={() => (useShared ? onRetryShared?.() : setLocalRetryNonce(n => n + 1))}>
          重試
        </button>
      </div>
    );
  }
  if (!detail) return <p role="status">找不到此 Wiki 頁面或已無權存取。</p>;

  return (
    <div className="wiki-detail-panel">
      {onOpenWikiFocus && !isFocusedInL3 && (
        <button type="button" onClick={() => onOpenWikiFocus(visibility, pageId, detail.title)}>
          Open Wiki Focus
        </button>
      )}

      <WikiPageViewer page={detail} onSelect={onSelectWiki} hideTechnicalMeta />

      <section aria-label="Wiki Subjects">
        <h3>Subjects（{factsLoading && !subjects.length ? "…" : subjects.length}）</h3>
        {factsError && (
          <p role="alert">
            {factsError}{" "}
            <button type="button" onClick={() => (useShared ? onRetryShared?.() : setLocalRetryNonce(n => n + 1))}>
              重試
            </button>
          </p>
        )}
        {factsLoading && !subjects.length ? (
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
              </li>
            ))}
          </ul>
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
              factsPartial={factsPartial}
              onSelectSubject={onSelectSubject}
              onSelectEvent={onSelectEvent}
            />
          )}
        </details>
      </section>

      <RawDataPanel
        selectionKey={currentKey}
        title="Raw Data & Provenance"
        data={{ page: detail, subjects, edges }}
        pagesLoaded={pagesLoaded}
        partial={factsPartial}
      >
        <p>
          Revision: {detail.revisionId} · pageId: {detail.pageId} · Tags: {detail.tags.join(", ") || "—"}
        </p>
        <ProvenancePanel page={detail} />
      </RawDataPanel>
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
