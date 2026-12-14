import { useEffect, useRef, useState } from "react";
import { graph, type FactsResult, type NetworkResult, type PageSummary, type Scope } from "../api/graph";
import type { BotItem } from "../BotManagement";
import { DocumentManager } from "./DocumentManager";
import { EdgeDetailPanel } from "./EdgeDetailPanel";
import { loadEventNetwork, type EventGraphModel } from "./event-graph";
import { EventGraphView } from "./EventGraphView";
import {
  edgeKey,
  edgeLabel,
  subjectKey,
  wikiKey,
  type EventItem,
  type FactEdgeItem,
  type Selection,
  type SubjectItem,
  type Visibility,
} from "./explorer-types";
import { FactTimeline } from "./FactTimeline";
import { GraphView } from "./GraphView";
import { IngestJobList } from "./IngestJobList";
import { MemoryDashboard } from "./MemoryDashboard";
import { SourcePanel } from "./SourcePanel";
import { SubjectDetailPanel } from "./SubjectDetailPanel";
import { WikiDetailPanel } from "./WikiDetailPanel";
import { WikiPageList } from "./WikiPageList";

interface ExplorerProps {
  bots: BotItem[];
  selected: string;
}

export function MemoryExplorer({ bots, selected }: ExplorerProps) {
  const [bot, setBot] = useState(selected || bots[0]?.id || "");
  const [documentRefresh, setDocumentRefresh] = useState(0);
  const [tab, setTab] = useState("graph");
  const [scope, setScope] = useState<Scope>("all");
  const [query, setQuery] = useState("");
  const [debouncedQuery, setDebouncedQuery] = useState("");
  const [type, setType] = useState("");
  const [verification, setVerification] = useState("");

  useEffect(() => {
    const trimmed = query.trim();
    if (!trimmed) {
      setDebouncedQuery("");
      return;
    }
    const timer = setTimeout(() => setDebouncedQuery(trimmed), 250);
    return () => clearTimeout(timer);
  }, [query]);

  const key = JSON.stringify([bot, scope, debouncedQuery, type, verification]);

  return (
    <section className="memory-explorer">
      <h2>Graph Memory Explorer</h2>
      <label>
        Memory Bot
        <select value={bot} onChange={e => setBot(e.target.value)}>
          {bots.map(b => (
            <option key={b.id} value={b.id}>
              {b.name}
            </option>
          ))}
        </select>
      </label>
      <div role="group" aria-label="Memory scope">
        {(
          [
            ["all", "All"],
            ["bot_private", "Bot Private"],
            ["project_shared", "Shared"],
          ] as const
        ).map(([value, label]) => (
          <button key={value} aria-pressed={scope === value} onClick={() => setScope(value)}>
            {label}
          </button>
        ))}
      </div>
      <div role="group" aria-label="Memory view">
        <button aria-pressed={tab === "graph"} onClick={() => setTab("graph")}>
          Graph Explorer
        </button>
        <button aria-pressed={tab === "documents"} onClick={() => setTab("documents")}>
          Documents
        </button>
        <button aria-pressed={tab === "ingest"} onClick={() => setTab("ingest")}>
          Ingest Jobs
        </button>
      </div>
      {tab === "ingest" && bot && <IngestJobList key={`${bot}/${scope}`} bot={bot} scope={scope} />}
      {tab === "documents" && bot && bots.some(b => b.id === bot) && (
        <DocumentManager
          key={`${bot}/${scope}`}
          bot={bot}
          scope={scope}
          onChanged={resetScope => {
            if (resetScope) setScope("all");
            setDocumentRefresh(n => n + 1);
          }}
        />
      )}
      {tab === "graph" && (
        <>
          <label>
            Memory Search
            <input type="search" maxLength={512} value={query} onChange={e => setQuery(e.target.value)} />
          </label>
          <label>
            Page type
            <select value={type} onChange={e => setType(e.target.value)}>
              <option value="">All types</option>
              {["concept", "entity", "note", "index", "decision", "finding", "procedure", "preference", "task", "source"].map(t => (
                <option key={t}>{t}</option>
              ))}
            </select>
          </label>
          <label>
            Verification
            <select value={verification} onChange={e => setVerification(e.target.value)}>
              <option value="">All verification</option>
              {["unverified", "verified", "disputed"].map(v => (
                <option key={v}>{v}</option>
              ))}
            </select>
          </label>
          {bot && bots.some(b => b.id === bot) ? (
            <MemorySession
              key={`${key}/${documentRefresh}`}
              bot={bot}
              scope={scope}
              query={debouncedQuery}
              type={type}
              verification={verification}
            />
          ) : (
            <p>請登入並選擇 Bot。</p>
          )}
        </>
      )}
    </section>
  );
}

interface SessionProps {
  bot: string;
  scope: Scope;
  query: string;
  type: string;
  verification: string;
}

interface EventFocusState {
  event: EventItem;
  graph: EventGraphModel;
  loading: boolean;
  error: string;
  partial: boolean;
  pagesLoaded: number;
}

const EMPTY_EVENT_GRAPH: EventGraphModel = { nodes: [], edges: [] };

function MemorySession({ bot, scope, query, type, verification }: SessionProps) {
  const [view, setView] = useState("current");
  const [network, setNetwork] = useState<NetworkResult>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [cursor, setCursor] = useState<string>();
  const [neighborFocus, setNeighborFocus] = useState<{ visibility: Visibility; pageId: string }>();
  const [selection, setSelection] = useState<Selection>({ kind: "none" });
  const [previousSelection, setPreviousSelection] = useState<Selection>({ kind: "none" });
  const [focusedEvent, setFocusedEvent] = useState<EventItem>();
  const [eventFocus, setEventFocus] = useState<EventFocusState>();
  const [fatal, setFatal] = useState(false);
  const invalidated = useRef(false);

  function invalidate(message: string) {
    invalidated.current = true;
    setNetwork(undefined);
    setSelection({ kind: "none" });
    setPreviousSelection({ kind: "none" });
    setFocusedEvent(undefined);
    setEventFocus(undefined);
    setError(message);
    setFatal(true);
  }

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    function fail(message: string) {
      if (!active) return;
      active = false;
      controller.abort();
      setBusy(false);
      invalidate(message);
    }
    setBusy(true);
    setError("");
    const params = new URLSearchParams({ scope, limit: "100", view });
    if (query) params.set("q", query);
    if (type) params.set("type", type);
    if (verification) params.set("verification", verification);
    if (cursor) params.set("cursor", cursor);
    if (neighborFocus) {
      params.set("pageId", neighborFocus.pageId);
      params.set("visibility", neighborFocus.visibility);
      params.set("depth", "1");
    }
    void graph<NetworkResult>(bot, "network", params, controller.signal)
      .then(value => {
        if (!active || invalidated.current) return;
        // Responses are live views. Replace each window; never retain a revoked node from an older window.
        setNetwork(value);
        setFatal(false);
      })
      .catch(e => fail(e.message))
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [bot, scope, query, type, verification, cursor, neighborFocus, refresh, view]);

  useEffect(() => {
    if (!focusedEvent) {
      setEventFocus(undefined);
      return;
    }
    const targetEvent = focusedEvent;
    const controller = new AbortController();
    let active = true;
    setEventFocus({
      event: targetEvent,
      graph: EMPTY_EVENT_GRAPH,
      loading: true,
      error: "",
      partial: false,
      pagesLoaded: 0,
    });
    void loadEventNetwork(nextCursor => {
      const params = new URLSearchParams({
        scope: targetEvent.visibility,
        eventId: targetEvent.eventId,
        view: "history",
        limit: "100",
      });
      if (nextCursor) params.set("cursor", nextCursor);
      return graph<FactsResult>(bot, "facts", params, controller.signal);
    })
      .then(loaded => {
        if (!active || invalidated.current) return;
        setEventFocus({
          event: targetEvent,
          graph: loaded.graph,
          loading: false,
          error: "",
          partial: loaded.partial,
          pagesLoaded: loaded.pagesLoaded,
        });
      })
      .catch(e => {
        if (!active || invalidated.current) return;
        const message = (e as Error).message;
        if (message.includes("Unauthorized")) {
          invalidate(message);
          return;
        }
        setEventFocus({
          event: targetEvent,
          graph: EMPTY_EVENT_GRAPH,
          loading: false,
          error: message,
          partial: false,
          pagesLoaded: 0,
        });
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [bot, focusedEvent, refresh]);

  function reload() {
    invalidated.current = false;
    setNetwork(undefined);
    setSelection({ kind: "none" });
    setPreviousSelection({ kind: "none" });
    setFocusedEvent(undefined);
    setEventFocus(undefined);
    setCursor(undefined);
    setNeighborFocus(undefined);
    setFatal(false);
    setRefresh(v => v + 1);
  }

  function selectWikiPage(page: PageSummary) {
    setSelection({ kind: "wiki", visibility: page.visibility, pageId: page.pageId, summary: page });
  }

  function selectWikiById(visibility: Visibility, pageId: string) {
    setSelection({ kind: "wiki", visibility, pageId });
  }

  function selectSubject(subject: SubjectItem) {
    setSelection({ kind: "subject", visibility: subject.visibility, subjectId: subject.subjectId, pageId: subject.wikiPageId, subject });
  }

  function selectEdge(edge: FactEdgeItem) {
    setSelection({ kind: "edge", visibility: edge.visibility, edgeId: edge.edgeId, edge });
  }

  function selectEdgeById(visibility: Visibility, edgeId: string) {
    setSelection({ kind: "edge", visibility, edgeId });
  }

  function selectEvent(event: EventItem) {
    if (!focusedEvent && selection.kind !== "event") {
      setPreviousSelection(selection);
    }
    setFocusedEvent(event);
    setSelection({ kind: "event", visibility: event.visibility, eventId: event.eventId, event });
  }

  function exitEventFocus() {
    setFocusedEvent(undefined);
    setEventFocus(undefined);
    if (selection.kind === "event") {
      setSelection(previousSelection);
    }
  }

  const selectedWikiKey = selection.kind === "wiki" ? wikiKey(selection.visibility, selection.pageId) : undefined;
  const selectedSubjectKey = selection.kind === "subject" ? subjectKey(selection.visibility, selection.subjectId) : undefined;
  const selectedEdgeKey = selection.kind === "edge" ? edgeKey(selection.visibility, selection.edgeId) : undefined;

  return (
    <>
      <button onClick={reload}>Refresh memory</button>
      {busy && !eventFocus && <p role="status">Loading memory…</p>}
      {error && <p role="alert">{error}</p>}

      {eventFocus ? (
        <EventGraphView
          event={eventFocus.event}
          graph={eventFocus.graph}
          loading={eventFocus.loading}
          error={eventFocus.error}
          partial={eventFocus.partial}
          pagesLoaded={eventFocus.pagesLoaded}
          selectedSubjectKey={selectedSubjectKey}
          selectedEdgeKey={selectedEdgeKey}
          onSelectSubject={selectSubject}
          onSelectEdge={selectEdge}
          onExitFocus={exitEventFocus}
        />
      ) : (
        network && (
          <>
            <GraphView
              network={network}
              selectedWikiKey={selectedWikiKey}
              selectedEdgeKey={selectedEdgeKey}
              onSelectWiki={selectWikiPage}
              onSelectEdge={selectEdge}
            />
            {network.truncated && <p role="status">Truncated：僅顯示此 bounded window，統計可能不完整。</p>}
            {network.nextCursor && (
              <button
                disabled={busy}
                onClick={() => {
                  setSelection({ kind: "none" });
                  setNetwork(undefined);
                  setCursor(network.nextCursor!);
                }}
              >
                Load more · 下一頁（取代此頁）
              </button>
            )}
          </>
        )
      )}

      {!fatal && (
        <section aria-label="Memory detail" className="memory-detail">
          {eventFocus && selection.kind !== "event" && (
            <div className="event-focus-banner">
              <span>Event Focus：{eventFocus.event.title}</span>
              <button
                type="button"
                onClick={() =>
                  setSelection({
                    kind: "event",
                    visibility: eventFocus.event.visibility,
                    eventId: eventFocus.event.eventId,
                    event: eventFocus.event,
                  })
                }
              >
                檢視事件詳情
              </button>
              <button type="button" onClick={exitEventFocus}>
                Back to global graph
              </button>
            </div>
          )}

          {selection.kind === "none" && <p>點選圖譜中的 Wiki 節點、Fact Edge，或從下方清單選擇項目以查看詳情。</p>}

          {selection.kind === "wiki" && (
            <>
              <button
                onClick={() => {
                  setFocusedEvent(undefined);
                  setEventFocus(undefined);
                  setNetwork(undefined);
                  setCursor(undefined);
                  setNeighborFocus({ visibility: selection.visibility, pageId: selection.pageId });
                }}
              >
                Load neighbors
              </button>
              <WikiDetailPanel
                key={`${selection.visibility}:${selection.pageId}/${refresh}`}
                bot={bot}
                scope={scope}
                visibility={selection.visibility}
                pageId={selection.pageId}
                onSelectWiki={selectWikiPage}
                onSelectSubject={selectSubject}
                onSelectEdge={selectEdge}
                onSelectEvent={selectEvent}
                onFailure={invalidate}
              />
            </>
          )}

          {selection.kind === "subject" && (
            <SubjectDetailPanel
              key={`${selection.visibility}:${selection.subjectId}/${refresh}`}
              bot={bot}
              scope={scope}
              visibility={selection.visibility}
              subjectId={selection.subjectId}
              pageId={selection.pageId}
              initialSubject={selection.subject}
              onSelectWiki={selectWikiById}
              onSelectSubject={selectSubject}
              onSelectEdge={selectEdge}
              onSelectEvent={selectEvent}
              onFailure={invalidate}
            />
          )}

          {selection.kind === "edge" && (
            <EdgeDetailPanel
              key={`${selection.visibility}:${selection.edgeId}/${refresh}`}
              bot={bot}
              visibility={selection.visibility}
              edgeId={selection.edgeId}
              initialEdge={selection.edge}
              onSelectWiki={selectWikiById}
              onSelectSubject={selectSubject}
              onSelectEdgeId={selectEdgeById}
              onSelectEvent={selectEvent}
              onFailure={invalidate}
            />
          )}

          {selection.kind === "event" && eventFocus && (
            <article aria-label="Event Detail">
              <h3>Event Detail：{eventFocus.event.title}</h3>
              <p>{eventFocus.event.summary}</p>
              <p>
                時間：{eventFocus.event.time.occurredFrom ?? "時間未知"}
                {eventFocus.event.time.occurredTo ? ` — ${eventFocus.event.time.occurredTo}` : ""} · {eventFocus.event.visibility}
              </p>
              <p>
                已載入 {eventFocus.graph.nodes.length} 個 Subjects、{eventFocus.graph.edges.length} 條有效成員邊
                {eventFocus.partial ? "（部分事件網絡）" : ""}。
              </p>
              <section aria-label="Event Subjects">
                <h4>參與 Subjects</h4>
                {!eventFocus.graph.nodes.length && !eventFocus.loading && <p>沒有可存取的 Subject。</p>}
                <ul>
                  {eventFocus.graph.nodes.map(n => (
                    <li key={n.id}>
                      <button type="button" onClick={() => selectSubject(n.subject)}>
                        {n.subject.canonicalName} · {n.subject.type} (Wiki: {n.subject.wikiPageId})
                      </button>
                    </li>
                  ))}
                </ul>
              </section>
              <section aria-label="Event Member Edges">
                <h4>成員 Fact Edges</h4>
                {!eventFocus.graph.edges.length && !eventFocus.loading && <p>沒有可存取的成員邊。</p>}
                <ol>
                  {eventFocus.graph.edges.map(e => (
                    <li key={e.id}>
                      <button type="button" onClick={() => selectEdge(e.edge)}>
                        {e.edge.fromSubject.canonicalName} → {e.edge.toSubject.canonicalName} · {edgeLabel(e.edge)}
                      </button>
                      <p>{e.edge.description}</p>
                    </li>
                  ))}
                </ol>
              </section>
              <SourcePanel bot={bot} scope={eventFocus.event.visibility} eventId={eventFocus.event.eventId} />
            </article>
          )}
        </section>
      )}

      {!fatal && (
        <div className="memory-search-results">
          <WikiPageList
            key={`wiki/${refresh}`}
            bot={bot}
            scope={scope}
            query={query}
            type={type}
            verification={verification}
            selectedWikiKey={selectedWikiKey}
            onSelect={selectWikiPage}
            onFailure={invalidate}
          />
          <FactTimeline
            key={`facts/${refresh}`}
            bot={bot}
            scope={scope}
            query={query}
            view={view}
            selectedEdgeKey={selectedEdgeKey}
            onViewChange={value => {
              setFocusedEvent(undefined);
              setEventFocus(undefined);
              setNetwork(undefined);
              setView(value);
            }}
            onSelectEdge={selectEdge}
            onSelectSubject={selectSubject}
            onFailure={invalidate}
          />
        </div>
      )}

      {!fatal && <MemoryDashboard key={`dashboard/${refresh}`} bot={bot} scope={scope} onUnauthorized={invalidate} />}
    </>
  );
}
