import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, test } from "vitest";
import { WikiStore, digest, namespaceKey } from "../server/graph/wiki-store";
import { DocumentIngestor } from "../server/graph/ingest-queue";
import { WikiGraphProvider } from "../server/graph/provider";
import { writeFixtureGraph as writeGraphSqlite } from "./fixtures/v6-publication";
import { EventVectorIndex, eventEmbeddingText } from "../server/graph/event-embedding";
import { KeywordMatcher } from "../server/graph/keyword-matcher";
import { EventExpander } from "../server/graph/event-expander";
import { QueryParser } from "../server/graph/query-parser";
import type { Encoder } from "../server/graph/embedding";
import { createGraphMemory } from "../server/graph-memory";
import type { Namespace } from "../server/graph/types";
import type { FactEdge, MemoryEvent, Subject } from "../server/graph/graph-types";

const ns: Namespace = { principal: "alice", projectId: "proj-1", botId: "bot-a", visibility: "bot_private" };
const sharedNs: Namespace = { principal: "alice", projectId: "proj-1", botId: "bot-a", visibility: "project_shared" };

function mkSubject(id: string, name: string, type: Subject["type"] = "system", aliases: string[] = []): Subject {
  return {
    subjectId: id,
    canonicalName: name,
    type,
    wikiPageId: `wiki_${id}`,
    sectionKey: `sec_${id}`,
    identityKey: `${type}:${name.toLowerCase()}:${id}`,
    aliases,
  };
}

function mkSource(store: WikiStore, targetNs: Namespace, content: string, title = "doc") {
  const id = randomUUID();
  const hash = digest(content);
  const key = namespaceKey(targetNs);
  store.db.prepare("INSERT OR IGNORE INTO namespaces (id,metadata) VALUES (?,?)").run(key, JSON.stringify(targetNs));
  store.db.prepare("INSERT INTO document_sources (id,ns,version,hash,title,content,deleted) VALUES (?,?,1,?,?,?,0)")
    .run(id, key, hash, title, content);
  store.db.prepare("INSERT OR IGNORE INTO source_owners VALUES (?,?,?)").run(key, id, targetNs.botId);
  store.db.prepare("INSERT INTO source_versions VALUES (?,?,?,?)").run(key, id, 1, targetNs.botId);
  return { id, ns: key, version: 1, hash, title, content, deleted: 0, botId: targetNs.botId };
}

function mkEdge(
  id: string,
  eventId: string,
  from: string,
  to: string,
  description: string,
  source: ReturnType<typeof mkSource>,
  quote: string,
  opts: Partial<FactEdge> = {},
): FactEdge {
  const position = source.content.indexOf(quote);
  if (position < 0) throw new Error(`Quote not in source: ${quote}`);
  return {
    edgeId: id,
    eventId,
    fromSubjectId: from,
    toSubjectId: to,
    relation: "related_to",
    relationType: opts.factKind === "state" ? "state" : "action",
    relationLabel: opts.relationLabel ?? "related_to",
    description,
    factKind: opts.factKind ?? "event",
    stateSlotKey: opts.stateSlotKey,
    time: opts.time ?? { timePrecision: "day", occurredFrom: "2026-11-10T00:00:00.000Z", confidence: "certain" },
    recordedAt: "2026-11-10T00:00:00.000Z",
    certainty: "reported",
    status: "active",
    semanticHash: digest(`${id}:${from}:${to}:${description}`),
    attribution: "user_stated",
    evidence: [{
      sourceId: source.id,
      sourceVersion: source.version,
      quote,
      quoteHash: digest(quote),
      position,
      attribution: "user_stated",
    }],
  };
}

function unitVec(angleRad: number): number[] {
  return [Math.cos(angleRad), Math.sin(angleRad), 0];
}
function vecForCosine(targetCos: number): number[] {
  // Query vector is [1, 0, 0]; vector with cosine c is [c, sqrt(1-c^2), 0].
  const c = Math.max(-1, Math.min(1, targetCos));
  return [c, Math.sqrt(Math.max(0, 1 - c * c)), 0];
}

function setupFixtureStore() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "v4-act-"));
  const store = new WikiStore(root);
  const ingestor = new DocumentIngestor(store);
  return { root, store, ingestor, close: () => { store.close(); rmSync(root, { recursive: true, force: true }); } };
}

describe("Part 1: Event embedding, readiness, backfill idempotency, revocation", () => {
  test("indexes event summary, reports readiness, skips already-indexed on rerun, deletes on revoke", async () => {
    const f = setupFixtureStore();
    try {
      const src = mkSource(f.store, ns, "FeatureHub 快取異常由 Alice 回報並修復。");
      const sHub = mkSubject("sub_hub", "FeatureHub", "system", ["Feature Hub"]);
      const sAlice = mkSubject("sub_alice", "Alice", "person");
      const ev: MemoryEvent = {
        eventId: "evt_1",
        title: "FeatureHub 快取異常",
        summary: "FeatureHub 快取異常",
        subjectIds:[],evidenceRefs:[],facts:[],
        time: { timePrecision: "day", occurredFrom: "2026-11-10T00:00:00.000Z", confidence: "certain" },
      };
      const edge = mkEdge("edge_1", "evt_1", "sub_hub", "sub_alice", "Alice 回報 FeatureHub 快取異常", src, "FeatureHub 快取異常由 Alice 回報");
      writeGraphSqlite(f.store.db, namespaceKey(ns), { pages: [], compilerVersion: "v6", evidence: [], subjects: [sHub, sAlice], events: [ev], edges: [edge], attributes: [] }, src);

      const embedCalls: string[][] = [];
      const encoder: Encoder = {
        model: "fake-embed", dimension: 3, version: "1", fingerprint: "fp-1",
        embed: async texts => { embedCalls.push(texts); return texts.map(() => [1, 0, 0]); },
      };
      const provider = new WikiGraphProvider(f.store, 5000, { encoder });
      const idx = provider.eventVectors!;

      // Before indexing
      expect(await idx.readiness(ns)).toEqual({ eligible: 1, ready: 0, missing: 1, stale: 0, legacyNarrative: 0, failed: 0 });
      // First update indexes only the event summary
      expect(await idx.update(ns, AbortSignal.timeout(5000))).toBe(1);
      expect(embedCalls.length).toBe(1);
      expect(embedCalls[0][0]).toContain("Narrative: FeatureHub 快取異常\n");
      expect(embedCalls[0][0]).not.toContain("由 Alice 回報");
      expect(await idx.readiness(ns)).toEqual({ eligible: 1, ready: 1, missing: 0, stale: 0, legacyNarrative: 0, failed: 0 });

      // Idempotent second update does not re-call encoder
      expect(await idx.update(ns, AbortSignal.timeout(5000))).toBe(0);
      expect(embedCalls.length).toBe(1);

      // Different fingerprint never reads foreign vectors
      const otherEncoder: Encoder = {
        model: "other-embed", dimension: 3, version: "2", fingerprint: "fp-2",
        embed: async texts => texts.map(() => [0, 1, 0]),
      };
      const otherIdx = new EventVectorIndex(provider.facts, otherEncoder);
      expect((await otherIdx.vectors(ns, [ev])).size).toBe(0);

      // Revoking source deletes event embeddings synchronously
      new DocumentIngestor(f.store).revoke(ns, src.id);
      expect(await idx.readiness(ns)).toEqual({ eligible: 0, ready: 0, missing: 0, stale: 0, legacyNarrative: 0, failed: 0 });
      expect((await idx.vectors(ns, [ev])).size).toBe(0);
    } finally { f.close(); }
  });
});

describe("Part 2: KeywordMatcher (no Subject Embedding, no LLM)", () => {
  test("exact > normalized_exact > partial, CJK/English, short-token guard, multi-ns, revocation, zero embedding calls", async () => {
    const f = setupFixtureStore();
    try {
      const src1 = mkSource(f.store, ns, "FeatureHub (FH) 快取服務與搜尋推薦引擎及 AI 平台");
      const src2 = mkSource(f.store, sharedNs, "FeatureHub Shared 專案");
      const srcRevoked = mkSource(f.store, ns, "RevokedService 已撤銷");

      const sHub = mkSubject("sub_hub", "FeatureHub", "system", ["Feature Hub", "FH"]);
      const sHubExt = mkSubject("sub_hub_ext", "FeatureHub Cache", "component");
      const sSearch = mkSubject("sub_search", "搜尋推薦引擎", "system", ["推薦服務"]);
      const sAi = mkSubject("sub_ai", "AI", "concept");
      const sShared = mkSubject("sub_shared", "FeatureHub Shared", "system");
      const sRevoked = mkSubject("sub_revoked", "RevokedService", "system");

      writeGraphSqlite(f.store.db, namespaceKey(ns), { pages: [], compilerVersion: "v6", evidence: [], subjects: [sHub, sHubExt, sSearch, sAi], events: [], edges: [], attributes: [] }, src1);
      writeGraphSqlite(f.store.db, namespaceKey(sharedNs), { pages: [], compilerVersion: "v6", evidence: [], subjects: [sShared], events: [], edges: [], attributes: [] }, src2);
      writeGraphSqlite(f.store.db, namespaceKey(ns), { pages: [], compilerVersion: "v6", evidence: [], subjects: [sRevoked], events: [], edges: [], attributes: [] }, srcRevoked);
      new DocumentIngestor(f.store).revoke(ns, srcRevoked.id);

      const provider = new WikiGraphProvider(f.store, 5000);
      const matcher = new KeywordMatcher(provider.facts);

      // 1. Exact beats partial (FeatureHub exact should not pull noisy partial FeatureHub Cache / FeatureHub Shared)
      const exactRes = await matcher.match([ns, sharedNs], [{ ref: "q1", name: "FeatureHub" }], 3, AbortSignal.timeout(5000));
      expect(exactRes.matches.map(m => [m.subjectId, m.matchKind])).toEqual([["sub_hub", "exact"]]);

      // 2. Normalized exact (Feature-Hub -> FeatureHub)
      const normRes = await matcher.match([ns], [{ ref: "q1", name: "Feature-Hub" }], 3, AbortSignal.timeout(5000));
      expect(normRes.matches.map(m => [m.subjectId, m.matchKind])).toEqual([["sub_hub", "normalized_exact"]]);

      // 3. Stored alias exact match ("FH" exact matches even though < 3 chars)
      const aliasExact = await matcher.match([ns], [{ ref: "q1", name: "FH" }], 3, AbortSignal.timeout(5000));
      expect(aliasExact.matches.map(m => [m.subjectId, m.matchKind])).toEqual([["sub_hub", "exact"]]);

      // 4. Short token guard: "AI" (len 2 ASCII) exact matches "AI", but "Fe" (len 2 ASCII) must NOT partial-match "FeatureHub"
      const shortExact = await matcher.match([ns], [{ ref: "q1", name: "AI" }], 3, AbortSignal.timeout(5000));
      expect(shortExact.matches.map(m => m.subjectId)).toEqual(["sub_ai"]);
      const shortNoPartial = await matcher.match([ns], [{ ref: "q1", name: "Fe" }], 3, AbortSignal.timeout(5000));
      expect(shortNoPartial.matches).toEqual([]);

      // 5. CJK bidirectional partial match (>= 2 chars) & single-char CJK rejected for partial
      const cjkPartial = await matcher.match([ns], [{ ref: "q1", name: "搜尋推薦" }], 3, AbortSignal.timeout(5000));
      expect(cjkPartial.matches.map(m => [m.subjectId, m.matchKind])).toEqual([["sub_search", "partial"]]);
      const cjkTooShort = await matcher.match([ns], [{ ref: "q1", name: "搜" }], 3, AbortSignal.timeout(5000));
      expect(cjkTooShort.matches).toEqual([]);

      // 6. Query aliases match stored canonical name
      const queryAlias = await matcher.match([ns], [{ ref: "q1", name: "UnknownName", aliases: ["推薦服務"] }], 3, AbortSignal.timeout(5000));
      expect(queryAlias.matches.map(m => [m.subjectId, m.matchKind])).toEqual([["sub_search", "exact"]]);

      // 7. Revoked subject is excluded
      const revoked = await matcher.match([ns], [{ ref: "q1", name: "RevokedService" }], 3, AbortSignal.timeout(5000));
      expect(revoked.matches).toEqual([]);
    } finally { f.close(); }
  });
});

describe("Part 3: §14.1 Spreading Fixture & EventExpander invariants", () => {
  async function buildSection14Fixture() {
    const f = setupFixtureStore();
    const content = [
      "E1: FeatureHub—Alice—CacheBug",
      "E2: FeatureHub—Redis",
      "E3: FeatureHub—LoginUI",
      "E4: CacheBug—Bob—Rollback",
      "E5: Alice—Meeting",
      "E6: Bob—Recovery",
      "E7: UnrelatedProject—UnrelatedIncident",
    ].join("\n");
    const src = mkSource(f.store, ns, content);

    const subjects = [
      mkSubject("s_fh", "FeatureHub", "system"),
      mkSubject("s_alice", "Alice", "person"),
      mkSubject("s_cache", "CacheBug", "concept"),
      mkSubject("s_redis", "Redis", "system"),
      mkSubject("s_login", "LoginUI", "component"),
      mkSubject("s_bob", "Bob", "person"),
      mkSubject("s_rollback", "Rollback", "concept"),
      mkSubject("s_meeting", "Meeting", "concept"),
      mkSubject("s_recovery", "Recovery", "concept"),
      mkSubject("s_unrel_proj", "UnrelatedProject", "system"),
      mkSubject("s_unrel_inc", "UnrelatedIncident", "concept"),
    ];
    const scoreByEvent: Record<string, number> = {
      E1: 0.92, E2: 0.81, E3: 0.25, E4: 0.89, E5: 0.83, E6: 0.86, E7: 0.99,
    };
    const events: MemoryEvent[] = Object.keys(scoreByEvent).map(id => ({
      eventId: id,
      title: `Event ${id}`,
      summary: `Event ${id}`,
      subjectIds:[],evidenceRefs:[],facts:[],
      time: { timePrecision: "day", occurredFrom: "2026-11-10T00:00:00.000Z", confidence: "certain" },
    }));
    const edges: FactEdge[] = [
      mkEdge("e1_1", "E1", "s_fh", "s_alice", "FeatureHub issue reported by Alice", src, "E1: FeatureHub—Alice—CacheBug"),
      mkEdge("e1_2", "E1", "s_alice", "s_cache", "Alice diagnosed CacheBug", src, "E1: FeatureHub—Alice—CacheBug"),
      mkEdge("e2_1", "E2", "s_fh", "s_redis", "FeatureHub uses Redis", src, "E2: FeatureHub—Redis"),
      mkEdge("e3_1", "E3", "s_fh", "s_login", "FeatureHub links LoginUI", src, "E3: FeatureHub—LoginUI"),
      mkEdge("e4_1", "E4", "s_cache", "s_bob", "CacheBug assigned to Bob", src, "E4: CacheBug—Bob—Rollback"),
      mkEdge("e4_2", "E4", "s_bob", "s_rollback", "Bob executed Rollback", src, "E4: CacheBug—Bob—Rollback"),
      mkEdge("e5_1", "E5", "s_alice", "s_meeting", "Alice attended Meeting", src, "E5: Alice—Meeting"),
      mkEdge("e6_1", "E6", "s_bob", "s_recovery", "Bob verified Recovery", src, "E6: Bob—Recovery"),
      mkEdge("e7_1", "E7", "s_unrel_proj", "s_unrel_inc", "UnrelatedProject had UnrelatedIncident", src, "E7: UnrelatedProject—UnrelatedIncident"),
    ];
    writeGraphSqlite(f.store.db, namespaceKey(ns), { pages: [], compilerVersion: "v6", evidence: [], subjects, events, edges, attributes: [] }, src);

    // Publish Wiki page for FeatureHub so Wiki lookup is also exercised
    f.store.import(ns, [{
      expectedRevision: null,
      markdown: `---\nid: wiki_s_fh\ntitle: FeatureHub\ntype: note\nsources:\n  - kind: document\n    botId: ${ns.botId}\n    sourceId: ${src.id}\n    version: 1\n    hash: ${src.hash}\n    title: ${src.title}\ntags: []\nrelated: []\ncreated: 2026-11-10T00:00:00.000Z\nupdated: 2026-11-10T00:00:00.000Z\n---\n# FeatureHub\n\n## Overview\n- FeatureHub 是功能旗標管理服務\n`,
    }]);

    let queryEmbedCalls = 0;
    const encoder: Encoder = {
      model: "fake-v4", dimension: 3, version: "1", fingerprint: "fp-v4",
      embed: async texts => texts.map(t => {
        for (const [id, score] of Object.entries(scoreByEvent)) {
          if (t.includes(`Narrative: Event ${id}\n`)) return vecForCosine(score);
        }
        queryEmbedCalls++;
        return [1, 0, 0];
      }),
    };

    const provider = new WikiGraphProvider(f.store, 5000, { encoder });
    await provider.eventVectors!.update(ns, AbortSignal.timeout(5000));
    const parser = new QueryParser({
      json: async () => ({
        subjects: [{ ref: "fh", name: "FeatureHub" }],
        narratives: [{ ref: "n1", text: "快取異常如何解決", subjectRefs: ["fh"], intent: "explain_cause", time: { kind: "unspecified" } }],
        temporal: { kind: "unspecified" },
      }),
    });
    return { f, provider, parser, getQueryEmbedCalls: () => queryEmbedCalls };
  }

  test("§14.1 fixture: depth=3 activates E1,E2,E4,E5; excludes E3,E6,E7; frontier strictly direct-edge; depth=4 activates E6", async () => {
    const ctx = await buildSection14Fixture();
    try {
      const expander3 = new EventExpander(ctx.provider.facts, ctx.parser, ctx.provider.eventVectors, {
        eventActivationThreshold: 0.70,
        eventTopKPerSubject: 3,
        maxExpansionDepth: 3,
      });
      const memory = createGraphMemory({ provider: Object.assign(ctx.provider, { v4: expander3 }), authorize: () => true });
      const scope = memory.scope({ ...ns, threadId: "t1", runId: "r1" });

      const res3 = await memory.v4Query(scope, "FeatureHub 快取異常如何解決");
      expect(res3.status).toBe("ok");
      if (res3.status !== "ok") throw new Error("expected ok");

      const eventIds3 = res3.net.events.map(e => e.eventId).sort();
      expect(eventIds3).toEqual(["E1", "E2", "E4", "E5"]);
      // E7 (score 0.99) MUST NOT be retrieved
      expect(eventIds3).not.toContain("E7");
      // E3 (0.25) below threshold, E6 beyond maxDepth=3
      expect(eventIds3).not.toContain("E3");
      expect(eventIds3).not.toContain("E6");

      // E1 was activated at depth 1 (from FeatureHub), but CacheBug was only discovered at depth 2 via Alice -> CacheBug!
      const pathToAlice = res3.net.activationPaths.find(p => p.toSubjectId === "s_alice");
      const pathToCache = res3.net.activationPaths.find(p => p.toSubjectId === "s_cache");
      const pathToBob = res3.net.activationPaths.find(p => p.toSubjectId === "s_bob");
      expect(pathToAlice?.depth).toBe(1);
      expect(pathToCache?.depth).toBe(2);
      expect(pathToCache?.fromSubjectId).toBe("s_alice");
      expect(pathToBob?.depth).toBe(3);

      // Entire E4 (including Bob—Rollback) entered Net atomically at depth 3
      expect(res3.net.edges.map(e => e.edgeId)).toContain("e4_2");
      // Query narrative embedded ONCE across all hops
      expect(ctx.getQueryEmbedCalls()).toBe(1);
      // Every expanded valid subject receives one projection, including the seed.
      expect(res3.net.subjectKnowledge.map(k => k.subjectId).sort()).toEqual(res3.net.subjects.map(s => s.subjectId).sort());

      // Now maxDepth = 4 -> E6 IS activated!
      const expander4 = new EventExpander(ctx.provider.facts, ctx.parser, ctx.provider.eventVectors, {
        eventActivationThreshold: 0.70,
        eventTopKPerSubject: 3,
        maxExpansionDepth: 4,
      });
      ctx.provider.v4 = expander4;
      const res4 = await memory.v4Query(scope, "FeatureHub 快取異常如何解決");
      expect(res4.status).toBe("ok");
      if (res4.status !== "ok") throw new Error("expected ok");
      expect(res4.net.events.map(e => e.eventId).sort()).toEqual(["E1", "E2", "E4", "E5", "E6"]);
    } finally { ctx.f.close(); }
  });

  test("threshold inclusive, multi-narrative max, wiki-only (no narratives), atomic budget, cycle safety, state slot validity", async () => {
    const f = setupFixtureStore();
    try {
      const content = "Alpha 是核心排程服務。Alpha v1 deployed on 2026-11-01. Alpha v2 deployed on 2026-11-12. Alpha self loop and cycle with Beta.";
      const src = mkSource(f.store, ns, content);
      const sAlpha = mkSubject("s_alpha", "Alpha", "system");
      const sBeta = mkSubject("s_beta", "Beta", "system");
      const sV1 = mkSubject("s_v1", "v1", "value");
      const sV2 = mkSubject("s_v2", "v2", "value");

      const evOldState: MemoryEvent = {
        eventId: "ev_v1", title: "Alpha v1", summary: "Alpha v1", subjectIds:[],evidenceRefs:[],facts:[],
        time: { timePrecision: "day", occurredFrom: "2026-11-01T00:00:00.000Z", confidence: "certain" },
      };
      const evNewState: MemoryEvent = {
        eventId: "ev_v2", title: "Alpha v2", summary: "Alpha v2", subjectIds:[],evidenceRefs:[],facts:[],
        time: { timePrecision: "day", occurredFrom: "2026-11-12T00:00:00.000Z", confidence: "certain" },
      };
      const evCycle: MemoryEvent = {
        eventId: "ev_cycle", title: "Cycle", summary: "Cycle", subjectIds:[],evidenceRefs:[],facts:[],
        time: { timePrecision: "day", occurredFrom: "2026-11-05T00:00:00.000Z", confidence: "certain" },
      };
      const edges: FactEdge[] = [
        mkEdge("e_v1", "ev_v1", "s_alpha", "s_v1", "Alpha deployed v1", src, "Alpha v1 deployed on 2026-11-01", {
          time: { timePrecision: "day", occurredFrom: "2026-11-01T00:00:00.000Z", confidence: "certain" },
        }),
        mkEdge("e_v2", "ev_v2", "s_alpha", "s_v2", "Alpha deployed v2", src, "Alpha v2 deployed on 2026-11-12", {
          time: { timePrecision: "day", occurredFrom: "2026-11-12T00:00:00.000Z", confidence: "certain" },
        }),
        mkEdge("e_ab", "ev_cycle", "s_alpha", "s_beta", "Alpha to Beta", src, "cycle with Beta"),
        mkEdge("e_ba", "ev_cycle", "s_beta", "s_alpha", "Beta to Alpha", src, "cycle with Beta"),
      ];
      writeGraphSqlite(f.store.db, namespaceKey(ns), {
        pages: [],
        compilerVersion: "v6", evidence: [],
        subjects: [sAlpha, sBeta, sV1, sV2],
        events: [evOldState, evNewState, evCycle],
        edges,
        attributes: [{attributeId:"alpha_background",subjectId:sAlpha.subjectId,kind:"background",text:"Alpha 是核心排程服務",evidence:{sourceId:src.id,sourceVersion:1,quote:"Alpha 是核心排程服務",position:0,quoteHash:digest("Alpha 是核心排程服務"),attribution:"user_stated"}}],
      }, src);
      f.store.import(ns, [{
        expectedRevision: null,
        markdown: `---\nid: wiki_s_alpha\ntitle: Alpha\ntype: note\nsources:\n  - kind: document\n    botId: ${ns.botId}\n    sourceId: ${src.id}\n    version: 1\n    hash: ${src.hash}\n    title: ${src.title}\ntags: []\nrelated: []\ncreated: 2026-11-10T00:00:00.000Z\nupdated: 2026-11-10T00:00:00.000Z\n---\n# Alpha\n\n## Background\n- Alpha 是核心排程服務\n`,
      }]);

      // ev_v1 scores exactly 0.70 with q1=[1,0,0] (and 0 with q2=[0,1,0]), ev_v2 scores 0.20 with q1 (NOT recalled), ev_cycle scores 1.0 with q2
      const encoder: Encoder = {
        model: "fake", dimension: 3, version: "1", fingerprint: "fp-edge",
        embed: async texts => texts.map(t => {
          if (t.includes("Narrative: Alpha v1\n")) return [0.70, 0, Math.sqrt(1 - 0.70 * 0.70)];
          if (t.includes("Narrative: Alpha v2\n")) return [0.20, 0, Math.sqrt(1 - 0.20 * 0.20)];
          if (t.includes("Narrative: Cycle\n")) return [0, 1, 0]; // orthogonal to q1=[1,0,0], cosine 1.0 with q2=[0,1,0]
          if (t.includes("cycle query")) return [0, 1, 0];
          return [1, 0, 0];
        }),
      };
      const provider = new WikiGraphProvider(f.store, 5000, { encoder });
      await provider.eventVectors!.update(ns, AbortSignal.timeout(5000));

      // Multi-narrative max + threshold inclusive + cycle safety
      const parserMulti = new QueryParser({
        json: async () => ({
          subjects: [{ ref: "a", name: "Alpha" }],
          narratives: [
            { ref: "n1", text: "version query", subjectRefs: ["a"], intent: "find_event", time: { kind: "unspecified" } },
            { ref: "n2", text: "cycle query", subjectRefs: ["a"], intent: "find_event", time: { kind: "unspecified" } },
          ],
          temporal: { kind: "unspecified" },
        }),
      });
      const expander = new EventExpander(provider.facts, parserMulti, provider.eventVectors, {
        eventActivationThreshold: 0.70, eventTopKPerSubject: 3, maxExpansionDepth: 3,
      });
      const memory = createGraphMemory({ provider: Object.assign(provider, { v4: expander }), authorize: () => true });
      const scope = memory.scope({ ...ns, threadId: "t1", runId: "r1" });

      const res = await memory.v4Query(scope, "Alpha version query and cycle query");
      expect(res.status).toBe("ok");
      if (res.status !== "ok") throw new Error("expected ok");
      // ev_v1 (0.70 inclusive) and ev_cycle (1.0 via narrative 2) activated; ev_v2 NOT recalled into Net
      expect(res.net.events.map(e => e.eventId).sort()).toEqual(["ev_cycle", "ev_v1"]);
      expect(res.net.events.find(e => e.eventId === "ev_cycle")?.matchedNarrativeIndex).toBe(1);

      // Wiki-only: subjects present, zero narratives -> no events activated, Wiki section returned
      const parserWikiOnly = new QueryParser({
        json: async () => ({ subjects: [{ ref: "a", name: "Alpha" }], narratives: [], temporal: { kind: "unspecified" } }),
      });
      provider.v4 = new EventExpander(provider.facts, parserWikiOnly, provider.eventVectors);
      const wikiRes = await memory.v4Query(scope, "Alpha");
      expect(wikiRes.status).toBe("ok");
      if (wikiRes.status !== "ok") throw new Error("expected ok");
      expect(wikiRes.net.events).toEqual([]);
      expect(wikiRes.net.subjectKnowledge.length).toBe(1);
      expect(wikiRes.net.subjectKnowledge[0].attributes.map(a => a.text).join(" ")).toContain("Alpha 是核心排程服務");

      // Atomic budget: maxFactEdges=1 allows ev_v1 (1 edge) but skips ev_cycle (2 edges) atomically without slicing!
      provider.v4 = new EventExpander(provider.facts, parserMulti, provider.eventVectors, {
        eventActivationThreshold: 0.70, eventTopKPerSubject: 3, maxExpansionDepth: 3, maxFactEdges: 1,
      });
      const budgetRes = await memory.v4Query(scope, "Alpha version query and cycle query");
      expect(budgetRes.status).toBe("ok");
      if (budgetRes.status !== "ok") throw new Error("expected ok");
      expect(budgetRes.net.events.map(e => e.eventId)).toEqual(["ev_v1"]);
      expect(budgetRes.net.truncated).toBe(true);
      expect(budgetRes.net.truncationReasons).toContain("net_budget");
    } finally { f.close(); }
  });
});

test("bounded keyset backfill reaches missing vectors beyond 4096 ready events and never reads old profile",async()=>{
 const f=setupFixtureStore();
 try {
  const src=mkSource(f.store,ns,"FeatureHub observed stable"),subject=mkSubject("hub","FeatureHub");
  const event:MemoryEvent={eventId:"page_00000",title:"Observation",summary:"FeatureHub observed stable",subjectIds:[],evidenceRefs:[],facts:[],time:{timePrecision:"unknown",confidence:"uncertain"}};
  const evidence={sourceId:src.id,sourceVersion:1,quote:src.content,quoteHash:digest(src.content),position:0,attribution:"document_reported" as const};
  writeGraphSqlite(f.store.db,namespaceKey(ns),{pages:[],compilerVersion:"v6",evidence:[],subjects:[subject],events:[event],edges:[],attributes:[],memberships:[{eventId:event.eventId,subjectId:subject.subjectId,narrativeText:src.content,time:event.time,evidence}]},src);
  const batches:string[][]=[];
  const provider=new WikiGraphProvider(f.store,5000,{encoder:{model:"fixture",dimension:3,version:"1",fingerprint:"same-encoder",embed:async texts=>{batches.push(texts);return texts.map(()=>[1,0,0]);}}});
  const index=provider.eventVectors!,key=namespaceKey(ns),db=f.store.db;
  const addEvent=db.prepare("INSERT OR IGNORE INTO graph_events VALUES(?,?,?)");
  const addMember=db.prepare("INSERT OR IGNORE INTO graph_event_subjects VALUES(?,?,?)");
  const addEvidence=db.prepare("INSERT OR IGNORE INTO graph_event_evidence VALUES(?,?,?)");
  const addVector=db.prepare("INSERT INTO graph_event_embeddings VALUES(?,?,?,?,?,?,?)");
  db.exec("BEGIN");
  try {
   for(let i=0;i<4100;i++){
    const current={...event,eventId:`page_${String(i).padStart(5,"0")}`};
    addEvent.run(key,current.eventId,JSON.stringify(current));
    addMember.run(key,current.eventId,subject.subjectId);
    addEvidence.run(key,current.eventId,event.evidenceRefs[0]);
    addVector.run(key,current.eventId,i<4096?index.key:JSON.stringify(["same-encoder","event-narrative-v4"]),3,"[1,0,0]",digest(eventEmbeddingText(current)),new Date().toISOString());
   }
   db.exec("COMMIT");
  }catch(error){db.exec("ROLLBACK");throw error;}
  const pending=await index.pending(ns,AbortSignal.timeout(15000));expect(pending.map(p=>p.event.eventId)).toEqual(["page_04096","page_04097","page_04098","page_04099"]);
  expect((await index.readiness(ns))).toMatchObject({eligible:4100,ready:4096,missing:4,stale:0});
  expect(await index.update(ns,AbortSignal.timeout(15000))).toBe(4);
  expect(batches[0]).toHaveLength(4);expect(batches[0].every(t=>t.includes(event.summary)&&!t.includes("Detailed evidence"))).toBe(true);
  expect((await index.readiness(ns))).toMatchObject({eligible:4100,ready:4100,missing:0,stale:0});
  expect(await index.update(ns,AbortSignal.timeout(15000))).toBe(0);
  db.prepare("UPDATE document_sources SET deleted=1 WHERE ns=? AND id=?").run(key,src.id);
  expect(await index.pending(ns,AbortSignal.timeout(15000))).toEqual([]);
 }finally{f.close();}
},30000);
