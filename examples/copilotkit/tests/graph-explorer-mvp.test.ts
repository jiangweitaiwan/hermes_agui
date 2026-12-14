import { expect, test } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { FactsResult } from "../frontend/api/graph";
import { buildEventGraph, loadEventNetwork } from "../frontend/memory/event-graph";
import { buildEdgeCurve, edgeLabel, groupParallelEdges, type FactEdgeItem, type Visibility } from "../frontend/memory/explorer-types";
import { extractWikiSection } from "../frontend/memory/SubjectDetailPanel";
import { WikiStore, namespaceKey } from "../server/graph/wiki-store";
import { DocumentIngestor } from "../server/graph/ingest-queue";
import { compileV2 } from "../server/graph/compiler-v2";
import { writeGraphSqlite } from "../server/graph/v2-store";
import { V2RetrievalStore } from "../server/graph/v2-retrieval-store";
import { V2Browser } from "../server/graph/v2-browser";
import { parseQuery } from "../server/graph/browser-query";
import { fixtureModel, meeting } from "./fixtures/graph-v2/model";
import { stateModel, stateText } from "./fixtures/graph-v2/state-model";

function makeEdge(
  overrides: Partial<FactEdgeItem> & {
    edgeId: string;
    visibility?: Visibility;
    from: { subjectId: string; canonicalName: string; wikiPageId: string; type?: FactEdgeItem["fromSubject"]["type"] };
    to: { subjectId: string; canonicalName: string; wikiPageId: string; type?: FactEdgeItem["toSubject"]["type"] };
  },
): FactEdgeItem {
  const visibility: Visibility = overrides.visibility ?? "bot_private";
  return {
    edgeId: overrides.edgeId,
    visibility,
    eventId: overrides.eventId ?? "event_e1",
    fromSubjectId: overrides.from.subjectId,
    toSubjectId: overrides.to.subjectId,
    fromSubject: {
      subjectId: overrides.from.subjectId,
      canonicalName: overrides.from.canonicalName,
      type: overrides.from.type ?? "system",
      wikiPageId: overrides.from.wikiPageId,
      parentSubjectId: undefined,
      sectionKey: overrides.from.subjectId,
    },
    toSubject: {
      subjectId: overrides.to.subjectId,
      canonicalName: overrides.to.canonicalName,
      type: overrides.to.type ?? "system",
      wikiPageId: overrides.to.wikiPageId,
      parentSubjectId: undefined,
      sectionKey: overrides.to.subjectId,
    },
    relation: overrides.relation ?? "related_to",
    relationLabel: overrides.relationLabel,
    relationType: overrides.relationType ?? "action",
    description: overrides.description ?? `${overrides.from.canonicalName} -> ${overrides.to.canonicalName}`,
    factKind: overrides.factKind ?? "event",
    time: overrides.time ?? { occurredFrom: "2026-11-03T08:00:00.000Z", timePrecision: "day", confidence: "certain" },
    recordedAt: "2026-11-03T09:00:00.000Z",
    certainty: "reported",
    status: "active",
    attribution: "user_stated",
    semanticHash: "a".repeat(64),
    view: overrides.view ?? "history",
    uncertainty: undefined,
    evidence: [],
    evidenceStart: 0,
    evidenceTotal: 0,
    provenance: [],
    provenanceTotal: 0,
    changes: [],
  };
}

test("buildEventGraph preserves distinct Subjects sharing a Wiki, parallel edges, self-loops, and visibility boundaries", () => {
  const a1 = { subjectId: "a1", canonicalName: "Subject A1", wikiPageId: "wiki_a" };
  const a2 = { subjectId: "a2", canonicalName: "Subject A2", wikiPageId: "wiki_a" };
  const b1 = { subjectId: "b1", canonicalName: "Subject B1", wikiPageId: "wiki_b" };
  const c1 = { subjectId: "c1", canonicalName: "Subject C1", wikiPageId: "wiki_c" };

  const edges: FactEdgeItem[] = [
    makeEdge({ edgeId: "e1", from: a1, to: b1, relation: "reported_issue", relationLabel: "回報問題" }),
    makeEdge({ edgeId: "e2", from: a1, to: b1, relation: "related_to" }), // parallel edge, fallback label
    makeEdge({ edgeId: "e3", from: a2, to: b1, relation: "caused_degradation" }),
    makeEdge({ edgeId: "e4", from: b1, to: c1, relation: "delivered_to" }),
    makeEdge({ edgeId: "e5", from: a1, to: a2, relation: "related_to", relationLabel: "同頁關聯" }), // same Wiki
    makeEdge({ edgeId: "e6", from: a1, to: a1, relation: "related_to", relationLabel: "自環" }), // self-loop
    makeEdge({ edgeId: "e1", from: a1, to: b1, relation: "reported_issue" }), // duplicate (bot_private, e1)
    makeEdge({ edgeId: "e1", visibility: "project_shared", from: a1, to: b1, relation: "reported_issue" }), // shared same ID
  ];

  const model = buildEventGraph(edges);
  // 4 bot_private subjects (a1, a2, b1, c1) + 2 project_shared subjects (a1, b1) = 6 distinct nodes
  expect(model.nodes).toHaveLength(6);
  expect(model.nodes.map(n => n.id)).toEqual(
    expect.arrayContaining([
      "bot_private:a1",
      "bot_private:a2",
      "bot_private:b1",
      "bot_private:c1",
      "project_shared:a1",
      "project_shared:b1",
    ]),
  );
  // 6 unique bot_private edges + 1 project_shared edge = 7 edges
  expect(model.edges).toHaveLength(7);
  expect(model.edges.find(e => e.id === "bot_private:e1")?.label).toBe("回報問題");
  expect(model.edges.find(e => e.id === "bot_private:e2")?.label).toBe("related_to");
  expect(edgeLabel(edges[0])).toBe("回報問題");
  expect(edgeLabel(edges[1])).toBe("related_to");
});

test("loadEventNetwork paginates, deduplicates, detects duplicate cursors, and enforces page cap", async () => {
  const a1 = { subjectId: "a1", canonicalName: "A1", wikiPageId: "wiki_a" };
  const b1 = { subjectId: "b1", canonicalName: "B1", wikiPageId: "wiki_b" };
  const c1 = { subjectId: "c1", canonicalName: "C1", wikiPageId: "wiki_c" };
  const e1 = makeEdge({ edgeId: "e1", from: a1, to: b1 });
  const e2 = makeEdge({ edgeId: "e2", from: b1, to: c1 });

  // Normal multi-page with overlap deduplication
  const pages: Record<string, FactsResult> = {
    "": { subjects: [], edges: [e1], nextCursor: "c1", partial: true },
    c1: { subjects: [], edges: [e1, e2], nextCursor: null, partial: false },
  };
  const ok = await loadEventNetwork(async cursor => pages[cursor]);
  expect(ok.partial).toBe(false);
  expect(ok.pagesLoaded).toBe(2);
  expect(ok.edges.map(e => e.edgeId)).toEqual(["e1", "e2"]);
  expect(ok.graph.nodes.map(n => n.subject.subjectId)).toEqual(["a1", "b1", "c1"]);

  // Duplicate cursor protection
  const dup = await loadEventNetwork(async () => ({ subjects: [], edges: [e1], nextCursor: "same", partial: true }));
  expect(dup.partial).toBe(true);
  expect(dup.reason).toBe("duplicate_cursor");

  // Page cap protection
  let n = 0;
  const capped = await loadEventNetwork(async () => {
    n++;
    return { subjects: [], edges: [makeEdge({ edgeId: `e_${n}`, from: a1, to: b1 })], nextCursor: `cur_${n}`, partial: true };
  }, 3);
  expect(capped.partial).toBe(true);
  expect(capped.reason).toBe("page_limit");
  expect(capped.pagesLoaded).toBe(3);
  expect(capped.edges).toHaveLength(3);

  // Backend partial without nextCursor
  const backendPartial = await loadEventNetwork(async () => ({ subjects: [], edges: [e1], nextCursor: null, partial: true }));
  expect(backendPartial.partial).toBe(true);
  expect(backendPartial.reason).toBe("backend_partial");
});

test("groupParallelEdges and buildEdgeCurve separate parallel, reverse, and self-loop edges", () => {
  const items = [
    { id: "ab1", source: "a", target: "b" },
    { id: "ab2", source: "a", target: "b" },
    { id: "ba1", source: "b", target: "a" },
    { id: "aa1", source: "a", target: "a" },
  ];
  const meta = groupParallelEdges(items, x => ({ source: x.source, target: x.target }));
  const paths = items.map(item => {
    const m = meta.get(item)!;
    const from = item.source === "a" ? { x: 100, y: 200 } : { x: 300, y: 200 };
    const to = item.target === "a" ? { x: 100, y: 200 } : { x: 300, y: 200 };
    return buildEdgeCurve(from, to, m.pairIndex, m.pairCount, m.isSelfLoop).path;
  });
  expect(new Set(paths).size).toBe(4);
  expect(paths[3]).toContain("C ");
});

test("extractWikiSection finds matching heading section and stops at next heading", () => {
  const md = `# FeatureHub\nOverview\n## FeatureHub 的快取\nCache uses TTL.\n## Other Section\nUnrelated.`;
  expect(extractWikiSection(md, "cache", "FeatureHub 的快取")).toBe("## FeatureHub 的快取\nCache uses TTL.");
  expect(extractWikiSection(md, "missing", "Missing")).toBeUndefined();
});

test("V2Browser eventId query paginates with advancing cursor and excludes non-member state siblings", async () => {
  const root = mkdtempSync(join(tmpdir(), "explorer-v2-"));
  const store = new WikiStore(root);
  const queue = new DocumentIngestor(store);
  const ns = { principal: "owner", projectId: "project", botId: "a", visibility: "bot_private" as const };
  try {
    // Ingest meeting (multiple event edges) and state (two state siblings in the same slot)
    const mJob = queue.enqueue(
      ns,
      { title: "Meeting", content: meeting, mime: "text/plain", idempotencyKey: "m1" },
      {
        provenance: { botId: "a", threadId: "t1", runId: "r1" },
        classification: "user-stated",
        referenceTime: { instant: "2026-11-03T08:00:00.000Z", timezone: "Asia/Taipei" },
        evidence: { user: meeting, confirmed: false, assistants: [] },
      },
    );
    const mSource = queue.source(queue.status(ns, mJob));
    const mPub = await compileV2(queue, fixtureModel(), ns, mSource, new AbortController().signal);
    writeGraphSqlite(store.db, namespaceKey(ns), mPub, mSource);

    const sJob = queue.enqueue(
      ns,
      { title: "State", content: stateText, mime: "text/plain", idempotencyKey: "s1" },
      {
        provenance: { botId: "a", threadId: "t2", runId: "r2" },
        classification: "user-stated",
        referenceTime: { instant: "2026-11-03T08:00:00.000Z", timezone: "Asia/Taipei" },
        evidence: { user: stateText, confirmed: false, assistants: [] },
      },
    );
    const sSource = queue.source(queue.status(ns, sJob));
    const sPub = await compileV2(queue, stateModel, ns, sSource, new AbortController().signal);
    // Assign only ONE of the two state siblings to a dedicated event "state_event_only"
    const [firstState, secondState] = sPub.edges;
    expect(firstState.factKind).toBe("state");
    expect(secondState.factKind).toBe("state");
    writeGraphSqlite(
      store.db,
      namespaceKey(ns),
      {
        ...sPub,
        events: [{ eventId: "state_event_only", title: "State Event", summary: "Only first state", time: firstState.time }],
        edges: [
          { ...firstState, eventId: "state_event_only" },
          { ...secondState, eventId: undefined },
        ],
      },
      sSource,
    );

    const retrieval = new V2RetrievalStore(store);

    // 1. Verify state_event_only excludes the non-member sibling edge even in view=history
    const stateBrowser = new V2Browser(
      retrieval,
      [ns],
      parseQuery(new URL("http://local/?scope=bot_private&eventId=state_event_only&view=history&limit=100"), "facts"),
      () => true,
    );
    const stateRes = await stateBrowser.list("binding");
    expect(stateRes.edges.map(e => e.edgeId)).toEqual([firstState.edgeId]);
    expect(stateRes.edges.map(e => e.edgeId)).not.toContain(secondState.edgeId);

    // 2. Verify eventId cursor pagination advances across all member edges of meeting event
    const meetingEventId = mPub.events[0].eventId;
    const collected: string[] = [];
    let cursor = "";
    let pages = 0;
    while (pages < 10) {
      pages++;
      const url = new URL(`http://local/?scope=bot_private&eventId=${meetingEventId}&view=history&limit=2`);
      if (cursor) url.searchParams.set("cursor", cursor);
      const res = await new V2Browser(retrieval, [ns], parseQuery(url, "facts"), () => true).list("binding");
      collected.push(...res.edges.map(e => e.edgeId));
      if (!res.nextCursor) break;
      expect(res.nextCursor).not.toBe(cursor);
      cursor = res.nextCursor;
    }
    expect(pages).toBeGreaterThan(1);
    expect(new Set(collected).size).toBe(mPub.edges.length);
  } finally {
    store.close();
    rmSync(root, { recursive: true, force: true });
  }
});
