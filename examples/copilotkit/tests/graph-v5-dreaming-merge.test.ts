import {v6Fixture} from "./fixtures/v6-contract";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { WikiStore, namespaceKey } from "../server/graph/wiki-store";
import { DocumentIngestor } from "../server/graph/ingest-queue";
import { WikiCompiler, type CompilerLLM } from "../server/graph/compiler";
import { V2RetrievalStore } from "../server/graph/graph-retrieval-store";
import { WikiIdentityVectorIndex } from "../server/graph/wiki-identity-embedding";
import { DreamingWorker } from "../server/graph/dreaming-worker";
import { DreamingMerger } from "../server/graph/dreaming-merger";
import { resolveCanonicalSubject, membersOf } from "../server/graph/canonical-store";
import { sqliteGraphConnection } from "../server/graph/graph-store";
import type { Encoder } from "../server/graph/embedding";
import type { Namespace } from "../server/graph/types";

const dirs: string[] = [];
function tempDir() {
  const d = mkdtempSync(join(tmpdir(), "hermes-v5-dream-"));
  dirs.push(d);
  return d;
}
afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

const ns: Namespace = {
  principal: "u1",
  projectId: "proj-v5",
  botId: "bot-a",
  visibility: "bot_private",
};

const fakeEncoder: Encoder = {
  model: "fake-embed",
  dimension: 4,
  version: "1",
  fingerprint: "fake-fp-v5",
  async embed(texts: string[]) {
    return texts.map(t => {
      const low = t.toLowerCase();
      if (low.includes("featurehub cache") || low.includes("redis")) return [0.1, 0.9, 0.1, 0.0];
      if (low.includes("featurehub") || low.includes("fh")) return [0.95, 0.05, 0.0, 0.0];
      if (low.includes("alice")) return [0.0, 0.0, 0.98, 0.02];
      return [0.0, 0.0, 0.0, 1.0];
    });
  },
};

describe("Part 2 & Part 3: V5 Dreaming Pipeline, Canonical Redirects, Atomic Merge & Revoke", () => {
  test("dry-run -> verifier cache -> invalid citation fail-closed -> atomic merge -> cluster flatten -> undo & revoke", async () => {
    const store = new WikiStore(tempDir());
    const queue = new DocumentIngestor(store);
    const retrieval = new V2RetrievalStore(store);
    const identityIndex = new WikiIdentityVectorIndex(retrieval, fakeEncoder);
    const merger = new DreamingMerger(retrieval);

    // Ingest S1 (FeatureHub) and S2 (FH = FeatureHub) and S4 (FeatureHub Cache)
    const ingestLLM: CompilerLLM = {
      async json(stage, data: any) {
        if (stage === "ingest-parser") {
          const content = String(data.content);
          if (content.includes("事件驅動架構")) {
            return v6Fixture({events:[{ref:"obs",title:"Version observation",summary:"2026-12-15 部署 v2.1"}],
              wikis: [{
                ref: "fh1", name: "FeatureHub", type: "system", identity: "FeatureHub flag platform",
                quote: "FeatureHub 採用事件驅動架構",
                attributes: [{ kind: "design", text: "採用事件驅動架構", quote: "FeatureHub 採用事件驅動架構" }],
                states: [{ property: "deployed_version", value: "v2.1", timeText: "2026-12-15", quote: "2026-12-15 部署 v2.1", certainty: "reported", narrativeRef: "n" }],
              }],
              narratives: [{ref:"n",eventRef:"obs",subjectRefs:["fh1"],text:"2026-12-15 部署 v2.1",quote:"2026-12-15 部署 v2.1",timeText:"2026-12-15"}],
            },data);
          }
          if (content.includes("FH 回滾至 v2.0")) {
            return v6Fixture({events:[{ref:"obs",title:"Version observation",summary:"2026-12-17 FH 回滾至 v2.0"}],
              wikis: [{
                ref: "fh2", name: "FH", type: "system", identity: "FeatureHub 系統的簡稱", aliases: ["FeatureHub"],
                quote: "FH 是 FeatureHub 系統的簡稱",
                attributes: [{ kind: "background", text: "FH 是 FeatureHub 系統的簡稱", quote: "FH 是 FeatureHub 系統的簡稱" }],
                states: [{ property: "deployed_version", value: "v2.0", timeText: "2026-12-17", quote: "2026-12-17 FH 回滾至 v2.0", certainty: "reported", narrativeRef: "n" }],
              }],
              narratives: [{ref:"n",eventRef:"obs",subjectRefs:["fh2"],text:"2026-12-17 FH 回滾至 v2.0",quote:"2026-12-17 FH 回滾至 v2.0",timeText:"2026-12-17"}],
            },data);
          }
          if (content.includes("FeatureHub 系統 v2.0 穩定")) {
            return v6Fixture({events:[],
              wikis: [{
                ref: "fh3", name: "FeatureHub", type: "system", identity: "FeatureHub flag platform",
                quote: "FeatureHub 系統 v2.0 穩定",
                attributes: [{ kind: "background", text: "v2.0 運行穩定", quote: "FeatureHub 系統 v2.0 穩定" }],
                states: [],
              }],
              narratives: [],
            },data);
          }
          return v6Fixture({events:[], wikis: [], narratives: [] },data);
        }
        return { edges: [] };
      },
    };

    const compiler = new WikiCompiler(queue, ingestLLM, 30000);
    const j1 = queue.enqueue(ns, { title: "S1", mime: "text/plain", content: "FeatureHub 採用事件驅動架構。2026-12-15 部署 v2.1。", idempotencyKey: "s1" });
    await compiler.runNext(ns);
    expect(queue.status(ns, j1).state).toBe("completed");

    const j2 = queue.enqueue(ns, { title: "S2", mime: "text/plain", content: "2026-12-17 FH 回滾至 v2.0。FH 是 FeatureHub 系統的簡稱。", idempotencyKey: "s2" });
    await compiler.runNext(ns);
    expect(queue.status(ns, j2).state).toBe("completed");

    const nsKey = namespaceKey(ns);
    const subjects = store.db.prepare("SELECT subject_id, canonical_name FROM graph_subjects WHERE ns=? ORDER BY created_at ASC, subject_id ASC").all(nsKey) as any[];
    expect(subjects).toHaveLength(2);
    const fh1Id = subjects.find(s => s.canonical_name === "FeatureHub").subject_id;
    const fh2Id = subjects.find(s => s.canonical_name === "FH").subject_id;

    // 1. Test invalid citation fail-closed -> never merges
    let verifierCalls = 0;
    const badCiteLLM: CompilerLLM = {
      async json(stage) {
        if (stage === "dreaming-verifier") {
          verifierCalls++;
          return { decision: "same", reason: "hallucinated", supportingEvidenceRefs: ["L:fake_ref"] };
        }
        throw new Error(`Unexpected ${stage}`);
      },
    };
    const workerBad = new DreamingWorker(retrieval, identityIndex, badCiteLLM, { enabled: true, apply: true }, merger);
    await workerBad.drain(ns);
    expect(verifierCalls).toBe(1); // Pair-revision cache prevents second job from re-paying LLM for the same pair!
    expect(store.db.prepare("SELECT * FROM graph_subject_redirects WHERE ns=? AND active=1").all(nsKey)).toHaveLength(0);

    // 2. Clear cached bad decision and run valid Verifier + Rewriter with apply=true
    store.db.prepare("DELETE FROM graph_merge_decisions WHERE ns=?").run(nsKey);
    store.db.prepare("UPDATE graph_dreaming_jobs SET status='pending', attempts=0 WHERE ns=?").run(nsKey);

    const goodDreamLLM: CompilerLLM = {
      async json(stage, data: any) {
        if (stage === "dreaming-verifier") {
          const leftRef = data.left.evidence[0].ref;
          const rightRef = data.right.evidence[0].ref;
          return {
            decision: "same",
            reason: "FH is explicitly stated as the abbreviation for FeatureHub",
            supportingEvidenceRefs: [leftRef, rightRef],
          };
        }
        if (stage === "dreaming-rewriter") {
          return {
            canonicalName: "FeatureHub",
            aliases: ["FH"],
            summary: "FeatureHub (FH) is an event-driven feature flag platform.",
            attributeSections: data.claims.map((c: any) => ({
              kind: c.kind,
              text: c.text,
              claimRefs: c.allClaimRefs,
            })),
          };
        }
        throw new Error(`Unexpected ${stage}`);
      },
    };

    const worker = new DreamingWorker(retrieval, identityIndex, goodDreamLLM, { enabled: true, apply: true }, merger);
    await worker.drain(ns);

    const dbConn = sqliteGraphConnection(store.db);
    const resolved = await resolveCanonicalSubject(dbConn, nsKey, fh2Id, true);
    expect(resolved).toBe(fh1Id);
    const { memberIds } = await membersOf(dbConn, nsKey, fh1Id, true);
    expect(memberIds.sort()).toEqual([fh1Id, fh2Id].sort());

    // Loser's identity embedding was removed
    const loserVec = store.db.prepare("SELECT * FROM graph_wiki_identity_embeddings WHERE ns=? AND subject_id=?").all(nsKey, fh2Id);
    expect(loserVec).toHaveLength(0);

    // Merged winner Wiki page contains both v2.1 and v2.0 states
    const winnerPage = store.read(store.active(nsKey, `page_${fh1Id}`)!);
    expect(winnerPage.body).toContain("v2.1");
    expect(winnerPage.body).toContain("v2.0");

    // 3. Ingest a 3rd Wiki (fh3) and merge into the existing cluster -> flat redirects
    const j3 = queue.enqueue(ns, { title: "S3", mime: "text/plain", content: "FeatureHub 系統 v2.0 穩定。", idempotencyKey: "s3" });
    await compiler.runNext(ns);
    expect(queue.status(ns, j3).state).toBe("completed");
    await worker.drain(ns);

    const allSubjects = store.db.prepare("SELECT subject_id FROM graph_subjects WHERE ns=?").all(nsKey) as any[];
    const fh3Id = allSubjects.map(s => s.subject_id).find(id => id !== fh1Id && id !== fh2Id)!;
    expect(await resolveCanonicalSubject(dbConn, nsKey, fh3Id, true)).toBe(fh1Id);
    expect((await membersOf(dbConn, nsKey, fh1Id, true)).memberIds.sort()).toEqual([fh1Id, fh2Id, fh3Id].sort());

    // 4. Revoke S2 -> fh2's merge redirect is automatically deactivated & decision reverted
    const s2SourceId = queue.status(ns, j2).source;
    queue.revoke(ns, s2SourceId);
    expect(await resolveCanonicalSubject(dbConn, nsKey, fh2Id, true)).toBe(fh2Id);
    // fh3 remains merged with fh1!
    expect(await resolveCanonicalSubject(dbConn, nsKey, fh3Id, true)).toBe(fh1Id);

    // 5. Controlled undoMerge on fh3's decision reverts fh3 cleanly
    const activeDec = store.db.prepare("SELECT decision_id FROM graph_merge_decisions WHERE ns=? AND status='committed'").get(nsKey) as any;
    expect(activeDec).toBeDefined();
    expect(await merger.undoMerge(ns, activeDec.decision_id)).toBe(true);
    expect(await resolveCanonicalSubject(dbConn, nsKey, fh3Id, true)).toBe(fh3Id);
  });
});
