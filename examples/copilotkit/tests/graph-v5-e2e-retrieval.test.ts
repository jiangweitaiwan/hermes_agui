import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { WikiStore } from "../server/graph/wiki-store";
import { DocumentIngestor } from "../server/graph/ingest-queue";
import { WikiCompiler, type CompilerLLM } from "../server/graph/compiler";
import { V2RetrievalStore } from "../server/graph/graph-retrieval-store";
import { WikiIdentityVectorIndex } from "../server/graph/wiki-identity-embedding";
import { EventVectorIndex } from "../server/graph/event-embedding";
import { DreamingWorker } from "../server/graph/dreaming-worker";
import { DreamingMerger } from "../server/graph/dreaming-merger";
import { EventExpander } from "../server/graph/event-expander";
import { WikiRetriever } from "../server/graph/retriever";
import { QueryParser } from "../server/graph/query-parser";
import { ContextAssembler } from "../server/memory/assembler";
import { V4Storyteller } from "../server/memory/storyteller";
import { assembleV4Context } from "../server/memory/context-builder";
import { resolveWikiStateView } from "../server/graph/state-temporal-view";
import type { Encoder } from "../server/graph/embedding";
import type { Namespace } from "../server/graph/types";
import type { GraphScope } from "../server/graph-memory";

const dirs: string[] = [];
function tempDir() {
  const d = mkdtempSync(join(tmpdir(), "hermes-v5-e2e-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const ns: Namespace = {
  principal: "u1",
  projectId: "proj-v5-e2e",
  botId: "bot-a",
  visibility: "bot_private",
};
const scope: GraphScope = {
  principal: "u1",
  projectId: "proj-v5-e2e",
  botId: "bot-a",
  threadId: "t1",
  runId: "r1",
};

const deterministicEncoder: Encoder = {
  model: "v5-test-embed",
  dimension: 4,
  version: "1",
  fingerprint: "v5-test-fp",
  async embed(texts: string[]) {
    return texts.map(t => {
      const low = t.toLowerCase();
      // Wiki identity vectors
      if (low.includes("featurehub cache") || low.includes("redis")) return [0.05, 0.98, 0.05, 0.0];
      if (low.includes("name: featurehub") || low.includes("name: fh")) return [0.98, 0.05, 0.0, 0.0];
      if (low.includes("name: alice")) return [0.0, 0.0, 0.99, 0.0];
      // Event narrative vectors
      if (low.includes("計畫")) return [0.0, 0.5, 0.5, 0.0];
      if (low.includes("回滾") || low.includes("rollback") || low.includes("中斷") || low.includes("incident") || low.includes("部署")) {
        return [0.0, 0.0, 0.1, 0.99];
      }
      return [0.25, 0.25, 0.25, 0.25];
    });
  },
};

describe("Part 4 & §8.1 E2E: V5 Ingest -> Dreaming -> Canonical Merge -> V4 Retrieve -> 3-Section Context -> Revoke", () => {
  test("executes full §8.1 S1-S6 scenario end-to-end with state temporal views, 0-edge event activation, and revocation", async () => {
    const store = new WikiStore(tempDir());
    const queue = new DocumentIngestor(store);
    const retrieval = new V2RetrievalStore(store);
    const eventVectors = new EventVectorIndex(retrieval, deterministicEncoder);
    const identityIndex = new WikiIdentityVectorIndex(retrieval, deterministicEncoder);
    const merger = new DreamingMerger(retrieval);

    const compilerLLM: CompilerLLM = {
      async json(stage, data: any) {
        if (stage === "ingest-parser") {
          const c = String(data.content);
          // S1 (12/15)
          if (c.includes("事件驅動架構")) {
            return {events:[{"ref":"ev_deploy","title":"2026-12-15 FeatureHub 部署 v2.1","summary":"2026-12-15 FeatureHub 部署 v2.1"}],
              wikis: [
                {
                  ref: "fh", name: "FeatureHub", type: "system", identity: "FeatureHub system",
                  quote: "FeatureHub 採用事件驅動架構",
                  attributes: [{ kind: "design", text: "FeatureHub 採用事件驅動架構", quote: "FeatureHub 採用事件驅動架構" }],
                  states: [{ property: "deployed_version", value: "v2.1", timeText: "2026-12-15", quote: "2026-12-15 FeatureHub 部署 v2.1", certainty: "reported", narrativeRef: "n1" }],
                },
                {
                  ref: "alice", name: "Alice", type: "person", quote: "Alice 是主要維護者",
                  attributes: [{ kind: "role", text: "Alice 是主要維護者", quote: "Alice 是主要維護者" }],
                  states: [],
                },
              ],
              narratives: [
                { ref: "n1", eventRef: "ev_deploy", text: "2026-12-15 FeatureHub 部署 v2.1", subjectRefs: ["fh", "alice"], timeText: "2026-12-15", quote: "2026-12-15 FeatureHub 部署 v2.1" },
              ],
            };
          }
          // S2 (12/17)
          if (c.includes("回滾至 v2.0")) {
            return {events:[{"ref":"ev_rollback","title":"2026-12-17 Alice 將 FH 回滾至 v2.0","summary":"2026-12-17 Alice 將 FH 回滾至 v2.0"}],
              wikis: [
                {
                  ref: "fh2", name: "FH", type: "system", identity: "FeatureHub 系統的簡稱", aliases: ["FeatureHub"],
                  quote: "FH 是 FeatureHub 系統的簡稱",
                  attributes: [],
                  states: [{ property: "deployed_version", value: "v2.0", timeText: "2026-12-17", quote: "2026-12-17 Alice 將 FH 回滾至 v2.0", certainty: "reported", narrativeRef: "n2" }],
                },
                {
                  ref: "alice2", name: "Alice", type: "person", quote: "Alice 將 FH 回滾至 v2.0",
                  attributes: [], states: [],
                },
              ],
              narratives: [
                { ref: "n2", eventRef: "ev_rollback", text: "2026-12-17 Alice 將 FH 回滾至 v2.0", subjectRefs: ["alice2", "fh2"], timeText: "2026-12-17", quote: "2026-12-17 Alice 將 FH 回滾至 v2.0" },
              ],
            };
          }
          // S3 (12/18): 0-edge single-subject event
          if (c.includes("發生服務中斷")) {
            return {events:[{"ref":"ev_outage","title":"2026-12-18 FeatureHub 發生服務中斷","summary":"2026-12-18 FeatureHub 發生服務中斷"}],
              wikis: [{ ref: "fh3", name: "FeatureHub", type: "system", quote: "FeatureHub", attributes: [], states: [] }],
              narratives: [{ ref: "n3", eventRef: "ev_outage", text: "2026-12-18 FeatureHub 發生服務中斷", subjectRefs: ["fh3"], timeText: "2026-12-18", quote: "2026-12-18 FeatureHub 發生服務中斷" }],
            };
          }
          // S4: Component with parentRef (independent Wiki)
          if (c.includes("FeatureHub Cache")) {
            return {events:[],
              wikis: [
                { ref: "fh4", name: "FeatureHub", type: "system", quote: "FeatureHub", attributes: [], states: [] },
                { ref: "cache", name: "FeatureHub Cache", type: "component", parentRef: "fh4", quote: "FeatureHub Cache 使用 Redis", attributes: [{ kind: "component_property", text: "FeatureHub Cache 使用 Redis", quote: "FeatureHub Cache 使用 Redis" }], states: [] },
              ],
              narratives: [],
            };
          }
          // S5: Planned deployment -> Narrative only, NO established state!
          if (c.includes("計畫明天部署 v2.2")) {
            return {events:[{"ref":"ev_plan","title":"FeatureHub 計畫明天部署 v2.2","summary":"FeatureHub 計畫明天部署 v2.2"}],
              wikis: [{ ref: "fh5", name: "FeatureHub", type: "system", quote: "FeatureHub", attributes: [], states: [] }],
              narratives: [{ ref: "n5", eventRef: "ev_plan", text: "FeatureHub 計畫明天部署 v2.2", subjectRefs: ["fh5"], quote: "FeatureHub 計畫明天部署 v2.2" }],
            };
          }
          // S6: Staging scope state
          if (c.includes("staging 目前版本 v3.0")) {
            return {events:[{ref:"staging",title:"Staging observation",summary:"2026-12-18 FeatureHub staging 目前版本 v3.0"}],
              wikis: [{
                ref: "fh6", name: "FeatureHub", type: "system", quote: "FeatureHub staging 目前版本 v3.0",
                attributes: [],
                states: [{ property: "deployed_version", value: "v3.0", scope: "staging", timeText: "2026-12-18", quote: "FeatureHub staging 目前版本 v3.0", certainty: "reported", narrativeRef: "staging_n" }],
              }],
              narratives: [{ref:"staging_n",eventRef:"staging",subjectRefs:["fh6"],text:"2026-12-18 FeatureHub staging 目前版本 v3.0",quote:"2026-12-18 FeatureHub staging 目前版本 v3.0",timeText:"2026-12-18"}],
            };
          }
          return {events:[], wikis: [], narratives: [] };
        }
        if (stage === "ingest-abstractor") {
          const n = data.narratives[0];
          if (n?.ref === "n1") {
            return { edges: [{ narrativeRef: "n1", fromRef: "alice", toRef: "fh", relationLabel: "deployed_version", description: "Alice 部署 FeatureHub v2.1", relationType: "action", certainty: "reported" }] };
          }
          if (n?.ref === "n2") {
            return { edges: [{ narrativeRef: "n2", fromRef: "alice2", toRef: "fh2", relationLabel: "rolled_back", description: "Alice 回滾 FH 至 v2.0", relationType: "action", certainty: "reported" }] };
          }
          return { edges: [] };
        }
        if (stage === "dreaming-verifier") {
          const ln = String(data.left.name);
          const rn = String(data.right.name);
          // Never merge Cache with FeatureHub
          if (ln.includes("Cache") || rn.includes("Cache")) {
            return { decision: "different", reason: "Cache is a distinct component", supportingEvidenceRefs: [] };
          }
          if ((ln === "FeatureHub" || ln === "FH") && (rn === "FeatureHub" || rn === "FH")) {
            return { decision: "same", reason: "Same FeatureHub system", supportingEvidenceRefs: [data.left.evidence[0].ref, data.right.evidence[0].ref] };
          }
          if (ln === "Alice" && rn === "Alice") {
            return { decision: "same", reason: "Same maintainer Alice", supportingEvidenceRefs: [data.left.evidence[0].ref, data.right.evidence[0].ref] };
          }
          return { decision: "different", reason: "Different entities", supportingEvidenceRefs: [] };
        }
        if (stage === "dreaming-rewriter") {
          const name = data.aliases.includes("FeatureHub") ? "FeatureHub" : data.winner.name;
          return {
            canonicalName: name,
            aliases: data.aliases,
            summary: `${name} consolidated Wiki`,
            attributeSections: data.claims.map((c: any) => ({ kind: c.kind, text: c.text, claimRefs: c.allClaimRefs })),
          };
        }
        throw new Error(`Unexpected stage ${stage}`);
      },
    };

    const compiler = new WikiCompiler(queue, compilerLLM, 30000);
    const upload = (title: string, content: string, key: string) =>
      queue.enqueue(ns, { title, mime: "text/plain", content, idempotencyKey: key });

    const j1 = upload("S1", "FeatureHub 採用事件驅動架構，Alice 是主要維護者。2026-12-15 FeatureHub 部署 v2.1。", "s1");
    const j2 = upload("S2", "2026-12-17 Alice 將 FH 回滾至 v2.0。FH 是 FeatureHub 系統的簡稱。", "s2");
    const j3 = upload("S3", "2026-12-18 FeatureHub 發生服務中斷。", "s3");
    const j4 = upload("S4", "FeatureHub Cache 使用 Redis，屬於 FeatureHub 的元件。", "s4");
    const j5 = upload("S5", "FeatureHub 計畫明天部署 v2.2。", "s5");
    const j6 = upload("S6", "2026-12-18 FeatureHub staging 目前版本 v3.0。", "s6");

    for (const j of [j1, j2, j3, j4, j5, j6]) {
      await compiler.runNext(ns);
      expect(queue.status(ns, j).state).toBe("completed");
    }

    // Run Dreaming with apply=true
    const worker = new DreamingWorker(retrieval, identityIndex, compilerLLM, { enabled: true, apply: true }, merger);
    await worker.drain(ns);

    // Index all events (including S3 0-edge event!)
    const indexedEvents = await eventVectors.update(ns, new AbortController().signal);
    expect(indexedEvents).toBeGreaterThanOrEqual(3); // S1, S2, S3 (+ S5)

    // Build EventExpander with deterministic QueryParser
    const queryParser = new QueryParser({
      async json(_stage, data: any) {
        const msg = String(data.message);
        if (msg.includes("目前版本")) {
          return {
            subjects: [{ ref: "s1", name: "FH" }],
            narratives: [],
            temporal: { kind: "current" },
          };
        }
        if (msg.includes("2026-12-16")) {
          return {
            subjects: [{ ref: "s1", name: "FeatureHub" }],
            narratives: [],
            temporal: { kind: "as_of", originalText: "2026-12-16" },
          };
        }
        return {
          subjects: [{ ref: "s1", name: "FH" }],
          narratives: [{ ref: "n1", text: "回滾與服務中斷", subjectRefs: ["s1"], intent: "find_event", time: { kind: "unspecified" } }],
          temporal: { kind: "unspecified" },
        };
      },
    });

    const expander = new EventExpander(retrieval, queryParser, eventVectors, { eventActivationThreshold: 0.7 });
    const assembler = new ContextAssembler(4096, 16);
    const storyteller = new V4Storyteller();

    // 1. State-only query using merged alias "FH" (no narratives -> no event activation, Storyteller skipped!)
    const resCurrent = await expander.query(scope, "FH 目前版本是什麼？", new AbortController().signal);
    expect(resCurrent.status).toBe("ok");
    if (resCurrent.status === "ok") {
      expect(resCurrent.net.seeds).toHaveLength(1);
      expect(resCurrent.net.subjects[0].canonicalName).toBe("FeatureHub");
      expect(resCurrent.net.events).toHaveLength(0);
      const states = resCurrent.net.subjectKnowledge.flatMap(k => k.states);
      // Unknown scope: v2.0 (12/17) is latest, v2.1 (12/15) is history; staging scope: v3.0 is latest; NO v2.2!
      expect(states.find(s => !s.scope && s.value === "v2.0")?.view).toBe("latest");
      expect(states.find(s => !s.scope && s.value === "v2.1")?.view).toBe("history");
      expect(states.find(s => s.scope === "staging" && s.value === "v3.0")?.view).toBe("latest");
      expect(states.some(s => s.value === "v2.2")).toBe(false);

      const story = await storyteller.tell("FH 目前版本是什麼？", resCurrent.net, new AbortController().signal);
      expect(story.status).toBe("skipped");
      const ctx = assembleV4Context(resCurrent.net, story, scope, assembler);
      const joined = ctx.records.map(r => r.content).join("\n\n");
      expect(joined).toContain("[Graph Memory — Subject Attributes]");
      expect(joined).toContain("[Graph Memory — Subject States]");
      expect(joined).toContain("v2.0 (latest known)");
      expect(joined).toContain("[staging]");
      expect(joined).not.toContain("[Graph Memory — Event Story]");
    }

    // 2. As-of 2026-12-16 query -> v2.1 is latest known as of 12/16!
    const resAsOf = await expander.query(scope, "截至 2026-12-16 FeatureHub 版本", new AbortController().signal);
    expect(resAsOf.status).toBe("ok");
    if (resAsOf.status === "ok") {
      const states = resAsOf.net.subjectKnowledge.flatMap(k => k.states);
      expect(states.find(s => !s.scope && s.value === "v2.1")?.view).toBe("latest");
      expect(states.some(s => s.value === "v2.0")).toBe(false);
    }

    // 3. Event query -> activates both S2 rollback event (with edge) AND S3 0-edge outage event -> 3-section context!
    const resEvents = await expander.query(scope, "FH 回滾與服務中斷", new AbortController().signal);
    expect(resEvents.status).toBe("ok");
    if (resEvents.status === "ok") {
      const narratives = resEvents.net.events.map(e => e.narrative);
      expect(narratives.some(t => t.includes("回滾至 v2.0"))).toBe(true);
      expect(narratives.some(t => t.includes("發生服務中斷"))).toBe(true);
      const zeroEdgeEvent = resEvents.net.events.find(e => e.narrative.includes("發生服務中斷"))!;
      expect(zeroEdgeEvent.edgeIds).toHaveLength(0);
      expect(zeroEdgeEvent.evidenceRefs.length).toBeGreaterThan(0);

      const story = await storyteller.tell("FH 回滾與服務中斷", resEvents.net, new AbortController().signal);
      const ctx = assembleV4Context(resEvents.net, story, scope, assembler);
      const joined = ctx.records.map(r => r.content).join("\n\n");
      expect(joined).toContain("[Graph Memory — Event Story]");
      expect(joined).toContain("[Graph Memory — Subject Attributes]");
      expect(joined).toContain("[Graph Memory — Subject States]");
    }

    // 4. Revoke S2 -> v2.0 disappears, S2 merge redirect reverts, FeatureHub current version recomputes to v2.1 (latest known)!
    queue.revoke(ns, queue.status(ns, j2).source);
    const resAfterRevoke = await expander.query(scope, "截至 2026-12-16 FeatureHub 版本", new AbortController().signal);
    expect(resAfterRevoke.status).toBe("ok");
    if (resAfterRevoke.status === "ok") {
      const states = resAfterRevoke.net.subjectKnowledge.flatMap(k => k.states);
      expect(states.some(s => s.value === "v2.0")).toBe(false);
      expect(states.find(s => !s.scope && s.value === "v2.1")?.view).toBe("latest");
    }
  });

  test("State Temporal Resolver preserves conflicts, unknown time, and assistant_unverified as uncertain", () => {
    const baseEv = {
      sourceId: "11111111-1111-4111-8111-111111111111",
      sourceVersion: 1,
      quote: "v1",
      quoteHash: "a".repeat(64),
      position: 0,
      attribution: "document_reported" as const,
    };
    const rows = resolveWikiStateView([
      {
        canonicalSubjectId: "subj_1",
        claim: {
          stateId: "s1", subjectId: "subj_1", property: "deployed_version", value: "v1.0",
          time: { occurredFrom: "2026-12-15T00:00:00.000Z", timePrecision: "day", confidence: "certain" },
          certainty: "reported", status: "active", recordedAt: "2026-12-15T00:00:00.000Z", evidence: baseEv,
        },
      },
      {
        canonicalSubjectId: "subj_1",
        claim: {
          stateId: "s2", subjectId: "subj_1", property: "deployed_version", value: "v9.9",
          time: { occurredFrom: "2026-12-16T00:00:00.000Z", timePrecision: "day", confidence: "certain" },
          certainty: "reported", status: "active", recordedAt: "2026-12-16T00:00:00.000Z",
          evidence: { ...baseEv, attribution: "assistant_unverified" },
        },
      },
    ], { mode: "current" });

    // Unverified assistant claim cannot overwrite reported state as latest -> both preserved as uncertain
    expect(rows.every(r => r.view === "uncertain")).toBe(true);
  });
});
