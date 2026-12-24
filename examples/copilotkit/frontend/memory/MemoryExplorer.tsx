import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { graph, type FactsResult, type NetworkResult, type PageDetail, type PageSummary, type Scope } from "../api/graph";
import type { BotItem } from "../BotManagement";
import { DocumentManager } from "./DocumentManager";
import { EdgeDetailPanel } from "./EdgeDetailPanel";
import { loadEventNetwork } from "./event-graph";
import {
  edgeKey,
  edgeLabel,
  eventKey,
  focusKey,
  subjectKey,
  wikiKey,
  type EventItem,
  type FactEdgeItem,
  type FocusContext,
  type FocusSnapshot,
  type Selection,
  type SubjectItem,
  type Visibility,
} from "./explorer-types";
import { FactTimeline } from "./FactTimeline";
import { FocusGraphView } from "./FocusGraphView";
import { GraphView } from "./GraphView";
import { IngestJobList } from "./IngestJobList";
import { MemoryDashboard } from "./MemoryDashboard";
import { RawDataPanel } from "./RawDataPanel";
import { SourcePanel, type RelatedEventsState } from "./SourcePanel";
import { SubjectDetailPanel } from "./SubjectDetailPanel";
import {
  buildEdgeFocusGraph,
  buildEventFocusGraph,
  buildWikiFocusGraph,
  EMPTY_FOCUS_GRAPH,
  mergeWikiFactsPage,
  type FocusGraphModel,
} from "./wiki-focus-graph";
import { WikiDetailPanel, type SharedWikiFocusData } from "./WikiDetailPanel";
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

interface WikiFocusState extends SharedWikiFocusData {
  factsLoadingMore: boolean;
  nextCursor: string | null;
}

interface EventFocusState {
  key: string;
  event: EventItem;
  graph: FocusGraphModel;
  edges: FactEdgeItem[];
  loading: boolean;
  error: string;
  partial: boolean;
  reason?: "backend_partial" | "duplicate_cursor" | "page_limit";
  pagesLoaded: number;
}

interface EdgeResolutionState {
  token: number;
  edgeKey: string;
  status: "idle" | "loading" | "none" | "multiple" | "partial" | "error";
  eventCount?: number;
}

function MemorySession({ bot, scope, query, type, verification }: SessionProps) {
  // L1 Global Knowledge Graph state
  const [view, setView] = useState("current");
  const [network, setNetwork] = useState<NetworkResult>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const [refresh, setRefresh] = useState(0);
  const [cursor, setCursor] = useState<string>();
  const [neighborFocus, setNeighborFocus] = useState<{ visibility: Visibility; pageId: string }>();
  const [fatal, setFatal] = useState(false);
  const invalidated = useRef(false);

  // L2 Selection & L3 FocusContext & single Back snapshot
  const [selection, setSelection] = useState<Selection>({ kind: "none" });
  const [focus, setFocus] = useState<FocusContext>({ kind: "none" });
  const [previousFocus, setPreviousFocus] = useState<FocusSnapshot>();

  // L3 Wiki Focus shared state (reused by L2 WikiDetailPanel)
  const [wikiView, setWikiView] = useState<"current" | "history">("current");
  const [wikiSubjectFilter, setWikiSubjectFilter] = useState("");
  const [wikiRetryNonce, setWikiRetryNonce] = useState(0);
  const [wikiFocusState, setWikiFocusState] = useState<WikiFocusState>();
  const wikiSeenCursorsRef = useRef<Set<string>>(new Set());
  const wikiLoadMoreControllerRef = useRef<AbortController | null>(null);
  const wikiGenRef = useRef(0);

  // L3 Event Focus state
  const [eventRetryNonce, setEventRetryNonce] = useState(0);
  const [eventFocusState, setEventFocusState] = useState<EventFocusState>();

  // L3 Edge Focus state & L1/search auto-resolution token
  const [edgeFocusLoadedEdge, setEdgeFocusLoadedEdge] = useState<FactEdgeItem>();
  const [edgeResolution, setEdgeResolution] = useState<EdgeResolutionState>();
  const edgeExploreTokenRef = useRef(0);
  const activeAutoResolveRef = useRef<{ token: number; edgeKey: string } | null>(null);

  const invalidate = useCallback((message: string) => {
    invalidated.current = true;
    edgeExploreTokenRef.current++;
    activeAutoResolveRef.current = null;
    wikiLoadMoreControllerRef.current?.abort();
    setNetwork(undefined);
    setSelection({ kind: "none" });
    setFocus({ kind: "none" });
    setPreviousFocus(undefined);
    setWikiFocusState(undefined);
    setEventFocusState(undefined);
    setEdgeFocusLoadedEdge(undefined);
    setEdgeResolution(undefined);
    setError(message);
    setFatal(true);
  }, []);

  // L1 Global Network loader — never cleared by L2/L3 interactions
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
        setNetwork(value);
        setFatal(false);
      })
      .catch(e => fail((e as Error).message))
      .finally(() => {
        if (active) setBusy(false);
      });
    return () => {
      active = false;
      controller.abort();
    };
  }, [bot, scope, query, type, verification, cursor, neighborFocus, refresh, view, invalidate]);

  // L3 Wiki Focus: load page detail (shared with L2 WikiDetailPanel)
  const wikiFocusVisibility = focus.kind === "wiki" ? focus.visibility : undefined;
  const wikiFocusPageId = focus.kind === "wiki" ? focus.pageId : undefined;
  useEffect(() => {
    if (!wikiFocusVisibility || !wikiFocusPageId) return;
    const key = wikiKey(wikiFocusVisibility, wikiFocusPageId);
    const controller = new AbortController();
    let active = true;

    setWikiFocusState(prev =>
      prev && prev.key === key
        ? { ...prev, pageLoading: true, pageError: "" }
        : {
            key,
            page: undefined,
            pageLoading: true,
            pageError: "",
            subjects: [],
            edges: [],
            factsLoading: true,
            factsLoadingMore: false,
            factsError: "",
            nextCursor: null,
            partial: false,
            pagesLoaded: 0,
          },
    );

    void graph<PageDetail>(
      bot,
      `pages/${wikiFocusVisibility}/${encodeURIComponent(wikiFocusPageId)}`,
      new URLSearchParams({ scope }),
      controller.signal,
    )
      .then(page => {
        if (!active || invalidated.current) return;
        setWikiFocusState(prev =>
          prev && prev.key === key ? { ...prev, page, pageLoading: false, pageError: "" } : prev,
        );
      })
      .catch(e => {
        if (!active || invalidated.current) return;
        const msg = (e as Error).message;
        if (msg.includes("Unauthorized")) {
          invalidate(msg);
          return;
        }
        setWikiFocusState(prev =>
          prev && prev.key === key ? { ...prev, pageLoading: false, pageError: msg } : prev,
        );
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [bot, scope, wikiFocusVisibility, wikiFocusPageId, refresh, wikiRetryNonce, invalidate]);

  // L3 Wiki Focus: load first page of facts (shared with L2 WikiDetailPanel)
  useEffect(() => {
    if (!wikiFocusVisibility || !wikiFocusPageId) return;
    const key = wikiKey(wikiFocusVisibility, wikiFocusPageId);
    const gen = ++wikiGenRef.current;
    wikiLoadMoreControllerRef.current?.abort();
    wikiSeenCursorsRef.current = new Set();
    const controller = new AbortController();
    let active = true;

    setWikiFocusState(prev => ({
      key,
      page: prev?.key === key ? prev.page : undefined,
      pageLoading: prev?.key === key ? prev.pageLoading : true,
      pageError: prev?.key === key ? prev.pageError : "",
      subjects: [],
      edges: [],
      factsLoading: true,
      factsLoadingMore: false,
      factsError: "",
      nextCursor: null,
      partial: false,
      pagesLoaded: 0,
    }));

    const params = new URLSearchParams({
      scope: wikiFocusVisibility,
      pageId: wikiFocusPageId,
      view: wikiView,
      limit: "50",
    });

    void graph<FactsResult>(bot, "facts", params, controller.signal)
      .then(res => {
        if (!active || invalidated.current || wikiGenRef.current !== gen) return;
        setWikiFocusState(prev =>
          prev && prev.key === key
            ? {
                ...prev,
                subjects: res.subjects,
                edges: res.edges,
                factsLoading: false,
                factsLoadingMore: false,
                factsError: "",
                nextCursor: res.nextCursor ?? null,
                partial: Boolean(res.partial || res.nextCursor),
                pagesLoaded: 1,
              }
            : prev,
        );
      })
      .catch(e => {
        if (!active || invalidated.current || wikiGenRef.current !== gen) return;
        const msg = (e as Error).message;
        if (msg.includes("Unauthorized")) {
          invalidate(msg);
          return;
        }
        setWikiFocusState(prev =>
          prev && prev.key === key
            ? { ...prev, factsLoading: false, factsLoadingMore: false, factsError: msg }
            : prev,
        );
      });

    return () => {
      active = false;
      controller.abort();
    };
  }, [bot, wikiFocusVisibility, wikiFocusPageId, wikiView, refresh, wikiRetryNonce, invalidate]);

  function loadMoreWikiFacts() {
    if (focus.kind !== "wiki" || !wikiFocusState || !wikiFocusState.nextCursor || wikiFocusState.factsLoadingMore) return;
    const nextCursor = wikiFocusState.nextCursor;
    const key = wikiKey(focus.visibility, focus.pageId);
    if (wikiSeenCursorsRef.current.has(nextCursor)) {
      setWikiFocusState(prev => (prev && prev.key === key ? { ...prev, nextCursor: null, partial: true } : prev));
      return;
    }
    wikiSeenCursorsRef.current.add(nextCursor);
    const gen = wikiGenRef.current;
    wikiLoadMoreControllerRef.current?.abort();
    const controller = new AbortController();
    wikiLoadMoreControllerRef.current = controller;

    setWikiFocusState(prev => (prev && prev.key === key ? { ...prev, factsLoadingMore: true, factsError: "" } : prev));

    const params = new URLSearchParams({
      scope: focus.visibility,
      pageId: focus.pageId,
      view: wikiView,
      limit: "50",
      cursor: nextCursor,
    });
    void graph<FactsResult>(bot, "facts", params, controller.signal)
      .then(res => {
        if (invalidated.current || wikiGenRef.current !== gen) return;
        setWikiFocusState(prev => {
          if (!prev || prev.key !== key) return prev;
          const merged = mergeWikiFactsPage(
            { subjects: prev.subjects, edges: prev.edges },
            { subjects: res.subjects, edges: res.edges },
          );
          const duplicateNext = Boolean(res.nextCursor && wikiSeenCursorsRef.current.has(res.nextCursor));
          return {
            ...prev,
            subjects: merged.subjects,
            edges: merged.edges,
            factsLoadingMore: false,
            factsError: "",
            nextCursor: duplicateNext ? null : (res.nextCursor ?? null),
            partial: Boolean(res.partial || res.nextCursor || duplicateNext),
            pagesLoaded: prev.pagesLoaded + 1,
          };
        });
      })
      .catch(e => {
        if (controller.signal.aborted || invalidated.current || wikiGenRef.current !== gen) return;
        const msg = (e as Error).message;
        if (msg.includes("Unauthorized")) {
          invalidate(msg);
          return;
        }
        setWikiFocusState(prev =>
          prev && prev.key === key ? { ...prev, factsLoadingMore: false, factsError: msg } : prev,
        );
      });
  }

  // L3 Event Focus loader
  const eventFocusVisibility = focus.kind === "event" ? focus.visibility : undefined;
  const eventFocusId = focus.kind === "event" ? focus.eventId : undefined;
  const eventFocusItem = focus.kind === "event" ? focus.event : undefined;
  useEffect(() => {
    if (!eventFocusVisibility || !eventFocusId) return;
    const key = eventKey(eventFocusVisibility, eventFocusId);
    const targetEvent: EventItem = eventFocusItem ?? {
      eventId: eventFocusId,
      visibility: eventFocusVisibility,
      title: eventFocusId,
      summary: "", evidenceRefs: [], facts: [], subjectIds: [],
      time: { timePrecision: "unknown", confidence: "uncertain" },
    };
    const controller = new AbortController();
    let active = true;

    setEventFocusState({
      key,
      event: targetEvent,
      graph: EMPTY_FOCUS_GRAPH,
      edges: [],
      loading: true,
      error: "",
      partial: false,
      pagesLoaded: 0,
    });

    void Promise.all([loadEventNetwork(nextCursor => {
      const params = new URLSearchParams({
        scope: eventFocusVisibility,
        eventId: eventFocusId,
        view: "history",
        limit: "100",
      });
      if (nextCursor) params.set("cursor", nextCursor);
      return graph<FactsResult>(bot, "facts", params, controller.signal);
    }), graph<import("../api/graph").EventsResult>(bot,"events",new URLSearchParams({scope:eventFocusVisibility,eventId:eventFocusId,limit:"1"}),controller.signal)])
      .then(([loaded,details]) => {
        if (!active || invalidated.current) return;
        const currentEvent=details.events[0];if(!currentEvent)throw new Error("Event unavailable or revoked");
        setEventFocusState({
          key,
          event: currentEvent,
          graph: buildEventFocusGraph(loaded.graph),
          edges: loaded.edges,
          loading: false,
          error: "",
          partial: loaded.partial,
          reason: loaded.reason,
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
        setEventFocusState({
          key,
          event: targetEvent,
          graph: EMPTY_FOCUS_GRAPH,
          edges: [],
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
  }, [bot, eventFocusVisibility, eventFocusId, refresh, eventRetryNonce, invalidate]);

  // Memoized FocusGraphModels — changing selection MUST NOT change these object references!
  const wikiFocusGraph = useMemo(() => {
    if (focus.kind !== "wiki" || !wikiFocusState || wikiFocusState.key !== wikiKey(focus.visibility, focus.pageId)) {
      return EMPTY_FOCUS_GRAPH;
    }
    if (!wikiFocusState.page && !wikiFocusState.subjects.length && !wikiFocusState.edges.length) {
      return EMPTY_FOCUS_GRAPH;
    }
    return buildWikiFocusGraph({
      visibility: focus.visibility,
      pageId: focus.pageId,
      pageTitle: wikiFocusState.page?.title || focus.title,
      subjects: wikiFocusState.subjects,
      edges: wikiFocusState.edges,
      subjectFilter: wikiSubjectFilter || undefined,
    });
  }, [
    focus.kind === "wiki" ? focus.visibility : "",
    focus.kind === "wiki" ? focus.pageId : "",
    focus.kind === "wiki" ? focus.title : "",
    wikiFocusState?.key,
    wikiFocusState?.page?.title,
    wikiFocusState?.subjects,
    wikiFocusState?.edges,
    wikiSubjectFilter,
  ]);

  const activeEdgeForFocus =
    focus.kind === "edge"
      ? focus.edge ??
        (edgeFocusLoadedEdge &&
        edgeFocusLoadedEdge.visibility === focus.visibility &&
        edgeFocusLoadedEdge.edgeId === focus.edgeId
          ? edgeFocusLoadedEdge
          : undefined)
      : undefined;

  const edgeFocusGraph = useMemo(() => {
    if (focus.kind !== "edge") return EMPTY_FOCUS_GRAPH;
    return buildEdgeFocusGraph(activeEdgeForFocus);
  }, [focus.kind, activeEdgeForFocus]);

  function reload() {
    invalidated.current = false;
    edgeExploreTokenRef.current++;
    activeAutoResolveRef.current = null;
    wikiLoadMoreControllerRef.current?.abort();
    setNetwork(undefined);
    setSelection({ kind: "none" });
    setFocus({ kind: "none" });
    setPreviousFocus(undefined);
    setWikiFocusState(undefined);
    setEventFocusState(undefined);
    setEdgeFocusLoadedEdge(undefined);
    setEdgeResolution(undefined);
    setCursor(undefined);
    setNeighborFocus(undefined);
    setFatal(false);
    setRefresh(v => v + 1);
  }

  // Operation contract handlers (Section 4.2)
  function exploreWikiFromL1(page: PageSummary) {
    edgeExploreTokenRef.current++;
    activeAutoResolveRef.current = null;
    setEdgeResolution(undefined);
    setPreviousFocus(undefined);
    setSelection({ kind: "wiki", visibility: page.visibility, pageId: page.pageId, summary: page });
    const nextFocus: FocusContext = { kind: "wiki", visibility: page.visibility, pageId: page.pageId, title: page.title };
    if (focusKey(focus) !== focusKey(nextFocus)) {
      setWikiView("current");
      setWikiSubjectFilter("");
      setFocus(nextFocus);
    }
  }

  function exploreEdgeFromL1(edge: FactEdgeItem) {
    const token = ++edgeExploreTokenRef.current;
    const eKey = edgeKey(edge.visibility, edge.edgeId);
    activeAutoResolveRef.current = { token, edgeKey: eKey };
    setPreviousFocus(undefined);
    setEdgeFocusLoadedEdge(edge);
    setEdgeResolution({ token, edgeKey: eKey, status: "loading" });
    setSelection({ kind: "edge", visibility: edge.visibility, edgeId: edge.edgeId, edge });
    setFocus({ kind: "edge", visibility: edge.visibility, edgeId: edge.edgeId, edge });
  }

  function selectWikiInPlace(visibility: Visibility, pageId: string, summary?: PageSummary) {
    edgeExploreTokenRef.current++;
    activeAutoResolveRef.current = null;
    setSelection({ kind: "wiki", visibility, pageId, summary });
  }

  function selectSubjectInPlace(subject: SubjectItem) {
    edgeExploreTokenRef.current++;
    activeAutoResolveRef.current = null;
    setSelection({
      kind: "subject",
      visibility: subject.visibility,
      subjectId: subject.subjectId,
      pageId: subject.wikiPageId,
      subject,
    });
  }

  function selectEdgeInPlace(edge: FactEdgeItem) {
    edgeExploreTokenRef.current++;
    activeAutoResolveRef.current = null;
    setSelection({ kind: "edge", visibility: edge.visibility, edgeId: edge.edgeId, edge });
  }

  function selectEdgeByIdInPlace(visibility: Visibility, edgeId: string) {
    edgeExploreTokenRef.current++;
    activeAutoResolveRef.current = null;
    setSelection({ kind: "edge", visibility, edgeId });
  }

  function openWikiFocusExplicit(visibility: Visibility, pageId: string, title?: string) {
    edgeExploreTokenRef.current++;
    activeAutoResolveRef.current = null;
    setEdgeResolution(undefined);
    const nextFocus: FocusContext = { kind: "wiki", visibility, pageId, title };
    if (focus.kind !== "none" && focusKey(focus) !== focusKey(nextFocus)) {
      setPreviousFocus({ focus, selection, wikiView, wikiSubjectFilter });
    }
    setSelection({ kind: "wiki", visibility, pageId });
    if (focusKey(focus) !== focusKey(nextFocus)) {
      setWikiView("current");
      setWikiSubjectFilter("");
      setFocus(nextFocus);
    }
  }

  function openEventFocus(event: EventItem) {
    edgeExploreTokenRef.current++;
    activeAutoResolveRef.current = null;
    setEdgeResolution(undefined);
    const nextFocus: FocusContext = { kind: "event", visibility: event.visibility, eventId: event.eventId, event };
    if (focus.kind !== "none" && focusKey(focus) !== focusKey(nextFocus)) {
      setPreviousFocus({ focus, selection, wikiView, wikiSubjectFilter });
    }
    setSelection({ kind: "event", visibility: event.visibility, eventId: event.eventId, event });
    if (focusKey(focus) !== focusKey(nextFocus)) {
      setFocus(nextFocus);
    }
  }

  function goBackFocus() {
    if (!previousFocus) return;
    edgeExploreTokenRef.current++;
    activeAutoResolveRef.current = null;
    setEdgeResolution(undefined);
    const snapshot = previousFocus;
    setPreviousFocus(undefined);
    if (snapshot.wikiView) setWikiView(snapshot.wikiView);
    setWikiSubjectFilter(snapshot.wikiSubjectFilter ?? "");
    setFocus(snapshot.focus);
    setSelection(snapshot.selection);
  }

  // Handle RelatedEvents state updates for L1/search Edge auto-resolution (Section 4.3)
  const handleEdgeEventsStateChange = useCallback(
    (edgeVisibility: Visibility, edgeId: string, state: RelatedEventsState) => {
      const pending = activeAutoResolveRef.current;
      const eKey = edgeKey(edgeVisibility, edgeId);
      if (!pending || pending.token !== edgeExploreTokenRef.current || pending.edgeKey !== eKey) {
        return;
      }
      if (state.loading) {
        setEdgeResolution({ token: pending.token, edgeKey: eKey, status: "loading" });
        return;
      }
      if (state.error) {
        activeAutoResolveRef.current = null;
        setEdgeResolution({ token: pending.token, edgeKey: eKey, status: "error" });
        return;
      }
      if (!state.result) return;
      if (state.result.partial || state.result.nextCursor) {
        activeAutoResolveRef.current = null;
        setEdgeResolution({ token: pending.token, edgeKey: eKey, status: "partial", eventCount: state.result.events.length });
        return;
      }
      if (state.result.events.length === 0) {
        activeAutoResolveRef.current = null;
        setEdgeResolution({ token: pending.token, edgeKey: eKey, status: "none", eventCount: 0 });
        return;
      }
      if (state.result.events.length === 1) {
        const singleEvent = state.result.events[0];
        activeAutoResolveRef.current = null;
        setEdgeResolution(undefined);
        // Auto-switch L3 to Event Focus while keeping L2 as Edge Detail and highlighting the Edge.
        setFocus({
          kind: "event",
          visibility: singleEvent.visibility,
          eventId: singleEvent.eventId,
          event: singleEvent,
        });
        return;
      }
      activeAutoResolveRef.current = null;
      setEdgeResolution({ token: pending.token, edgeKey: eKey, status: "multiple", eventCount: state.result.events.length });
    },
    [],
  );

  const selectedWikiKey = selection.kind === "wiki" ? wikiKey(selection.visibility, selection.pageId) : undefined;
  const selectedSubjectKey = selection.kind === "subject" ? subjectKey(selection.visibility, selection.subjectId) : undefined;
  const selectedEdgeKey = selection.kind === "edge" ? edgeKey(selection.visibility, selection.edgeId) : undefined;

  // Build L3 FocusGraphView props based on current focus mode
  let l3Graph: FocusGraphModel = EMPTY_FOCUS_GRAPH;
  let l3Title = "";
  let l3Subtitle = "";
  let l3Loading = false;
  let l3Error = "";
  let l3Partial = false;
  let l3PartialNote = "";
  let l3EmptyMessage = "";
  let l3Retry: (() => void) | undefined;
  let l3Toolbar: React.ReactNode = undefined;

  if (focus.kind === "wiki") {
    const key = wikiKey(focus.visibility, focus.pageId);
    const data = wikiFocusState?.key === key ? wikiFocusState : undefined;
    l3Graph = wikiFocusGraph;
    l3Title = data?.page?.title || focus.title || focus.pageId;
    l3Subtitle = `${focus.visibility} · pageId: ${focus.pageId} · 已載入 ${data?.pagesLoaded ?? 0} 頁`;
    l3Loading = Boolean(!data || data.pageLoading || data.factsLoading);
    l3Error = data?.factsError || data?.pageError || "";
    l3Partial = Boolean(data?.partial || data?.nextCursor);
    l3PartialNote = "Partial：此 Wiki 的 Fact Edges 為分頁視窗，尚未載入全部資料，不代表完整圖譜。";
    l3EmptyMessage = "此 Wiki 目前範圍沒有可存取的 Subject 或 Fact Edge。";
    l3Retry = () => setWikiRetryNonce(n => n + 1);
    const internalSubjects = (data?.subjects ?? []).filter(s => s.wikiPageId === focus.pageId);
    l3Toolbar = (
      <>
        <label>
          Wiki 時間檢視
          <select
            value={wikiView}
            onChange={e => setWikiView(e.target.value as "current" | "history")}
          >
            <option value="current">Current（最新狀態）</option>
            <option value="history">History（查看歷史）</option>
          </select>
        </label>
        {!!internalSubjects.length && (
          <label>
            篩選本頁 Subject
            <select value={wikiSubjectFilter} onChange={e => setWikiSubjectFilter(e.target.value)}>
              <option value="">全部本頁 Subjects</option>
              {internalSubjects.map(s => (
                <option key={subjectKey(s.visibility, s.subjectId)} value={s.subjectId}>
                  {s.canonicalName} ({s.type})
                </option>
              ))}
            </select>
          </label>
        )}
        {data?.nextCursor && (
          <button type="button" disabled={data.factsLoadingMore} onClick={loadMoreWikiFacts}>
            {data.factsLoadingMore ? "載入中…" : "Load more facts"}
          </button>
        )}
      </>
    );
  } else if (focus.kind === "event") {
    const key = eventKey(focus.visibility, focus.eventId);
    const data = eventFocusState?.key === key ? eventFocusState : undefined;
    const ev = data?.event ?? focus.event;
    const timeText = ev?.time.occurredFrom
      ? ev.time.occurredTo
        ? `${ev.time.occurredFrom} — ${ev.time.occurredTo}`
        : ev.time.occurredFrom
      : "時間未知";
    l3Graph = data?.graph ?? EMPTY_FOCUS_GRAPH;
    l3Title = ev?.title || focus.eventId;
    l3Subtitle = `${timeText} · ${focus.visibility} · 已載入 ${data?.pagesLoaded ?? 0} 頁（事件標題與摘要取自已驗證的 Event 記錄）`;
    l3Loading = Boolean(!data || data.loading);
    l3Error = data?.error ?? "";
    l3Partial = Boolean(data?.partial);
    l3PartialNote = "部分事件網絡：受查詢上限、重複 cursor 或分頁保護限制，僅顯示已載入的有效成員。";
    l3EmptyMessage = "此事件沒有可存取的有效成員邊。";
    l3Retry = () => setEventRetryNonce(n => n + 1);
  } else if (focus.kind === "edge") {
    const eKey = edgeKey(focus.visibility, focus.edgeId);
    const edge = activeEdgeForFocus;
    const res = edgeResolution?.edgeKey === eKey ? edgeResolution : undefined;
    l3Graph = edgeFocusGraph;
    l3Title = edge ? `${edge.fromSubject.canonicalName} → ${edge.toSubject.canonicalName} · ${edgeLabel(edge)}` : focus.edgeId;
    l3Subtitle =
      res?.status === "loading"
        ? "正在解析此 Fact Edge 的關聯事件…"
        : res?.status === "none"
          ? "無相關事件（保留單一 Fact Edge 視圖）"
          : res?.status === "multiple"
            ? `此 Fact Edge 關聯 ${res.eventCount} 個事件，請於 L2 Related Events 選擇事件進入 Event Focus`
            : res?.status === "partial"
              ? "相關事件查詢為部分結果或尚有分頁，保留單一 Fact Edge 視圖"
              : res?.status === "error"
                ? "相關事件查詢失敗，保留單一 Fact Edge 視圖（可於 L2 重試）"
                : `${focus.visibility} · 單一 Fact Edge 局部視圖`;
    l3Loading = !edge;
    l3EmptyMessage = "找不到此 Fact Edge 或端點資料不可用。";
  }

  const activeEventData =
    selection.kind === "event" && eventFocusState?.key === eventKey(selection.visibility, selection.eventId)
      ? eventFocusState
      : undefined;

  return (
    <>
      <div className="memory-global-actions">
        <button type="button" onClick={reload}>
          Refresh memory
        </button>
        {neighborFocus && (
          <button
            type="button"
            onClick={() => {
              setNeighborFocus(undefined);
              setCursor(undefined);
            }}
          >
            Reset global neighbors
          </button>
        )}
      </div>

      {busy && <p role="status">Loading memory…</p>}
      {error && <p role="alert">{error}</p>}

      {/* L1: Global Knowledge Graph (Wiki-level) — always mounted, never replaced by L3 focus */}
      {network && (
        <div className="memory-layer-l1">
          <GraphView
            network={network}
            selectedWikiKey={selectedWikiKey}
            selectedEdgeKey={selectedEdgeKey}
            onSelectWiki={exploreWikiFromL1}
            onSelectEdge={exploreEdgeFromL1}
          />
          {network.truncated && <p role="status">Truncated：僅顯示此 bounded window，統計可能不完整。</p>}
          {network.nextCursor && (
            <button
              type="button"
              disabled={busy}
              onClick={() => {
                setSelection({ kind: "none" });
                setFocus({ kind: "none" });
                setPreviousFocus(undefined);
                setNetwork(undefined);
                setCursor(network.nextCursor!);
              }}
            >
              Load more · 下一頁（取代此頁）
            </button>
          )}
        </div>
      )}

      {/* Search Results (preserved under L1) */}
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
            onSelect={exploreWikiFromL1}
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
              setNetwork(undefined);
              setView(value);
            }}
            onSelectEdge={exploreEdgeFromL1}
            onSelectSubject={selectSubjectInPlace}
            onFailure={invalidate}
          />
        </div>
      )}

      {/* L2: Focus Detail (Semantic content + Related Events + Raw Data [collapsed]) */}
      {!fatal && (
        <section aria-label="Memory detail" className="memory-detail" data-layer="l2">
          {selection.kind === "none" && (
            <p>點選圖譜中的 Wiki 節點、Fact Edge，或從上方清單選擇項目以查看詳情。</p>
          )}

          {selection.kind === "wiki" && (
            <>
              <button
                type="button"
                onClick={() => {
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
                sharedData={
                  focus.kind === "wiki" &&
                  focus.visibility === selection.visibility &&
                  focus.pageId === selection.pageId
                    ? wikiFocusState?.key === wikiKey(selection.visibility, selection.pageId)
                      ? wikiFocusState
                      : {
                          key: wikiKey(selection.visibility, selection.pageId),
                          page: undefined,
                          pageLoading: true,
                          pageError: "",
                          subjects: [],
                          edges: [],
                          factsLoading: true,
                          factsError: "",
                          partial: false,
                          pagesLoaded: 0,
                        }
                    : undefined
                }
                isFocusedInL3={
                  focus.kind === "wiki" &&
                  focus.visibility === selection.visibility &&
                  focus.pageId === selection.pageId
                }
                onOpenWikiFocus={openWikiFocusExplicit}
                onSelectWiki={p => selectWikiInPlace(p.visibility, p.pageId, p)}
                onSelectSubject={selectSubjectInPlace}
                onSelectEvent={openEventFocus}
                onRetryShared={() => setWikiRetryNonce(n => n + 1)}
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
              onOpenWikiFocus={openWikiFocusExplicit}
              onSelectWiki={(vis, pid) => selectWikiInPlace(vis, pid)}
              onSelectSubject={selectSubjectInPlace}
              onSelectEdge={selectEdgeInPlace}
              onSelectEvent={openEventFocus}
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
              onEdgeLoaded={loaded => {
                if (focus.kind === "edge" && focus.visibility === loaded.visibility && focus.edgeId === loaded.edgeId) {
                  setEdgeFocusLoadedEdge(loaded);
                }
              }}
              onEventsStateChange={state => handleEdgeEventsStateChange(selection.visibility, selection.edgeId, state)}
              onSelectWiki={(vis, pid) => selectWikiInPlace(vis, pid)}
              onSelectSubject={selectSubjectInPlace}
              onSelectEdgeId={selectEdgeByIdInPlace}
              onSelectEvent={openEventFocus}
              onFailure={invalidate}
            />
          )}

          {selection.kind === "event" && (
            <article aria-label="Event Detail">
              <h3>Event Detail：{activeEventData?.event.title ?? selection.event?.title ?? selection.eventId}</h3>
              <p>{activeEventData?.event.summary ?? selection.event?.summary ?? ""}</p>
              <p>
                時間：{(activeEventData?.event ?? selection.event)?.time.occurredFrom ?? "時間未知"}
                {(activeEventData?.event ?? selection.event)?.time.occurredTo
                  ? ` — ${(activeEventData?.event ?? selection.event)?.time.occurredTo}`
                  : ""}{" "}
                · {selection.visibility}
              </p>
              {(activeEventData?.event.evidence??[]).map(e=><blockquote key={e.evidenceId??`${e.sourceId}:${e.position}`}><p>{e.quote}</p><small>{e.messageId?`Message ${e.messageId} · `:""}{e.attribution} · Source {e.sourceId} v{e.sourceVersion} · UTF-16 {e.position}</small></blockquote>)}
              {activeEventData && (
                <p>
                  已載入 {activeEventData.graph.nodes.length} 個 Subjects、{activeEventData.graph.edges.length} 條有效成員邊
                  {activeEventData.partial ? "（部分事件網絡）" : ""}（請於下方 L3 Event Focus 圖譜互動探索）。
                </p>
              )}
              <RawDataPanel
                selectionKey={eventKey(selection.visibility, selection.eventId)}
                title="Raw Data, Members & Sources"
                data={{
                  event: activeEventData?.event ?? selection.event ?? { eventId: selection.eventId, visibility: selection.visibility },
                  members: activeEventData?.edges ?? [],
                  pagesLoaded: activeEventData?.pagesLoaded ?? 0,
                  partial: Boolean(activeEventData?.partial),
                  reason: activeEventData?.reason,
                }}
                pagesLoaded={activeEventData?.pagesLoaded}
                partial={activeEventData?.partial}
              >
                <p>
                  eventId: {selection.eventId} · visibility: {selection.visibility}
                  {activeEventData?.reason ? ` · partialReason: ${activeEventData.reason}` : ""}
                </p>
                <SourcePanel bot={bot} scope={selection.visibility} eventId={selection.eventId} />
              </RawDataPanel>
            </article>
          )}
        </section>
      )}

      {/* L3: Subject-level Focus Graph (Wiki Focus / Event Focus / Edge Focus) */}
      {!fatal && (
        <FocusGraphView
          focus={focus}
          graph={l3Graph}
          title={l3Title}
          subtitle={l3Subtitle}
          loading={l3Loading}
          error={l3Error}
          partial={l3Partial}
          partialNote={l3PartialNote}
          emptyMessage={l3EmptyMessage}
          toolbar={l3Toolbar}
          selectedWikiKey={selectedWikiKey}
          selectedSubjectKey={selectedSubjectKey}
          selectedEdgeKey={selectedEdgeKey}
          canGoBack={Boolean(previousFocus)}
          onGoBack={goBackFocus}
          onRetry={l3Retry}
          onSelectWiki={(vis, pid) => selectWikiInPlace(vis, pid)}
          onSelectSubject={selectSubjectInPlace}
          onSelectEdge={selectEdgeInPlace}
        />
      )}

      {!fatal && <MemoryDashboard key={`dashboard/${refresh}`} bot={bot} scope={scope} onUnauthorized={invalidate} />}
    </>
  );
}
