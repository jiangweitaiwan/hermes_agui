import { createContext, useContext, useEffect, useState } from "react";
import { graph, type EventsResult, type FactsResult, type Scope, type SourceReference, type SourcesResult } from "../api/graph";
import type { EventItem } from "./explorer-types";

export const SessionNavigation = createContext<(bot: string, thread: string) => void>(() => {});

interface SourcePanelProps {
  bot: string;
  scope: Scope;
  subjectId?: string;
  eventId?: string;
  edgeId?: string;
}

export interface RelatedEventsState {
  loading: boolean;
  error: string;
  result?: EventsResult;
}

interface RelatedEventsProps extends SourcePanelProps {
  onSelectEvent?: (event: EventItem) => void;
  onStateChange?: (state: RelatedEventsState) => void;
}

export function groupThreads(sources: SourceReference[]) {
  const threads = new Map<string, { botId: string; threadId: string; openThreadId?: string; runs: Set<string> }>();
  for (const source of sources) {
    const p = source.provenance;
    if ("kind" in p) continue;
    const key = JSON.stringify([p.botId, p.threadId]);
    const group = threads.get(key) ?? { botId: p.botId, threadId: p.threadId, runs: new Set<string>() };
    group.runs.add(p.runId);
    if (source.availability === "available") group.openThreadId = source.openThreadId;
    threads.set(key, group);
  }
  return [...threads.values()];
}

export function SourcePanel({ bot, scope, subjectId, eventId, edgeId }: SourcePanelProps) {
  const targetKey = JSON.stringify([bot, scope, subjectId ?? "", eventId ?? "", edgeId ?? ""]);
  const [result, setResult] = useState<SourcesResult>();
  const [cursorState, setCursorState] = useState<{ key: string; cursor: string }>({ key: targetKey, cursor: "" });
  const cursor = cursorState.key === targetKey ? cursorState.cursor : "";
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [unavailable, setUnavailable] = useState<Set<string>>(() => new Set());
  const open = useContext(SessionNavigation);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setResult(undefined);
    setError("");
    const params = new URLSearchParams({ scope, limit: "50" });
    if (subjectId) params.set("subjectId", subjectId);
    if (eventId) params.set("eventId", eventId);
    if (edgeId) params.set("edgeId", edgeId);
    if (cursor) params.set("cursor", cursor);
    void graph<SourcesResult>(bot, "sources", params, controller.signal)
      .then(v => {
        if (active) setResult(v);
      })
      .catch(e => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [bot, scope, subjectId, eventId, edgeId, cursor]);

  async function navigate(botId: string, threadId: string) {
    setBusy(true);
    setError("");
    try {
      const response = await fetch(`/api/threads/${encodeURIComponent(botId)}/${encodeURIComponent(threadId)}/history`, { cache: "no-store" });
      if (!response.ok) throw new Error("原始對話已刪除或無權存取。");
      open(botId, threadId);
    } catch (e) {
      setError((e as Error).message);
      setUnavailable(current => new Set([...current, JSON.stringify([botId, threadId])]));
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-label="Memory sources">
      <h4>Sources</h4>
      {error && <p role="alert">{error}</p>}
      {!result && !error && <p role="status">Loading sources…</p>}
      {result && (
        <>
          <ul>
            {groupThreads(result.sources).map(t => (
              <li key={JSON.stringify([t.botId, t.threadId])}>
                Bot {t.botId} · Thread {t.threadId}
                <p>Runs: {[...t.runs].join(", ")}</p>
                {t.openThreadId && !unavailable.has(JSON.stringify([t.botId, t.openThreadId])) ? (
                  <button disabled={busy} onClick={() => void navigate(t.botId, t.openThreadId!)}>
                    Open Session
                  </button>
                ) : (
                  <span>來源對話不可用</span>
                )}
              </li>
            ))}
            {result.sources
              .filter(s => "kind" in s.provenance)
              .map(s => (
                <li key={`${s.visibility}/${s.sourceId}/${s.sourceVersion}`}>
                  {"kind" in s.provenance && `Document ${s.provenance.title} v${s.sourceVersion}`}
                </li>
              ))}
          </ul>
          {!result.sources.length && <p>沒有可存取的有效來源。</p>}
          {result.nextCursor && (
            <button onClick={() => setCursorState({ key: targetKey, cursor: result.nextCursor! })}>下一頁 Sources</button>
          )}
          {result.partial && <p>此頁為部分來源；Thread／Run 在本頁聚合，下一頁保留其餘來源。</p>}
        </>
      )}
    </section>
  );
}

export function RelatedEvents({ bot, scope, subjectId, edgeId, onSelectEvent, onStateChange }: RelatedEventsProps) {
  const targetKey = JSON.stringify([bot, scope, subjectId ?? "", edgeId ?? ""]);
  const [result, setResult] = useState<EventsResult>();
  const [cursorState, setCursorState] = useState<{ key: string; cursor: string }>({ key: targetKey, cursor: "" });
  const cursor = cursorState.key === targetKey ? cursorState.cursor : "";
  const [error, setError] = useState("");
  const [retryNonce, setRetryNonce] = useState(0);

  useEffect(() => {
    let active = true;
    const controller = new AbortController();
    setResult(undefined);
    setError("");
    onStateChange?.({ loading: true, error: "" });
    const params = new URLSearchParams({ scope, limit: "20" });
    if (subjectId) params.set("subjectId", subjectId);
    if (edgeId) params.set("edgeId", edgeId);
    if (cursor) params.set("cursor", cursor);
    void graph<EventsResult>(bot, "events", params, controller.signal)
      .then(v => {
        if (!active) return;
        setResult(v);
        onStateChange?.({ loading: false, error: "", result: v });
      })
      .catch(e => {
        if (!active) return;
        const message = (e as Error).message;
        setError(message);
        onStateChange?.({ loading: false, error: message });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [bot, scope, subjectId, edgeId, cursor, retryNonce]);

  return (
    <section aria-label="Related Events">
      <h4>Related Events</h4>
      {error && (
        <p role="alert">
          {error}{" "}
          <button type="button" onClick={() => setRetryNonce(n => n + 1)}>
            重試
          </button>
        </p>
      )}
      {!result && !error && <p role="status">Loading related events…</p>}
      {result && !result.events.length && <p>沒有相關事件。</p>}
      {result?.events.map(e => (
        <EventDetail key={`${e.visibility}/${e.eventId}`} bot={bot} event={e} onSelectEvent={onSelectEvent} />
      ))}
      {result?.partial && <p role="status">部分事件結果（bounded window）。</p>}
      {result?.nextCursor && (
        <button onClick={() => setCursorState({ key: targetKey, cursor: result.nextCursor! })}>下一頁 Events</button>
      )}
    </section>
  );
}

export function EventMembers({ bot, scope, eventId }: SourcePanelProps) {
  const [result, setResult] = useState<FactsResult>();
  const [error, setError] = useState("");
  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setResult(undefined);
    setError("");
    void graph<FactsResult>(bot, "facts", new URLSearchParams({ scope, eventId: eventId!, view: "history", limit: "100" }), controller.signal)
      .then(v => {
        if (active) setResult(v);
      })
      .catch(e => {
        if (active) setError(e.message);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [bot, scope, eventId]);
  return (
    <>
      {error && <p role="alert">{error}</p>}
      <ul>
        {result?.edges.map(e => (
          <li key={`${e.visibility}:${e.edgeId}`}>
            {e.fromSubject.canonicalName} → {e.toSubject.canonicalName}: {e.description}
          </li>
        ))}
      </ul>
      {result?.partial && <p>Member edges 顯示部分結果。</p>}
    </>
  );
}

export function EventDetail({
  bot,
  event: e,
  onSelectEvent,
}: {
  bot: string;
  event: EventItem;
  onSelectEvent?: (event: EventItem) => void;
}) {
  const [opened, setOpened] = useState(false);
  const timeText = e.time.occurredFrom
    ? e.time.occurredTo
      ? `${e.time.occurredFrom} — ${e.time.occurredTo}`
      : e.time.occurredFrom
    : "時間未知";
  return (
    <div className="memory-event-item" data-event-key={`${e.visibility}:${e.eventId}`}>
      <div>
        {onSelectEvent ? (
          <>
            <button type="button" onClick={() => onSelectEvent(e)}>
              {e.title}
            </button>
            <button type="button" onClick={() => onSelectEvent(e)}>
              Show in graph
            </button>
          </>
        ) : (
          <strong>{e.title}</strong>
        )}
      </div>
      <p>{e.summary}</p>
      <p>
        {timeText} · {e.visibility}
      </p>
      <details onToggle={event => setOpened(event.currentTarget.open)}>
        <summary>展開事件成員與來源</summary>
        {opened && (
          <>
            <EventMembers bot={bot} scope={e.visibility} eventId={e.eventId} />
            <SourcePanel bot={bot} scope={e.visibility} eventId={e.eventId} />
          </>
        )}
      </details>
    </div>
  );
}
