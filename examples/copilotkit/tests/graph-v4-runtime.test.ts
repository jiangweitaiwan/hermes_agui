import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { describe, expect, test } from "vitest";
import { WikiStore, digest, namespaceKey } from "../server/graph/wiki-store";
import { DocumentIngestor } from "../server/graph/ingest-queue";
import { WikiGraphProvider, loadWiki } from "../server/graph/provider";
import { writeGraphSqlite } from "../server/graph/v2-store";
import { EventExpander } from "../server/graph/event-expander";
import { QueryParser } from "../server/graph/query-parser";
import { RetrievalConfig } from "../server/graph/query-config";
import { VectorIndex, type Encoder } from "../server/graph/embedding";
import { createGraphMemory } from "../server/graph-memory";
import { MemoryPlanner, extractRecentTurns } from "../server/memory/planner";
import { V4Storyteller } from "../server/memory/v4-storyteller";
import { V4Orchestrator, type V4Trace } from "../server/memory/v4-orchestrator";
import { RuntimeMemoryManager } from "../server/memory/runtime-memory-manager";
import { MemoryRetriever } from "../server/memory/retriever";
import { ContextAssembler } from "../server/memory/assembler";
import { RuntimeMemoryMiddleware } from "../server/memory/middleware";
import { prepareRunInput } from "../server/memory/pipeline";
import { candidate, deployedTaskContract, hash, verifySnapshot, type ControlPolicy } from "../server/llm/control-contract";
import type { Namespace } from "../server/graph/types";
import type { FactEdge, MemoryEvent, Subject } from "../server/graph/v2-types";

const ns: Namespace = { principal: "alice", projectId: "proj-1", botId: "bot-a", visibility: "bot_private" };

function buildRuntimeFixture() {
  const root = mkdtempSync(join(realpathSync(tmpdir()), "v4-rt-"));
  const store = new WikiStore(root);
  new DocumentIngestor(store);
  const content = "FeatureHub 快取異常由 Alice 回報並由 Bob 回滾。";
  const srcId = randomUUID();
  const srcHash = digest(content);
  const key = namespaceKey(ns);
  store.db.prepare("INSERT OR IGNORE INTO namespaces (id,metadata) VALUES (?,?)").run(key, JSON.stringify(ns));
  store.db.prepare("INSERT INTO document_sources (id,ns,version,hash,title,content,deleted) VALUES (?,?,1,?,?,?,0)")
    .run(srcId, key, srcHash, "incident", content);
  store.db.prepare("INSERT OR IGNORE INTO source_owners VALUES (?,?,?)").run(key, srcId, ns.botId);
  store.db.prepare("INSERT INTO source_versions VALUES (?,?,?,?)").run(key, srcId, 1, ns.botId);
  const src = { id: srcId, ns: key, version: 1, hash: srcHash, title: "incident", content, deleted: 0, botId: ns.botId };

  const sHub: Subject = { subjectId: "s_hub", canonicalName: "FeatureHub", type: "system", wikiPageId: "wiki_s_hub", sectionKey: "sec_hub", identityKey: "system:featurehub", aliases: [] };
  const sAlice: Subject = { subjectId: "s_alice", canonicalName: "Alice", type: "person", wikiPageId: "wiki_s_alice", sectionKey: "sec_alice", identityKey: "person:alice", aliases: [] };
  const ev: MemoryEvent = {
    eventId: "evt_cache", title: "快取異常", summary: "快取異常", narrative: "FeatureHub 快取異常由 Alice 回報",
    time: { timePrecision: "day", occurredFrom: "2026-11-10T00:00:00.000Z", confidence: "certain" },
  };
  const edge: FactEdge = {
    edgeId: "edge_1", eventId: "evt_cache", fromSubjectId: "s_alice", toSubjectId: "s_hub",
    relation: "reported_issue", relationType: "action", relationLabel: "reported_issue",
    description: "Alice 回報 FeatureHub 快取異常", factKind: "event",
    time: { timePrecision: "day", occurredFrom: "2026-11-10T00:00:00.000Z", confidence: "certain" },
    recordedAt: "2026-11-10T00:00:00.000Z", certainty: "reported", status: "active",
    semanticHash: digest("edge_1"), attribution: "user_stated",
    evidence: [{ sourceId: srcId, sourceVersion: 1, quote: content, quoteHash: digest(content), position: 0, attribution: "user_stated" }],
  };
  writeGraphSqlite(store.db, key, { subjects: [sHub, sAlice], events: [ev], edges: [edge], attributes: [] }, src);
  store.import(ns, [{
    expectedRevision: null,
    markdown: `---\nid: wiki_s_hub\ntitle: FeatureHub\ntype: note\nsources:\n  - kind: document\n    botId: ${ns.botId}\n    sourceId: ${srcId}\n    version: 1\n    hash: ${srcHash}\n    title: incident\ntags: []\nrelated: []\ncreated: 2026-11-10T00:00:00.000Z\nupdated: 2026-11-10T00:00:00.000Z\n---\n# FeatureHub\n\n## Overview\n- FeatureHub 是功能旗標管理服務\n`,
  }]);

  const encoder: Encoder = {
    model: "fake", dimension: 3, version: "1", fingerprint: "fp-rt",
    embed: async texts => texts.map(() => [1, 0, 0]),
  };
  const provider = new WikiGraphProvider(store, 5000, { vectors: new VectorIndex(store, encoder) });
  return { root, store, provider, srcId, close: () => { store.close(); rmSync(root, { recursive: true, force: true }); } };
}

describe("Part 4: Planner, Storyteller, Dual-section Context, Revalidation & Config", () => {
  test("Planner skip/timeout/invalid fail-open without calling Parser/Expander/V2 fallback; resume guard works", async () => {
    const f = buildRuntimeFixture();
    try {
      await f.provider.eventVectors!.update(ns, AbortSignal.timeout(5000));
      let parserCalls = 0, v2QueryCalls = 0;
      const origQuery = f.provider.query.bind(f.provider);
      f.provider.query = async (...args) => { v2QueryCalls++; return origQuery(...args); };

      const parser = new QueryParser({
        json: async () => {
          parserCalls++;
          return { subjects: [{ ref: "fh", name: "FeatureHub" }], narratives: [{ ref: "n1", text: "快取異常", subjectRefs: ["fh"], intent: "find_event", time: { kind: "unspecified" } }], temporal: { kind: "unspecified" } };
        },
      });
      f.provider.v4 = new EventExpander(f.provider.facts, f.provider.retriever, parser, f.provider.eventVectors);

      // 1. Greeting -> retrieve: false
      const traces: V4Trace[] = [];
      const plannerSkip = new MemoryPlanner({ json: async () => ({ retrieve: false }) });
      const memory = createGraphMemory({ provider: f.provider, authorize: () => true });
      const scope = memory.scope({ ...ns, threadId: "t1", runId: "r1" });
      const manager = new RuntimeMemoryManager(
        new MemoryRetriever(memory),
        new ContextAssembler(),
        undefined,
        new V4Orchestrator(memory, plannerSkip, new V4Storyteller(), 5000, t => traces.push(t)),
      );

      const ctxSkip = await manager.prepare(scope, "你好！");
      expect(ctxSkip).toEqual({ version: 2, records: [] });
      expect(parserCalls).toBe(0);
      expect(v2QueryCalls).toBe(0);
      expect(traces[0].plannerDecision).toBe("skip");

      // 2. Planner invalid output -> fail-open, NO fallback to V2
      const plannerBad = new MemoryPlanner({ json: async () => ({ retrieve: true }) }); // missing query
      const managerBad = new RuntimeMemoryManager(
        new MemoryRetriever(memory),
        new ContextAssembler(),
        undefined,
        new V4Orchestrator(memory, plannerBad, new V4Storyteller(), 5000, t => traces.push(t)),
      );
      const ctxBad = await managerBad.prepare(scope, "上次那個問題呢？");
      expect(ctxBad).toEqual({ version: 2, records: [] });
      expect(parserCalls).toBe(0);
      expect(v2QueryCalls).toBe(0);
      expect(traces.at(-1)?.plannerDecision).toBe("failed");

      // 3. prepareRunInput bypasses memory on resume and extracts recent turns for normal user runs
      const middleware = new RuntimeMemoryMiddleware(manager, memory.scope);
      const resumed = await prepareRunInput("bot-a", {
        memory: { key: "secret", principal: "alice", projectId: "proj-1" },
      } as any, {
        threadId: "t1", runId: "r1", resume: [{ toolCallId: "tc1", result: "ok" }],
        messages: [{ id: "m1", role: "user", content: "hi" }],
      } as any, middleware);
      expect(resumed.forwardedProps).toEqual({});

      const turns = extractRecentTurns([
        { role: "user", content: "我們在看 FeatureHub" },
        { role: "assistant", content: "好的，了解 FeatureHub。" },
        { role: "user", content: "它上次為什麼出問題？" },
      ]);
      expect(turns).toEqual([
        { role: "user", content: "我們在看 FeatureHub" },
        { role: "assistant", content: "好的，了解 FeatureHub。" },
      ]);
    } finally { f.close(); }
  });

  test("End-to-end V4: Planner rewrite -> Parser -> Matcher -> Expander -> Storyteller -> Dual-section Context, invalid ref fallback, revalidation on revoke", async () => {
    const f = buildRuntimeFixture();
    try {
      await f.provider.eventVectors!.update(ns, AbortSignal.timeout(5000));
      let plannerSawHistory: unknown;
      const planner = new MemoryPlanner({
        json: async (_stage, data: any) => {
          plannerSawHistory = data.recentConversation;
          return { retrieve: true, query: "FeatureHub 快取異常" };
        },
      });
      const parser = new QueryParser({
        json: async () => ({
          subjects: [{ ref: "fh", name: "FeatureHub" }],
          narratives: [{ ref: "n1", text: "快取異常", subjectRefs: ["fh"], intent: "find_event", time: { kind: "unspecified" } }],
          temporal: { kind: "unspecified" },
        }),
      });
      const storyteller = new V4Storyteller({
        json: async (_stage, data: any) => ({
          story: "FeatureHub 曾發生快取異常，由 Alice 回報。",
          eventRefs: [data.events[0].ref],
          wikiRefs: [data.wikiBackground[0].ref],
        }),
      });
      f.provider.v4 = new EventExpander(f.provider.facts, f.provider.retriever, parser, f.provider.eventVectors);

      const memory = createGraphMemory({ provider: f.provider, authorize: () => true });
      const scope = memory.scope({ ...ns, threadId: "t1", runId: "r1" });
      const traces: V4Trace[] = [];
      const manager = new RuntimeMemoryManager(
        new MemoryRetriever(memory),
        new ContextAssembler(),
        undefined,
        new V4Orchestrator(memory, planner, storyteller, 5000, t => traces.push(t)),
      );

      const ctx = await manager.prepare(scope, "它之前有什麼問題？", [{ role: "user", content: "看看 FeatureHub" }]);
      expect(plannerSawHistory).toEqual([{ role: "user", content: "看看 FeatureHub" }]);
      expect(ctx.version).toBe(2);
      expect(ctx.records.length).toBe(2);
      // Section 1: Event Story
      expect(ctx.records[0].content).toContain("[Graph Memory — Event Story]");
      expect(ctx.records[0].content).toContain("FeatureHub 曾發生快取異常，由 Alice 回報。");
      expect(ctx.records[0].content).toContain("Events: ev:");
      // Section 2: Verbatim Subject Knowledge
      expect(ctx.records[1].content).toContain("[Graph Memory — Subject Knowledge]");
      expect(ctx.records[1].content).toContain("FeatureHub 是功能旗標管理服務");
      expect(ctx.records[1].content).toContain("Sources: wiki:");
      expect(traces[0].status).toBe("v4_model");

      // Hallucinated eventRef -> deterministic facts fallback (clearly labeled)
      const badStory = new V4Storyteller({
        json: async () => ({ story: "杜撰故事", eventRefs: ["ev:nonexistent"], wikiRefs: [] }),
      });
      const managerFallback = new RuntimeMemoryManager(
        new MemoryRetriever(memory),
        new ContextAssembler(),
        undefined,
        new V4Orchestrator(memory, planner, badStory, 5000),
      );
      const fbCtx = await managerFallback.prepare(scope, "FeatureHub 快取異常");
      expect(fbCtx.records[0].content).toContain("[Deterministic Event Facts — not LLM story]");
      expect(fbCtx.records[0].content).not.toContain("杜撰故事");

      // Source revoked DURING Storyteller execution -> revalidation drops stale story!
      const revokingStory = new V4Storyteller({
        json: async (_stage, data: any) => {
          new DocumentIngestor(f.store).revoke(ns, f.srcId);
          return { story: "不應發布的過期故事", eventRefs: [data.events[0].ref], wikiRefs: [] };
        },
      });
      const managerRevoke = new RuntimeMemoryManager(
        new MemoryRetriever(memory),
        new ContextAssembler(),
        undefined,
        new V4Orchestrator(memory, planner, revokingStory, 5000),
      );
      const revokedCtx = await managerRevoke.prepare(scope, "FeatureHub 快取異常");
      expect(revokedCtx).toEqual({ version: 2, records: [] });
    } finally { f.close(); }
  });

  test("RetrievalConfig v4 validation, loadWiki v4 wiring, and LLM Management prompt publish compatibility", () => {
    // Config defaults to v2, requires queryParser for v4
    expect(RetrievalConfig.parse({}).retrievalMode).toBe("v2");
    expect(() => RetrievalConfig.parse({ retrievalMode: "v4" })).toThrow(/V4 requires explicit queryParser/);
    const parsed = RetrievalConfig.parse({
      retrievalMode: "v4",
      queryParser: { baseUrl: "https://example.com/v1", model: "m", keyEnv: "K" },
    });
    expect(parsed.retrievalMode).toBe("v4");

    // loadWiki configures v4 without configuring v3 structured retriever
    const root = mkdtempSync(join(realpathSync(tmpdir()), "v4-cfg-"));
    const prevKey = process.env.V4_TEST_LLM_KEY;
    process.env.V4_TEST_LLM_KEY = "test-key";
    try {
      const p = loadWiki({
        enabled: true, dataRoot: root, retrievalMode: "v4",
        queryParser: { baseUrl: "https://example.com/v1", model: "m", keyEnv: "V4_TEST_LLM_KEY" },
      }) as WikiGraphProvider;
      expect(p.v4).toBeDefined();
      expect(p.planner).toBeDefined();
      expect(p.v4Storyteller).toBeDefined();
      expect(p.structured).toBeUndefined();
      p.close();
    } finally {
      if (prevKey === undefined) delete process.env.V4_TEST_LLM_KEY;
      else process.env.V4_TEST_LLM_KEY = prevKey;
      rmSync(root, { recursive: true, force: true });
    }

    // LLM Management: v4-planner and v4-story editable prompts publish cleanly & contract includes compatible v3/legacy hashes
    const contract = deployedTaskContract();
    expect(contract.compatibleTaskFingerprints.length).toBe(2);
    const llm = {
      version: 1 as const,
      providers: [{ id: "p1", driver: "openai-compatible" as const, baseUrl: "https://api.example.com/v1", keyEnv: "K", capabilities: ["chat" as const, "structured_output" as const, "embedding" as const] }],
      models: [
        { alias: "agent_primary", provider: "p1", model: "m1", timeoutMs: 5000, maxTokens: 1024, retries: 0, fallback: [] },
        { alias: "graph_parser", provider: "p1", model: "m1", timeoutMs: 5000, maxTokens: 1024, retries: 0, fallback: [] },
        { alias: "graph_matcher", provider: "p1", model: "m1", timeoutMs: 5000, maxTokens: 1024, retries: 0, fallback: [] },
        { alias: "graph_relations", provider: "p1", model: "m1", timeoutMs: 5000, maxTokens: 1024, retries: 0, fallback: [] },
        { alias: "graph_query", provider: "p1", model: "m1", timeoutMs: 5000, maxTokens: 1024, retries: 0, fallback: [] },
        { alias: "graph_story", provider: "p1", model: "m1", timeoutMs: 5000, maxTokens: 1024, retries: 0, fallback: [] },
        { alias: "graph_embedding", provider: "p1", model: "e1", dimension: 2048, version: "1", timeoutMs: 5000, maxTokens: 1024, retries: 0, fallback: [] },
      ],
    };
    const policy: ControlPolicy = { mode: "managed", scope: "deployment", admins: ["admin"], approved: llm };
    const snap = candidate(llm, policy, { "v4-planner": "Prefer retrieving for project history.", "v4-story": "Keep concise." });
    expect(verifySnapshot(snap, hash(snap), policy).tasks["v4-planner"]).toBeDefined();
    expect(verifySnapshot(snap, hash(snap), policy).tasks["v4-story"]).toBeDefined();
  });
});
