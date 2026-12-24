import {v6Fixture} from "./fixtures/v6-contract";
import { afterEach, describe, expect, test } from "vitest";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { WikiStore, namespaceKey } from "../server/graph/wiki-store";
import { DocumentIngestor } from "../server/graph/ingest-queue";
import { WikiCompiler, type CompilerLLM } from "../server/graph/compiler";
import { WikiGraphProvider, loadWiki } from "../server/graph/provider";
import { MemoryEvolution, loadEvolution } from "../server/graph/evolution";
import { RetrievalConfig } from "../server/graph/query-config";
import { EventExpander } from "../server/graph/event-expander";
import { QueryParser } from "../server/graph/query-parser";
import { V4Orchestrator } from "../server/memory/retrieval-orchestrator";
import { V4Storyteller } from "../server/memory/storyteller";
import { RuntimeMemoryManager } from "../server/memory/runtime-memory-manager";
import { ContextAssembler } from "../server/memory/assembler";
import { createGraphMemory } from "../server/graph-memory";
import { taskRegistry } from "../server/llm/config";
import { deployedTaskContract } from "../server/llm/control-contract";
import { migratePromptOverrides } from "../server/llm/control-upgrade";
import { promptRegression } from "../server/llm/prompt-regression";
import { GRAPH_RESET_CONFIRM_PHRASE, resetPostgresGraphDerived, resetSqliteGraphDerived } from "../server/storage/graph-reset";
import type { Encoder } from "../server/graph/embedding";
import type { Namespace } from "../server/graph/types";

const dirs: string[] = [];
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "hermes-cleanup-"));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const ns: Namespace = { principal: "alice", projectId: "proj-clean", visibility: "bot_private", botId: "bot-clean" };

function unitVec(dim: number, index: number): number[] {
  const v = new Array(dim).fill(0);
  v[index % dim] = 1;
  return v;
}

describe("Graph Memory Single Pipeline Cleanup MVP", () => {
  test("T01: rejects legacy graphCompilerVersion, retrievalMode, and v4 config keys", () => {
    const provider = new WikiGraphProvider(new WikiStore(tempDir()));
    try {
      expect(() => loadEvolution(provider, {
        enabled: true,
        graphCompilerVersion: "v2",
        compiler: { baseUrl: "https://example.com/v1", model: "m", keyEnv: "K" },
      })).toThrow();

      expect(() => RetrievalConfig.parse({ retrievalMode: "v3" })).toThrow();
      expect(() => RetrievalConfig.parse({ retrievalMode: "v2" })).toThrow();
      expect(() => RetrievalConfig.parse({ v4: { matcherTopK: 2 } })).toThrow();
      expect(() => RetrievalConfig.parse({ retrieval: { rrfK: 60 } })).toThrow();
      expect(RetrievalConfig.parse({ retrieval: { matcherTopK: 4 } }).retrieval?.matcherTopK).toBe(4);
      expect(() => loadWiki({ enabled: true, dataRoot: tempDir(), retrievalMode: "v2" } as any)).toThrow();
    } finally {
      provider.close();
    }
  });

  test("T05: identity-only Wiki subject surfaces authorized identity knowledge without Storyteller", async () => {
    const store = new WikiStore(tempDir());
    const queue = new DocumentIngestor(store);
    const compilerLLM: CompilerLLM = {
      async json(stage) {
        if (stage === "ingest-parser") {
          return v6Fixture({events:[],
            wikis: [{
              ref: "w1",
              name: "Orion",
              type: "system",
              identity: "Internal telemetry router maintained by Platform team",
              aliases: ["OrionRouter"],
              quote: "Orion is the internal telemetry router maintained by Platform team.",
              attributes: [],
              states: [],
            }],
            narratives: [],
          },{});
        }
        throw new Error(`Unexpected stage ${stage}`);
      },
    };
    const compiler = new WikiCompiler(queue, compilerLLM, 30000);
    const jobId = queue.enqueue(ns, {
      title: "Orion Intro",
      mime: "text/plain",
      content: "Orion is the internal telemetry router maintained by Platform team.",
      idempotencyKey: "orion-1",
    });
    await compiler.runNext(ns);
    expect(queue.status(ns, jobId).state).toBe("completed");

    let storytellerCalled = false;
    const queryLLM: CompilerLLM = {
      async json(stage) {
        if (stage === "retrieve-parser") {
          return { subjects: [{ ref: "s1", name: "Orion" }], narratives: [], temporal: { kind: "unknown" } };
        }
        if (stage === "retrieve-storyteller") {
          storytellerCalled = true;
          return { story: "should not run", eventRefs: [], wikiRefs: [] };
        }
        throw new Error(`Unexpected stage ${stage}`);
      },
    };

    const provider = new WikiGraphProvider(store);
    provider.v4 = new EventExpander(provider.facts, new QueryParser(queryLLM, 5000));
    provider.v4Storyteller = new V4Storyteller(queryLLM, 5000);
    const graph = createGraphMemory({ provider, authorize: () => true });
    const manager = new RuntimeMemoryManager(new V4Orchestrator(graph, provider.v4Storyteller), new ContextAssembler());
    const scope = graph.scope({ principal: ns.principal, projectId: ns.projectId, botId: ns.botId, threadId: "t1", runId: "r1" });

    const ctx = await manager.prepare(scope, "What is Orion?");
    expect(storytellerCalled).toBe(false);
    expect(ctx.records.length).toBe(1);
    expect(ctx.records[0].content).toContain("[Graph Memory — Subject Attributes]");
    expect(ctx.records[0].content).toContain("Orion: Internal telemetry router maintained by Platform team");
    store.close();
  });

  test("T08: normal Ingest indexes only Event embeddings and completes when Dreaming is disabled", async () => {
    const store = new WikiStore(tempDir());
    const embeddedTexts: string[] = [];
    const encoder: Encoder = {
      model: "mock-embed",
      dimension: 8,
      version: "1",
      async embed(texts) {
        embeddedTexts.push(...texts);
        return texts.map((_, i) => unitVec(8, i));
      },
    };
    const provider = new WikiGraphProvider(store, 2000, { encoder });
    const compilerLLM: CompilerLLM = {
      async json(stage) {
        if (stage === "ingest-parser") {
          return v6Fixture({events:[{"ref":"e1","title":"Alice restarted Gateway","summary":"Alice restarted Gateway"}],
            wikis: [
              { ref: "a", name: "Alice", type: "person", quote: "Alice restarted Gateway.", attributes: [], states: [] },
              { ref: "g", name: "Gateway", type: "system", quote: "Alice restarted Gateway.", attributes: [], states: [] },
            ],
            narratives: [{
              ref: "n1",
              text: "Alice restarted Gateway",
              quote: "Alice restarted Gateway.",
              subjectRefs: ["a", "g"],
              eventRef: "e1",
            }],
          },{});
        }
        return {
          edges: [{
            narrativeRef: "n1",
            fromRef: "a",
            toRef: "g",
            relationLabel: "restarted",
            description: "Alice restarted Gateway",
            relationType: "action",
            certainty: "reported",
          }],
        };
      },
    };
    const evolution = new MemoryEvolution(
      { provider, compiler: compilerLLM, dreaming: { enabled: false } },
      () => true,
      () => true,
    );
    expect(evolution.dreaming).toBeUndefined();
    const jobId = await evolution.queue.enqueue(ns, {
      title: "Incident",
      mime: "text/plain",
      content: "Alice restarted Gateway.",
      idempotencyKey: "inc-1",
    });
    await evolution.tick();
    expect((await evolution.queue.status(ns, jobId)).state).toBe("completed");
    expect(embeddedTexts.length).toBe(1);
    expect(embeddedTexts[0]).toContain("Alice restarted Gateway");

    const evCount = (store.db.prepare("SELECT count(*) AS n FROM graph_event_embeddings WHERE ns=?").get(namespaceKey(ns)) as any).n;
    const idCount = (store.db.prepare("SELECT count(*) AS n FROM graph_wiki_identity_embeddings WHERE ns=?").get(namespaceKey(ns)) as any).n;
    expect(evCount).toBe(1);
    expect(idCount).toBe(0);
    // Retired tables do not exist in fresh SQLite schema
    const retired = store.db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name IN ('embeddings','graph_edge_embeddings','graph_compiler_namespaces')").all();
    expect(retired).toHaveLength(0);
    await evolution.close();
    store.close();
  });

  test("T09: current LLM contract, Python JSON sync, prompt override migration & conflict fail-fast", () => {
    const taskIds = Object.keys(taskRegistry).sort();
    expect(taskIds).toEqual([
      "dreaming-rewriter",
      "dreaming-verifier",

      "ingest-parser",
      "retrieve-parser",
      "retrieve-storyteller",
    ]);
    expect(taskRegistry["dreaming-verifier"].role).toBe("graph_matcher");
    expect(promptRegression().passed).toBe(true);

    const contract = deployedTaskContract();
    expect(contract.compatibleTaskFingerprints).toEqual([]);
    const pythonContract = JSON.parse(readFileSync(join(process.cwd(), "../../hermes_agui/core/llm_task_contract.json"), "utf8"));
    expect(pythonContract).toEqual(contract);

    // Prompt override migration: rename kept tasks, drop retired tasks, keep agent_primary
    const migrated = migratePromptOverrides({
      "v5-parser": "Keep concise Chinese output.",
      "v3-query": "Preserve exact keywords.",
      "v2-parser": "Obsolete v2 instruction",
      "analysis": "Obsolete v1 instruction",
      "v4-planner": "Retired planner guidance",
      "retrieve-planner": "Retired planner override",
      "agent_primary": "Always be helpful.",
    });
    expect(migrated.prompts).toEqual({
      "ingest-parser": "Keep concise Chinese output.",
      "retrieve-parser": "Preserve exact keywords.",
      "agent_primary": "Always be helpful.",
    });
    expect(migrated.removedKeys).toEqual(["analysis", "retrieve-planner", "v2-parser", "v4-planner"]);

    // Conflict fail-fast when both old and new keys exist with different values
    expect(() => migratePromptOverrides({
      "v5-parser": "old value",
      "ingest-parser": "new conflicting value",
    })).toThrow(/conflict/i);

    // Idempotent when old and new keys have identical value
    expect(migratePromptOverrides({
      "v5-parser": "same value",
      "ingest-parser": "same value",
    }).prompts).toEqual({ "ingest-parser": "same value" });
  });

  test("T12 (SQLite): Graph-only reset clears derived tables while preserving raw sources and revoked flags", () => {
    const store = new WikiStore(tempDir());
    const queue = new DocumentIngestor(store);
    const j1 = queue.enqueue(ns, { title: "KeepMe", mime: "text/plain", content: "Original document bytes.", idempotencyKey: "k1" });
    const j2 = queue.enqueue(ns, { title: "RevokedDoc", mime: "text/plain", content: "Revoked document bytes.", idempotencyKey: "k2" });
    const revokedSourceId = queue.status(ns, j2).source;
    queue.revoke(ns, revokedSourceId);

    const dry = resetSqliteGraphDerived(store.db, { apply: false });
    expect(dry.mode).toBe("dry_run");
    expect(dry.derivedCounts.ingest_jobs).toBe(2);

    const applied = resetSqliteGraphDerived(store.db, { apply: true });
    expect(applied.mode).toBe("applied");
    expect((store.db.prepare("SELECT count(*) AS n FROM ingest_jobs").get() as any).n).toBe(0);
    // Raw sources preserved, including revoked deleted=1 flag
    const sources = store.db.prepare("SELECT id, title, deleted FROM document_sources ORDER BY title").all() as any[];
    expect(sources).toHaveLength(2);
    expect(sources.find(s => s.title === "KeepMe")?.deleted).toBe(0);
    expect(sources.find(s => s.title === "RevokedDoc")?.deleted).toBe(1);
    store.close();
  });

  const adminUrl = process.env.AGUI_LLM_TEST_ADMIN_URL;
  test.runIf(!!adminUrl)("T12 (PostgreSQL): 023 fails-fast on legacy data, Graph-only reset enforces fence/confirm, preserves non-Graph & raw sources, then 023 succeeds", async () => {
    const dbName = `agui_cleanup_${randomUUID().replace(/-/g, "").slice(0, 16)}`;
    const adminPool = new Pool({ connectionString: adminUrl, max: 1 });
    await adminPool.query(`CREATE DATABASE ${dbName} TEMPLATE template0 ENCODING 'UTF8'`);
    const targetUrl = new URL(adminUrl!);
    targetUrl.pathname = `/${dbName}`;
    const pool = new Pool({ connectionString: targetUrl.toString(), max: 2 });

    try {
      await pool.query("CREATE EXTENSION IF NOT EXISTS vector");
      const migDir = join(process.cwd(), "server/storage/migrations");
      const files = [
        "001_threads.sql", "002_delegations.sql", "003_bot_registry.sql", "004_graph_wiki.sql",
        "005_graph_sources.sql", "006_graph_jobs.sql", "007_bot_operations.sql", "008_task_deliveries.sql",
        "009_graph_memory_v2.sql", "010_graph_fact_tokens.sql", "011_llm_control.sql", "012_llm_prompts.sql",
        "013_current_job_contract.sql", "014_deployment_fence.sql", "015_consumer_fence.sql", "016_deployment_epoch.sql",
        "017_event_edge_evidence.sql", "018_embedding_fence.sql", "019_graph_vector_2048.sql", "020_graph_ingest_reliability.sql",
        "021_graph_event_embeddings.sql", "022_graph_memory_v5.sql",
      ];
      for (const file of files) {
        const sql = readFileSync(join(migDir, file), "utf8").split("\n").filter(l => !["BEGIN;", "COMMIT;"].includes(l.trim().toUpperCase())).join("\n");
        await pool.query(sql);
      }

      // Seed non-Graph tables + raw sources + legacy Graph derived data
      const nsId = namespaceKey(ns);
      const srcLive = randomUUID();
      const srcRevoked = randomUUID();
      const jobId = randomUUID();
      await pool.query(`INSERT INTO hermes_agui_runtime.bot_registry(id,principal,record,desired_revision) VALUES ('b1','p1','{"id":"b1"}'::jsonb,1)`);
      await pool.query(`INSERT INTO hermes_agui_runtime.thread_mappings(project,principal,bot,browser_thread,host_thread) VALUES ('proj','p1','b1','ct1','hs1')`);
      await pool.query(`INSERT INTO hermes_agui_runtime.graph_namespaces(id,metadata) VALUES ($1,$2::jsonb)`, [nsId, JSON.stringify(ns)]);
      await pool.query(`INSERT INTO hermes_agui_runtime.graph_compiler_namespaces(ns,version) VALUES ($1,'v2')`, [nsId]);
      await pool.query(`INSERT INTO hermes_agui_runtime.graph_sources(ns,id,version,title,hash,object_key,generation,size,bot,deleted) VALUES ($1,$2,1,'LiveDoc','${"a".repeat(64)}','raw/live-1','1',10,'b1',false)`, [nsId, srcLive]);
      await pool.query(`INSERT INTO hermes_agui_runtime.graph_sources(ns,id,version,title,hash,object_key,generation,size,bot,deleted) VALUES ($1,$2,1,'RevokedDoc','${"b".repeat(64)}','raw/revoked-1','1',13,'b1',true)`, [nsId, srcRevoked]);
      await pool.query(`INSERT INTO hermes_agui_runtime.graph_jobs(id,ns,source,version,state,attempt,available) VALUES ($1,$2,$3,1,'pending',0,clock_timestamp())`, [jobId, nsId, srcLive]);

      const sql023 = readFileSync(join(migDir, "023_graph_memory_cleanup.sql"), "utf8").split("\n").filter(l => !["BEGIN;", "COMMIT;"].includes(l.trim().toUpperCase())).join("\n");
      // 1. 023 must fail-fast while legacy v2 compiler namespace exists
      await expect(pool.query(sql023)).rejects.toThrow(/Refusing cleanup migration/i);

      // 2. Dry-run does not mutate anything
      const dry = await resetPostgresGraphDerived(pool, { apply: false });
      expect(dry.mode).toBe("dry_run");
      expect(dry.derivedCounts.graph_compiler_namespaces).toBe(1);
      expect(dry.derivedCounts.graph_jobs).toBe(1);
      expect(dry.preservedCounts.bot_registry).toBe(1);
      expect(dry.preservedCounts.graph_sources).toBe(2);
      expect(dry.gcsDerivedPrefixes.length).toBeGreaterThan(0);

      // 3. Apply rejected when fence is open or confirm values mismatch
      await expect(resetPostgresGraphDerived(pool, { apply: true, confirmDb: dbName, confirmPhrase: GRAPH_RESET_CONFIRM_PHRASE })).rejects.toThrow(/deployment_fence/i);
      await pool.query(`UPDATE hermes_agui_runtime.deployment_fence SET closed=true, jobs_closed=true WHERE singleton`);
      await expect(resetPostgresGraphDerived(pool, { apply: true, confirmDb: "wrong_db", confirmPhrase: GRAPH_RESET_CONFIRM_PHRASE })).rejects.toThrow(/confirmDb/i);
      await expect(resetPostgresGraphDerived(pool, { apply: true, confirmDb: dbName, confirmPhrase: "WRONG" })).rejects.toThrow(/confirmPhrase/i);

      // 4. Scoped reset succeeds, clears derived data, preserves raw sources & non-Graph tables
      const applied = await resetPostgresGraphDerived(pool, { apply: true, confirmDb: dbName, confirmPhrase: GRAPH_RESET_CONFIRM_PHRASE });
      expect(applied.mode).toBe("applied");
      expect(applied.deletedCounts.graph_jobs).toBe(1);
      expect(applied.deletedCounts.graph_compiler_namespaces).toBe(1);
      expect(Number((await pool.query("SELECT count(*) AS n FROM hermes_agui_runtime.bot_registry")).rows[0].n)).toBe(1);
      expect(Number((await pool.query("SELECT count(*) AS n FROM hermes_agui_runtime.thread_mappings")).rows[0].n)).toBe(1);
      const srcs = (await pool.query("SELECT title, deleted FROM hermes_agui_runtime.graph_sources ORDER BY title")).rows;
      expect(srcs).toEqual([{ title: "LiveDoc", deleted: false }, { title: "RevokedDoc", deleted: true }]);

      // 5. Now 023 cleanup migration succeeds cleanly
      await pool.query(sql023);
      const check = (await pool.query(`SELECT to_regclass('hermes_agui_runtime.graph_embeddings') AS e, to_regclass('hermes_agui_runtime.graph_edge_embeddings') AS ee, to_regclass('hermes_agui_runtime.graph_compiler_namespaces') AS cn`)).rows[0];
      expect(check).toEqual({ e: null, ee: null, cn: null });
    } finally {
      await pool.end();
      await adminPool.query(`DROP DATABASE IF EXISTS ${dbName} WITH (FORCE)`);
      await adminPool.end();
    }
  }, 30000);
});
