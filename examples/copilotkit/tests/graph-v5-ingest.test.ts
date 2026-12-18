import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, test } from "vitest";
import { WikiStore, namespaceKey } from "../server/graph/wiki-store";
import { DocumentIngestor } from "../server/graph/ingest-queue";
import { WikiCompiler, type CompilerLLM } from "../server/graph/compiler";
import type { Namespace } from "../server/graph/types";

const dirs: string[] = [];
function tempDir() {
  const d = mkdtempSync(join(tmpdir(), "hermes-v5-ingest-"));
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

describe("Part 1: Graph Memory V5 Wiki-first Ingest", () => {
  test("ingests Wiki attributes, states, 0-edge events, parent components independently without synchronous matcher", async () => {
    const store = new WikiStore(tempDir());
    const queue = new DocumentIngestor(store);
    const calls: string[] = [];

    // Spy to ensure graphSubjects is never called during V5 ingest
    let matcherScanCalls = 0;
    const origGraphSubjects = queue.graphSubjects.bind(queue);
    queue.graphSubjects = (n) => { matcherScanCalls++; return origGraphSubjects(n); };

    const llm: CompilerLLM = {
      async json(stage, data: any) {
        calls.push(stage);
        if (stage === "v5-parser") {
          const content = String(data.content);
          if (content.includes("FeatureHub 採用事件驅動架構")) {
            return {
              wikis: [
                {
                  ref: "fh",
                  name: "FeatureHub",
                  type: "system",
                  identity: "FeatureHub feature flag service",
                  aliases: ["FH"],
                  quote: "FeatureHub 採用事件驅動架構",
                  attributes: [
                    { kind: "design", text: "FeatureHub 採用事件驅動架構", quote: "FeatureHub 採用事件驅動架構" },
                  ],
                  states: [
                    {
                      property: "current_version",
                      value: "v2.1",
                      timeText: "今天",
                      quote: "今天 FeatureHub 部署 v2.1",
                      certainty: "reported",
                      narrativeRef: "n1",
                    },
                  ],
                },
                {
                  ref: "alice",
                  name: "Alice",
                  type: "person",
                  quote: "Alice 是主要維護者",
                  attributes: [
                    { kind: "role", text: "Alice 是 FeatureHub 主要維護者", quote: "Alice 是主要維護者" },
                  ],
                  states: [],
                },
              ],
              narratives: [
                {
                  ref: "n1",
                  eventRef: "ev_deploy",
                  text: "今天 FeatureHub 部署 v2.1",
                  subjectRefs: ["fh", "alice"],
                  timeText: "今天",
                  quote: "今天 FeatureHub 部署 v2.1",
                },
              ],
            };
          }
          if (content.includes("發生服務中斷")) {
            return {
              wikis: [
                {
                  ref: "fh",
                  name: "FeatureHub",
                  type: "system",
                  quote: "FeatureHub 今天發生服務中斷",
                  attributes: [],
                  states: [],
                },
              ],
              narratives: [
                {
                  ref: "n_outage",
                  eventRef: "ev_outage",
                  text: "FeatureHub 今天發生服務中斷",
                  subjectRefs: ["fh"],
                  timeText: "今天",
                  quote: "FeatureHub 今天發生服務中斷",
                },
              ],
            };
          }
          if (content.includes("FeatureHub Cache")) {
            return {
              wikis: [
                {
                  ref: "fh",
                  name: "FeatureHub",
                  type: "system",
                  quote: "屬於 FeatureHub 的元件",
                  attributes: [],
                  states: [],
                },
                {
                  ref: "cache",
                  name: "FeatureHub Cache",
                  type: "component",
                  parentRef: "fh",
                  quote: "FeatureHub Cache 使用 Redis",
                  attributes: [
                    { kind: "component_property", text: "使用 Redis", quote: "FeatureHub Cache 使用 Redis" },
                  ],
                  states: [],
                },
              ],
              narratives: [],
            };
          }
          return { wikis: [], narratives: [] };
        }
        if (stage === "v5-relations") {
          return {
            edges: [
              {
                narrativeRef: "n1",
                fromRef: "alice",
                toRef: "fh",
                relationLabel: "deployed_version",
                description: "Alice 部署 FeatureHub v2.1",
                relationType: "action",
                certainty: "reported",
              },
            ],
          };
        }
        throw new Error(`Unexpected stage ${stage}`);
      },
    };

    const compiler = new WikiCompiler(queue, llm, 30000, "v5");
    const nsKey = namespaceKey(ns);

    const upload = (title: string, content: string, key: string) =>
      queue.enqueue(ns, { title, mime: "text/plain", content, idempotencyKey: key });

    // S1: multi-subject narrative + attributes + state
    const j1 = upload("S1", "FeatureHub 採用事件驅動架構，Alice 是主要維護者。今天 FeatureHub 部署 v2.1。", "s1");
    await compiler.runNext(ns);
    expect(queue.status(ns, j1).state).toBe("completed");
    expect(matcherScanCalls).toBe(0);
    expect(calls).toEqual(["v5-parser", "v5-relations"]);

    // Verify states normalized (current_version -> deployed_version) & memberships & dreaming jobs
    const stateRows = store.db.prepare("SELECT * FROM graph_subject_state_evidence WHERE ns=?").all(nsKey) as any[];
    expect(stateRows).toHaveLength(1);
    expect(stateRows[0].property).toBe("deployed_version");
    expect(JSON.parse(stateRows[0].data).value).toBe("v2.1");

    const membershipRows = store.db.prepare("SELECT * FROM graph_event_memberships WHERE ns=?").all(nsKey) as any[];
    expect(membershipRows).toHaveLength(2); // fh + alice

    const dreamJobs = store.db.prepare("SELECT * FROM graph_dreaming_jobs WHERE ns=?").all(nsKey) as any[];
    expect(dreamJobs).toHaveLength(2);
    expect(dreamJobs.every(j => j.status === "pending")).toBe(true);

    // S3: single-subject 0-edge event -> skips v5-relations LLM call, still persists event + membership
    calls.length = 0;
    const j3 = upload("S3", "FeatureHub 今天發生服務中斷。", "s3");
    await compiler.runNext(ns);
    expect(queue.status(ns, j3).state).toBe("completed");
    expect(calls).toEqual(["v5-parser"]); // Abstractor skipped!
    const events = store.db.prepare("SELECT * FROM graph_events WHERE ns=?").all(nsKey) as any[];
    expect(events).toHaveLength(2);
    const edges = store.db.prepare("SELECT * FROM graph_fact_edges WHERE ns=?").all(nsKey) as any[];
    expect(edges).toHaveLength(1); // Only S1 edge; S3 is a valid 0-edge event!

    // S4: parentRef component gets its own independent Wiki Page ID
    const j4 = upload("S4", "FeatureHub Cache 使用 Redis，屬於 FeatureHub 的元件。", "s4");
    await compiler.runNext(ns);
    expect(queue.status(ns, j4).state).toBe("completed");
    const subjects = store.db.prepare("SELECT * FROM graph_subjects WHERE ns=?").all(nsKey) as any[];
    const cacheSubj = subjects.find(s => s.canonical_name === "FeatureHub Cache");
    const parentSubj = subjects.find(s => s.subject_id === cacheSubj.parent_subject_id);
    expect(cacheSubj).toBeDefined();
    expect(parentSubj).toBeDefined();
    expect(cacheSubj.wiki_page_id).not.toBe(parentSubj.wiki_page_id);

    // Empty output completes cleanly
    const jEmpty = upload("Empty", "Hello!", "empty");
    await compiler.runNext(ns);
    expect(queue.status(ns, jEmpty).state).toBe("completed");

    // Compiler generation isolation: v2 compiler cannot write into a v5 namespace
    const v2Compiler = new WikiCompiler(queue, {
      async json(stage) {
        if (stage === "v2-parser") {
          return {
            subjects: [{ ref: "a", name: "Bob", type: "person", quote: "Bob joined" }],
            narratives: [],
            stableAttributes: [],
          };
        }
        return { edges: [] };
      },
    }, 30000, "v2");
    const jConflict = upload("Conflict", "Bob joined.", "conflict");
    await v2Compiler.runNext(ns);
    expect(queue.status(ns, jConflict).state).not.toBe("completed");
  });

  test("rejects self-edge and bad quote without partial publication", async () => {
    const store = new WikiStore(tempDir());
    const queue = new DocumentIngestor(store);

    const selfEdgeLLM: CompilerLLM = {
      async json(stage) {
        if (stage === "v5-parser") {
          return {
            wikis: [
              { ref: "a", name: "Alice", type: "person", quote: "Alice", attributes: [], states: [] },
              { ref: "b", name: "Bob", type: "person", quote: "Bob", attributes: [], states: [] },
            ],
            narratives: [
              { ref: "n1", eventRef: "e1", text: "Alice met Bob", subjectRefs: ["a", "b"], quote: "Alice met Bob" },
            ],
          };
        }
        return {
          edges: [{
            narrativeRef: "n1", fromRef: "a", toRef: "a",
            relationLabel: "met", description: "Alice met Alice", relationType: "action", certainty: "reported",
          }],
        };
      },
    };
    const compiler = new WikiCompiler(queue, selfEdgeLLM, 30000, "v5");
    const j1 = queue.enqueue(ns, { title: "SelfEdge", mime: "text/plain", content: "Alice met Bob.", idempotencyKey: "se1" });
    await compiler.runNext(ns);
    expect(queue.status(ns, j1).state).not.toBe("completed");
    expect(store.db.prepare("SELECT * FROM graph_subjects WHERE ns=?").all(namespaceKey(ns))).toHaveLength(0);

    const badQuoteLLM: CompilerLLM = {
      async json() {
        return {
          wikis: [{ ref: "a", name: "Alice", type: "person", quote: "NOT IN SOURCE", attributes: [], states: [] }],
          narratives: [],
        };
      },
    };
    const compiler2 = new WikiCompiler(queue, badQuoteLLM, 30000, "v5");
    const j2 = queue.enqueue(ns, { title: "BadQuote", mime: "text/plain", content: "Alice met Bob.", idempotencyKey: "bq1" });
    await compiler2.runNext(ns);
    expect(queue.status(ns, j2).state).not.toBe("completed");
  });
});
